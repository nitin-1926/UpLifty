/**
 * Supabase Storage through its native REST API, rather than its S3-compatible
 * endpoint.
 *
 * You probably want the `Supabase` preset in `./presets` instead. Reach for this
 * one only when you specifically need what the S3 endpoint cannot give you:
 * row-level security evaluated per request, image transformations on signed
 * download URLs, and auth by service-role key instead of a separate pair of S3
 * access keys.
 *
 * It costs you a security property, and the trade is not subtle:
 *
 * - **The S3 preset binds `content-type` and `content-length` into a SigV4
 *   signature.** A ticket minted for a 2 MB PNG cannot be redeemed for a 5 GB
 *   binary, because the signature covers both.
 * - **This adapter cannot.** Supabase's upload token is a JWT whose payload is
 *   `{ owner, url, upsert, scope }` - the type and the size are simply not in
 *   it. A ticket holder may upload any content type, at any size, up to the
 *   bucket's own file-size limit and allowed-MIME-types list. Those bucket
 *   settings become your real enforcement, so configure them.
 *
 * Lifetime is also not yours to choose. The signing route ignores any requested
 * duration and uses the storage server's `UPLOAD_SIGNED_URL_EXPIRATION_TIME`,
 * so `expiresIn` is absent from `createUploadTicket` here on purpose: an option
 * that silently does nothing is worse than no option. The real expiry is read
 * back out of the issued token.
 *
 * Verified against the `supabase/storage` source rather than the reference docs,
 * whose response example for the signing route still shows the older
 * `/object/sign/upload/...` path. The server returns `/object/upload/sign/...`.
 */

import { UpliftyError } from '../errors';
import type { UploadTicket } from '../types';
import { assertSafeKey, generateKey } from './keys';
import { validateUpload } from './validate';

/** Documented default when the storage server sets no override. */
const FALLBACK_TOKEN_TTL_SECONDS = 60;

export interface SupabaseStorageOptions {
	/**
	 * Project reference - the subdomain of your Supabase URL. Mutually exclusive
	 * with `url`.
	 */
	projectRef?: string;
	/**
	 * Full storage base URL, for self-hosted deployments, e.g.
	 * `http://localhost:54321/storage/v1`. Mutually exclusive with `projectRef`.
	 */
	url?: string;
	/**
	 * Service-role key. Bypasses row-level security entirely, so this must never
	 * reach a browser. To have RLS apply instead, pass a user's JWT here in a
	 * per-request instance.
	 */
	serviceRoleKey: string;
	bucket: string;
	/** Base URL objects are publicly readable at, if you front the bucket with a CDN. */
	publicUrl?: string;
	/** Default key prefix for generated keys, e.g. `uploads/`. */
	prefix?: string;
	/** Largest upload permitted, in bytes. Checked here; see the module note. */
	maxSize?: number;
	/** Allowlist of content types. Supports `image/*` wildcards. See the module note. */
	allowedContentTypes?: string[];
	/** Allow overwriting an existing object. Defaults to false. */
	upsert?: boolean;
}

export interface CreateSupabaseTicketOptions {
	fileName: string;
	contentType: string;
	size: number;
	/** Explicit key. When omitted a collision-free one is generated from `fileName`. */
	key?: string;
	/** Overrides the instance prefix for this ticket only. */
	prefix?: string;
	/** Overrides the instance upsert setting for this ticket only. */
	upsert?: boolean;
}

/** Image transformations Supabase applies when serving an object. */
export interface SupabaseTransform {
	width?: number;
	height?: number;
	resize?: 'cover' | 'contain' | 'fill';
	format?: 'origin' | 'avif' | 'webp';
	/** 20 to 100. */
	quality?: number;
}

/** Percent-encodes each segment while leaving the path separators intact. */
const encodeKeyPath = (key: string): string => key.split('/').map(encodeURIComponent).join('/');

