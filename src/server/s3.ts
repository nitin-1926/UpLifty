import { UpliftyError } from '../errors';
import type { UploadTicket } from '../types';
import { isContentTypeAllowed } from '../mime';
import { assertSafeKey, generateKey } from './keys';
import { presign, uriEncode } from './sigv4';

/** Headers a browser sets itself and refuses to let scripts override. */
const BROWSER_CONTROLLED_HEADERS = new Set(['host', 'content-length']);

/** S3 bucket naming rules, which are also what keeps a bucket out of the host. */
const BUCKET_PATTERN = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;

/** RFC 7230 token characters - the only thing legal in an HTTP header name. */
const HEADER_NAME_PATTERN = /^[A-Za-z0-9!#$%&'*+\-.^_`|~]+$/;

/** Control characters, which must never reach a header value or a signed string. */
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

export interface S3Options {
	accessKeyId: string;
	secretAccessKey: string;
	/** For STS / assumed-role credentials. */
	sessionToken?: string;
	region: string;
	bucket: string;
	/**
	 * Custom S3-compatible endpoint, e.g. `https://<account>.r2.cloudflarestorage.com`.
	 * Omit for AWS S3. A path component is preserved, which Supabase needs.
	 */
	endpoint?: string;
	/**
	 * Use `endpoint/bucket/key` instead of `bucket.endpoint/key`.
	 * Required by MinIO, Cloudflare R2 and Supabase.
	 */
	forcePathStyle?: boolean;
	/**
	 * Base URL objects are publicly readable at, e.g. a CDN domain. When omitted
	 * the canonical object URL is used, which will 403 on a private bucket - use
	 * `createDownloadUrl()` for those.
	 */
	publicUrl?: string;
	/** Default key prefix for generated keys, e.g. `uploads/`. */
	prefix?: string;
	/** Default ticket lifetime in seconds. Defaults to 900 (15 minutes). */
	expiresIn?: number;
	/**
	 * Largest upload permitted, in bytes. Enforced twice: rejected here before
	 * signing, and bound into the signature via `content-length` so a client
	 * cannot exceed the size it declared.
	 */
	maxSize?: number;
	/** Allowlist of content types. Supports `image/*` wildcards. Empty means allow all. */
	allowedContentTypes?: string[];
}

export interface CreateUploadTicketOptions {
	/** Original file name. Used to build the key and choose an extension. */
	fileName: string;
	/** MIME type. Bound into the signature - the client must send it verbatim. */
	contentType: string;
	/** Exact byte length. Bound into the signature. */
	size: number;
	/** Explicit key. When omitted a collision-free one is generated from `fileName`. */
	key?: string;
	/** Overrides the instance prefix for this ticket only. */
	prefix?: string;
	/** Overrides the instance lifetime for this ticket only. */
	expiresIn?: number;
	/**
	 * Written as `x-amz-meta-*` headers. The client must echo them, so every key
	 * used here must also appear in the bucket's CORS `AllowedHeaders`.
	 */
	metadata?: Record<string, string>;
}

/**
 * Mints presigned tickets for AWS S3 and any S3-compatible backend.
 *
 * This class holds your secret key and must only ever be constructed on a
 * server, an edge function, or another trusted runtime - never in browser code.
 *
 * There is no `upload()` method, and that is not the same as being unable to
 * upload from a server. A ticket is a presigned PUT URL plus the headers it was
 * signed with; any HTTP client that sends those headers verbatim can redeem one,
 * including `fetch` in this same process:
 *
 * ```ts
 * const ticket = await storage.createUploadTicket({
 *   fileName: 'creative.jpg',
 *   contentType: 'image/jpeg',
 *   size: bytes.byteLength, // must be exact - content-length is signed
 * });
 * await fetch(ticket.url, { method: 'PUT', headers: ticket.headers, body: bytes });
 * ```
 *
 * See `docs/server-side-uploads.md` for the full recipe and the ways `size` bites.
 */
export class S3 {
	private readonly options: Required<Pick<S3Options, 'region' | 'bucket' | 'expiresIn' | 'prefix'>> & S3Options;

	constructor(options: S3Options) {
		const missing = (['accessKeyId', 'secretAccessKey', 'region', 'bucket'] as const).filter(k => !options[k]);
		if (missing.length > 0) {
			throw new UpliftyError('config', `S3 requires: ${missing.join(', ')}`);
		}
		// The bucket is concatenated into a hostname, so an unvalidated one is a
		// way to redirect a signed request somewhere else entirely - and
		// `deleteObject` makes that a request your server actually sends. This
		// only matters when the bucket is tenant-supplied, which is exactly what
		// "bring your own bucket" products do.
		if (!BUCKET_PATTERN.test(options.bucket)) {
			throw new UpliftyError(
				'config',
				`bucket "${options.bucket}" is not a valid S3 bucket name (lowercase letters, digits, dots and hyphens; 3-63 characters)`,
			);
		}
		if (options.endpoint !== undefined) {
			let parsed: URL;
			try {
				parsed = new URL(options.endpoint);
			} catch {
				throw new UpliftyError('config', `endpoint is not a valid URL: "${options.endpoint}"`);
			}
			if (parsed.username || parsed.password || parsed.search || parsed.hash) {
				throw new UpliftyError(
					'config',
					'endpoint must not carry credentials, a query string, or a fragment',
				);
			}
			if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
				throw new UpliftyError('config', `endpoint must be http or https, got "${parsed.protocol}"`);
			}
		}
		// Not `{ expiresIn: 900, ...options }`: a spread lets an explicit
		// `expiresIn: undefined` overwrite the default, which the `Required<>`
		// type then lies about. That produced `X-Amz-Expires=undefined` and a
		// NaN `expiresAt`, which silently disables the client's expiry guards.
		this.options = {
			...options,
			expiresIn: options.expiresIn ?? 900,
			prefix: options.prefix ?? '',
		};
	}

	/**
	 * Resolves the host and path for an object key, honouring custom endpoints
	 * and path-style addressing.
	 */
	private resolveTarget(key: string): { host: string; protocol: string; path: string; objectUrl: string } {
		const { bucket, region, endpoint, forcePathStyle } = this.options;

		// The signed path is percent-encoded, so the plain-text object URL has to
		// be too. Otherwise a key containing `#` or `?` silently addresses a
		// different object than the one that was signed.
		const encodedKey = uriEncode(key, false);

		if (!endpoint) {
			// AWS S3, virtual-hosted style.
			const host = `${bucket}.s3.${region}.amazonaws.com`;
			return { host, protocol: 'https:', path: `/${key}`, objectUrl: `https://${host}/${encodedKey}` };
		}

		// Already validated in the constructor; this cannot throw.
		const parsed = new URL(endpoint);
		// Carry the scheme through. Dropping it silently rewrote `http://` to
		// `https://`, which broke every local MinIO setup with a TLS error that
		// pointed nowhere near the cause.
		const scheme = parsed.protocol;
		// Supabase's S3 endpoint lives under /storage/v1/s3, so keep the base path.
		const basePath = parsed.pathname.replace(/\/+$/, '');

		if (forcePathStyle) {
			const path = `${basePath}/${bucket}/${key}`;
			return {
				host: parsed.host,
				protocol: scheme,
				path,
				objectUrl: `${scheme}//${parsed.host}${basePath}/${bucket}/${encodedKey}`,
			};
		}
		const host = `${bucket}.${parsed.host}`;
		const path = `${basePath}/${key}`;
		return { host, protocol: scheme, path, objectUrl: `${scheme}//${host}${basePath}/${encodedKey}` };
	}

	/** Where an object is publicly readable, given the configured CDN base. */
	private resolvePublicUrl(key: string, objectUrl: string): string {
		const { publicUrl } = this.options;
		if (!publicUrl) return objectUrl;
		return `${publicUrl.replace(/\/+$/, '')}/${uriEncode(key, false)}`;
	}

	private validate(options: CreateUploadTicketOptions): void {
		const { fileName, contentType, size, metadata } = options;
		const { maxSize, allowedContentTypes } = this.options;

		if (!fileName) {
			throw new UpliftyError('validation', 'fileName is required');
		}
		if (!contentType) {
			throw new UpliftyError('validation', 'contentType is required');
		}
		// contentType is signed and handed back for the client to set as a
		// header. A newline in it splits the canonical-headers block and, in any
		// lenient HTTP client, injects a header.
		if (CONTROL_CHARS.test(contentType)) {
			throw new UpliftyError('validation', 'contentType must not contain control characters');
		}
		for (const [name, value] of Object.entries(metadata ?? {})) {
			// Metadata names become header names verbatim. Without this a `;`
			// splits the SignedHeaders list and a CRLF lands inside a header name.
			if (!HEADER_NAME_PATTERN.test(name)) {
				throw new UpliftyError(
					'validation',
					`metadata key "${name}" is not a valid HTTP header name (letters, digits and !#$%&'*+-.^_\`|~)`,
				);
			}
			if (CONTROL_CHARS.test(value)) {
				throw new UpliftyError(
					'validation',
					`metadata value for "${name}" must not contain control characters`,
				);
			}
		}
		if (!Number.isInteger(size) || size < 0) {
			throw new UpliftyError('validation', `size must be a non-negative integer, got ${size}`);
		}
		if (maxSize !== undefined && size > maxSize) {
			throw new UpliftyError('validation', `File is ${size} bytes, which exceeds the ${maxSize} byte limit`);
		}
		if (!isContentTypeAllowed(contentType, allowedContentTypes)) {
			throw new UpliftyError(
				'validation',
				`Content type "${contentType}" is not allowed. Permitted: ${allowedContentTypes?.join(', ')}`,
			);
		}
	}

	/**
	 * Mints a ticket for one file upload. Your credentials never leave this
	 * process.
	 *
	 * Usually the browser redeems it, but nothing here is browser-specific - if
	 * you already hold the bytes, redeem it with `fetch` on this server. See the
	 * `S3` class docs for the four-line version.
	 *
	 * @throws {UpliftyError} with code `validation` if the file breaks a configured constraint.
	 */
	async createUploadTicket(options: CreateUploadTicketOptions): Promise<UploadTicket> {
		this.validate(options);

		const { fileName, contentType, size, metadata } = options;
		const expiresIn = options.expiresIn ?? this.options.expiresIn;
		const prefix = options.prefix ?? this.options.prefix;
		const key = options.key ?? generateKey(fileName, prefix);
		assertSafeKey(key);

		// Defence in depth against the most damaging way to misuse this API:
		// spreading a request body straight into these options, which lets a
		// client name any `key` it likes and overwrite another tenant's object.
		// A generated key is inside the prefix by construction; an explicit one
		// has to prove it.
		if (options.key !== undefined && prefix) {
			const normalized = prefix.endsWith('/') ? prefix : `${prefix}/`;
			if (!key.startsWith(normalized)) {
				throw new UpliftyError(
					'validation',
					`Explicit key "${key}" must start with the configured prefix "${normalized}". Never build a key from unvalidated client input.`,
				);
			}
		}

		const { host, protocol, path, objectUrl } = this.resolveTarget(key);

		// Binding these into the signature is what makes the ticket safe to hand
		// out: the client cannot change the type it declared, nor upload more
		// bytes than it said it would.
		const signedHeaders: Record<string, string> = {
			'content-type': contentType,
			'content-length': String(size),
		};
		for (const [name, value] of Object.entries(metadata ?? {})) {
			signedHeaders[`x-amz-meta-${name.toLowerCase()}`] = value;
		}

		const url = await presign({
			method: 'PUT',
			host,
			protocol,
			path,
			region: this.options.region,
			accessKeyId: this.options.accessKeyId,
			secretAccessKey: this.options.secretAccessKey,
			sessionToken: this.options.sessionToken,
			expiresIn,
			headers: signedHeaders,
		});

		// Hand back only the headers a browser will actually let us set.
		const headers = Object.fromEntries(
			Object.entries(signedHeaders).filter(([name]) => !BROWSER_CONTROLLED_HEADERS.has(name)),
		);

		return {
			method: 'PUT',
			url,
			headers,
			key,
			publicUrl: this.resolvePublicUrl(key, objectUrl),
			expiresAt: Date.now() + expiresIn * 1000,
		};
	}

	/**
	 * Presigned GET URL for reading an object from a private bucket.
	 *
	 * @param expiresIn - Lifetime in seconds. Defaults to the instance setting.
	 */
	async createDownloadUrl(key: string, expiresIn?: number): Promise<string> {
		assertSafeKey(key);
		const { host, protocol, path } = this.resolveTarget(key);
		return presign({
			method: 'GET',
			host,
			protocol,
			path,
			region: this.options.region,
			accessKeyId: this.options.accessKeyId,
			secretAccessKey: this.options.secretAccessKey,
			sessionToken: this.options.sessionToken,
			expiresIn: expiresIn ?? this.options.expiresIn,
		});
	}

	/**
	 * Deletes an object. Unlike the other methods this performs a network
	 * request, since deletion has no browser half.
	 */
	async deleteObject(key: string): Promise<void> {
		assertSafeKey(key);
		const { host, protocol, path } = this.resolveTarget(key);
		const url = await presign({
			method: 'DELETE',
			host,
			protocol,
			path,
			region: this.options.region,
			accessKeyId: this.options.accessKeyId,
			secretAccessKey: this.options.secretAccessKey,
			sessionToken: this.options.sessionToken,
			expiresIn: 60,
		});

		// The one method here that performs real network I/O, so it is also the
		// one that can throw a raw TypeError on DNS/TLS/offline failures.
		let response: Response;
		try {
			response = await fetch(url, { method: 'DELETE' });
		} catch (error) {
			throw new UpliftyError('upload', `Could not reach storage to delete "${key}"`, { cause: error });
		}
		// S3 returns 204 on success, and also on deleting something absent.
		if (!response.ok && response.status !== 404) {
			throw new UpliftyError('upload', `Failed to delete "${key}": ${response.status} ${response.statusText}`, {
				status: response.status,
				response: (await response.text().catch(() => '')).slice(0, 500),
			});
		}
	}
}