/**
 * Supabase's error envelope.
 *
 * It answers `400 Bad Request` on the wire for failures that are nothing of the
 * kind and puts the real status in the body as a *string*:
 *
 *   400 {"statusCode":"403","error":"Unauthorized","message":"Invalid Compact JWS","code":"AccessDenied"}
 *   400 {"statusCode":"404","error":"not_found","message":"Object not found","code":"NoSuchKey"}
 *
 * Measured against storage-api 1.106.1. Branching on the HTTP status alone
 * therefore reports a bad service-role key as a server problem, and makes a
 * delete of an absent object fail instead of being the no-op it should be. Every
 * status check here goes through this.
 */
const parseError = (raw: string): { status?: number; code?: string; message?: string } => {
	try {
		const body = JSON.parse(raw) as { statusCode?: string | number; code?: string; message?: string };
		const status = Number(body.statusCode);
		return {
			status: Number.isFinite(status) && status > 0 ? status : undefined,
			code: body.code,
			message: body.message,
		};
	} catch {
		return {};
	}
};

/** The status Supabase meant, which is not always the one it sent. */
const effectiveStatus = (response: Response, raw: string): number => parseError(raw).status ?? response.status;

/**
 * Reads `exp` out of the issued upload token.
 *
 * The lifetime is a server-side setting we cannot see or set, so asking the
 * token is the only way to report an honest `expiresAt`. A token we cannot read
 * falls back to the documented 60-second default, which is deliberately
 * pessimistic: refetching a ticket early is cheap, trusting a dead one is not.
 */
const tokenExpiryMs = (token: string): number => {
	const payload = token.split('.')[1];
	if (payload) {
		try {
			const json = atob(payload.replace(/-/g, '+').replace(/_/g, '/'));
			const exp = (JSON.parse(json) as { exp?: number }).exp;
			if (typeof exp === 'number' && Number.isFinite(exp)) return exp * 1000;
		} catch {
			// Not a JWT we can read; fall through to the conservative default.
		}
	}
	return Date.now() + FALLBACK_TOKEN_TTL_SECONDS * 1000;
};

/**
 * Mints signed upload and download URLs against Supabase Storage's native API.
 *
 * Holds a service-role key, so construct it only on a trusted runtime.
 */
export class SupabaseStorage {
	private readonly base: string;

	constructor(private readonly options: SupabaseStorageOptions) {
		const { projectRef, url, serviceRoleKey, bucket } = options;

		if (!serviceRoleKey) {
			throw new UpliftyError('config', 'SupabaseStorage requires: serviceRoleKey');
		}
		if (!bucket) {
			throw new UpliftyError('config', 'SupabaseStorage requires: bucket');
		}
		if (!projectRef && !url) {
			throw new UpliftyError('config', 'SupabaseStorage requires either projectRef or url');
		}
		if (projectRef && url) {
			throw new UpliftyError('config', 'SupabaseStorage takes projectRef or url, not both');
		}
		// The bucket goes into a request path; a tenant-supplied one must not be
		// able to escape its segment and address a different route.
		if (bucket.includes('/') || bucket.includes('..')) {
			throw new UpliftyError('config', `bucket "${bucket}" must not contain "/" or ".."`);
		}

		if (url) {
			let parsed: URL;
			try {
				parsed = new URL(url);
			} catch {
				throw new UpliftyError('config', `url is not a valid URL: "${url}"`);
			}
			if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
				throw new UpliftyError('config', `url must be http or https, got "${parsed.protocol}"`);
			}
			this.base = url.replace(/\/+$/, '');
		} else {
			if (!/^[a-z0-9-]+$/i.test(projectRef as string)) {
				throw new UpliftyError('config', `projectRef "${projectRef}" is not a valid project reference`);
			}
			this.base = `https://${projectRef}.supabase.co/storage/v1`;
		}
	}

	private get authHeader(): Record<string, string> {
		return { authorization: `Bearer ${this.options.serviceRoleKey}` };
	}

	private resolveKey(options: CreateSupabaseTicketOptions): string {
		const prefix = options.prefix ?? this.options.prefix ?? '';
		const key = options.key ?? generateKey(options.fileName, prefix);
		assertSafeKey(key);
		// Same guard as the S3 adapter: a generated key is inside the prefix by
		// construction, an explicit one has to prove it, so spreading a request
		// body into these options cannot overwrite another tenant's object.
		if (options.key !== undefined && prefix) {
			const normalized = prefix.endsWith('/') ? prefix : `${prefix}/`;
			if (!key.startsWith(normalized)) {
				throw new UpliftyError(
					'validation',
					`Explicit key "${key}" must start with the configured prefix "${normalized}". Never build a key from unvalidated client input.`,
				);
			}
		}
		return key;
	}

	/**
	 * Signs an upload and returns a ticket for it.
	 *
	 * Performs a network request, unlike the S3 adapter which signs locally.
	 *
	 * @throws {UpliftyError} `validation` on bad input, `config` on a rejected
	 * key, `upload` when Supabase is unreachable or refuses.
	 */
	async createUploadTicket(options: CreateSupabaseTicketOptions): Promise<UploadTicket> {
		const { bucket, maxSize, allowedContentTypes } = this.options;
		validateUpload(options, { maxSize, allowedContentTypes });

		const key = this.resolveKey(options);
		const upsert = options.upsert ?? this.options.upsert ?? false;
		const signUrl = `${this.base}/object/upload/sign/${encodeURIComponent(bucket)}/${encodeKeyPath(key)}`;

		let response: Response;
		try {
			response = await fetch(signUrl, {
				method: 'POST',
				headers: {
					...this.authHeader,
					// Deliberately NO `content-type` here, even though the route
					// reads one to pre-check the bucket's allowed-MIME-types list.
					// The signing request carries no body, and Fastify rejects a
					// content-type it has no parser registered for with
					// 415 FST_ERR_CTP_INVALID_MEDIA_TYPE before the handler runs -
					// measured against a Fastify route shaped like that one. Sending
					// it would fail every upload.
					//
					// `content-length` is out for a different reason: `fetch` forbids
					// setting it. So neither of the bucket's own pre-checks happens
					// at signing; `maxSize` and `allowedContentTypes` on this adapter
					// are the mint-time checks, and the bucket's limits apply when
					// the bytes arrive.
					...(upsert ? { 'x-upsert': 'true' } : {}),
				},
			});
		} catch (error) {
			throw new UpliftyError('upload', `Could not reach Supabase Storage at ${this.base} to sign an upload`, {
				cause: error,
			});
		}

		const raw = await response.text().catch(() => '');
		const { code, message } = parseError(raw);
		const status = effectiveStatus(response, raw);

		if (status === 401 || status === 403) {
			throw new UpliftyError(
				'config',
				`Supabase rejected the credentials for bucket "${bucket}": ${message ?? 'no detail'}${
					code ? ` (${code})` : ''
				}. Signing an upload needs the service-role key - an anon key cannot do it. "new row violates row-level security policy" here means the key is valid but not service-role.`,
				{ status, response: raw.slice(0, 500) },
			);
		}
		if (status === 404) {
			throw new UpliftyError('config', `Supabase has no bucket "${bucket}": ${message ?? 'not found'}`, {
				status,
				response: raw.slice(0, 500),
			});
		}
		if (!response.ok) {
			throw new UpliftyError(
				'upload',
				`Supabase refused to sign the upload: ${status} ${message ?? raw.slice(0, 200)}`,
				{ status, response: raw.slice(0, 500) },
			);
		}

		let token: string | undefined;
		try {
			token = (JSON.parse(raw) as { token?: string }).token;
		} catch {
			throw new UpliftyError('upload', 'Supabase returned a non-JSON body when signing an upload', {
				status: response.status,
				response: raw.slice(0, 500),
			});
		}
		if (!token) {
			throw new UpliftyError('upload', 'Supabase signed the upload but returned no token', {
				status: response.status,
				response: raw.slice(0, 500),
			});
		}

		return {
			method: 'PUT',
			// Built from the token and the route rather than from the `url` in the
			// response: that field is relative, and the published schema example
			// for it names a path the server no longer uses. The token is the only
			// part we actually need.
			url: `${signUrl}?token=${encodeURIComponent(token)}`,
			headers: { 'content-type': options.contentType },
			key,
			publicUrl: this.resolvePublicUrl(key),
			expiresAt: tokenExpiryMs(token),
		};
	}

	/** Where an object in a public bucket is readable. */
	private resolvePublicUrl(key: string): string {
		const { bucket, publicUrl } = this.options;
		if (publicUrl) return `${publicUrl.replace(/\/+$/, '')}/${encodeKeyPath(key)}`;
		return `${this.base}/object/public/${encodeURIComponent(bucket)}/${encodeKeyPath(key)}`;
	}

	/**
	 * Signed URL for reading an object from a private bucket, optionally
	 * transformed on the way out.
	 *
	 * Unlike uploads, the download route does honour a per-request lifetime.
	 *
	 * @param expiresIn - Lifetime in seconds. Defaults to 900.
	 */
	async createDownloadUrl(
		key: string,
		options: { expiresIn?: number; transform?: SupabaseTransform } = {},
	): Promise<string> {
		assertSafeKey(key);
		const { bucket } = this.options;
		const expiresIn = options.expiresIn ?? 900;
		if (!Number.isInteger(expiresIn) || expiresIn < 1) {
			throw new UpliftyError('validation', `expiresIn must be a positive integer, got ${expiresIn}`);
		}

		const url = `${this.base}/object/sign/${encodeURIComponent(bucket)}/${encodeKeyPath(key)}`;
		let response: Response;
		try {
			response = await fetch(url, {
				method: 'POST',
				headers: { ...this.authHeader, 'content-type': 'application/json' },
				body: JSON.stringify({ expiresIn, ...(options.transform ? { transform: options.transform } : {}) }),
			});
		} catch (error) {
			throw new UpliftyError('upload', `Could not reach Supabase Storage to sign a download for "${key}"`, {
				cause: error,
			});
		}

		const raw = await response.text().catch(() => '');
		if (!response.ok) {
			const { message } = parseError(raw);
			const status = effectiveStatus(response, raw);
			throw new UpliftyError(
				'upload',
				`Supabase refused to sign a download for "${key}": ${status} ${message ?? raw.slice(0, 200)}`,
				{ status, response: raw.slice(0, 500) },
			);
		}

		let signed: string | undefined;
		try {
			signed = (JSON.parse(raw) as { signedURL?: string }).signedURL;
		} catch {
			signed = undefined;
		}
		if (!signed) {
			throw new UpliftyError('upload', `Supabase returned no signedURL for "${key}"`, {
				status: response.status,
				response: raw.slice(0, 500),
			});
		}
		// `signedURL` is relative to the storage root, e.g. `/object/sign/...`.
		return signed.startsWith('http') ? signed : `${this.base}${signed}`;
	}

	/** Deletes an object. */
	async deleteObject(key: string): Promise<void> {
		assertSafeKey(key);
		const { bucket } = this.options;
		const url = `${this.base}/object/${encodeURIComponent(bucket)}/${encodeKeyPath(key)}`;

		let response: Response;
		try {
			response = await fetch(url, { method: 'DELETE', headers: this.authHeader });
		} catch (error) {
			throw new UpliftyError('upload', `Could not reach Supabase Storage to delete "${key}"`, { cause: error });
		}
		if (response.ok) return;

		const raw = await response.text().catch(() => '');
		const { code, message } = parseError(raw);
		const status = effectiveStatus(response, raw);
		// Already gone is the state the caller wanted. Supabase reports it as a
		// wire-level 400 wrapping an inner 404 / NoSuchKey, so checking
		// `response.status` alone made this throw.
		if (status === 404 || code === 'NoSuchKey') return;

		throw new UpliftyError('upload', `Failed to delete "${key}": ${status} ${message ?? response.statusText}`, {
			status,
			response: raw.slice(0, 500),
		});
	}
}
