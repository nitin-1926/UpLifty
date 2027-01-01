import { UpliftyError } from '../errors';
import type { UploadTicket } from '../types';
import { providerFetch } from './http';
import { assertSafeKey, resolveKey } from './keys';
import { presign, uriEncode } from './sigv4';
import {
	CONTROL_CHARS,
	NON_ASCII,
	assertHostPart,
	assertHttpUrl,
	assertPathBucket,
	validateUpload,
} from './validate';

/** Headers a browser sets itself and refuses to let scripts override. */
const BROWSER_CONTROLLED_HEADERS = new Set(['host', 'content-length']);

/** S3 bucket naming rules, which are also what keeps a bucket out of the host. */
const BUCKET_PATTERN = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;

/** RFC 7230 token characters - the only thing legal in an HTTP header name. */
const HEADER_NAME_PATTERN = /^[A-Za-z0-9!#$%&'*+\-.^_`|~]+$/;

const STORAGE_CLASSES = ['STANDARD', 'STANDARD_IA', 'INTELLIGENT_TIERING', 'GLACIER_IR'] as const;
const ENCRYPTION_METHODS = ['AES256', 'aws:kms'] as const;

/** Standard object headers for a signed S3 PUT. Choose these on the server. */
export interface S3ObjectHeaders {
	/** Cache policy, e.g. `private, max-age=60` (seconds). */
	cacheControl?: string;
	/** How to present the file, e.g. `attachment; filename="report.pdf"`. */
	contentDisposition?: string;
	/** Encoding already applied to the bytes, e.g. `gzip`. Does not compress the file. */
	contentEncoding?: string;
	/** Storage tier, subject to provider support. */
	storageClass?: (typeof STORAGE_CLASSES)[number];
	/** Encryption at rest. */
	serverSideEncryption?: (typeof ENCRYPTION_METHODS)[number];
	/** Requires `serverSideEncryption: 'aws:kms'`. Visible to the uploader. */
	kmsKeyId?: string;
}

const OBJECT_HEADERS: Record<keyof S3ObjectHeaders, string> = {
	cacheControl: 'cache-control',
	contentDisposition: 'content-disposition',
	contentEncoding: 'content-encoding',
	storageClass: 'x-amz-storage-class',
	serverSideEncryption: 'x-amz-server-side-encryption',
	kmsKeyId: 'x-amz-server-side-encryption-aws-kms-key-id',
};

const objectHeaders = (...sources: (S3ObjectHeaders | undefined)[]): Record<string, string> => {
	const headers: Record<string, string> = {};
	for (const source of sources) {
		if (source === undefined) continue;
		if (!source || typeof source !== 'object' || Array.isArray(source)) {
			throw new UpliftyError('validation', 'S3 headers must be an object');
		}
		for (const [name, value] of Object.entries(source)) {
			// Only the mapped names may be signed. In particular, never accept an ACL.
			if (!HEADER_NAME_PATTERN.test(name) || !Object.hasOwn(OBJECT_HEADERS, name)) {
				throw new UpliftyError('validation', `Unsupported S3 header "${name}"`);
			}
			if (value === undefined) continue;
			if (
				typeof value !== 'string' ||
				!value.trim() ||
				CONTROL_CHARS.test(value) ||
				NON_ASCII.test(value) ||
				(name === 'storageClass' && !(STORAGE_CLASSES as readonly string[]).includes(value)) ||
				(name === 'serverSideEncryption' && !(ENCRYPTION_METHODS as readonly string[]).includes(value))
			) {
				throw new UpliftyError('validation', `Invalid S3 header value for "${name}"`);
			}
			// Browsers strip surrounding whitespace before sending the header.
			headers[OBJECT_HEADERS[name as keyof S3ObjectHeaders]] = value.trim();
		}
	}
	if (headers[OBJECT_HEADERS.kmsKeyId] && headers[OBJECT_HEADERS.serverSideEncryption] !== 'aws:kms') {
		throw new UpliftyError('validation', 'kmsKeyId requires aws:kms encryption');
	}
	return headers;
};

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
	 * Required by MinIO, Cloudflare R2 and Supabase. Automatic for AWS buckets
	 * whose name contains a dot, which fail TLS any other way.
	 */
	forcePathStyle?: boolean;
	/**
	 * Base URL objects are publicly readable at, e.g. a CDN domain. When omitted
	 * the canonical object URL is used, which will 403 on a private bucket - use
	 * `createDownloadUrl()` for those. Cloudflare R2 has no such canonical URL,
	 * so there `publicUrl` stays undefined on the ticket unless you set this.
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
	/** Signed PUT headers shared by all tickets. Allow their HTTP names in the bucket's CORS rule. */
	defaultHeaders?: S3ObjectHeaders;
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
	/** Signed object headers. Overrides `defaultHeaders` per field. Include each in CORS `AllowedHeaders`. */
	headers?: S3ObjectHeaders;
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
 * See https://github.com/nitin-1926/UpLifty/blob/HEAD/docs/server-side-uploads.md
 * for the full recipe and the ways `size` bites.
 */
export class S3 {
	private readonly options: Required<Pick<S3Options, 'region' | 'bucket' | 'expiresIn' | 'prefix'>> & S3Options;

	constructor(options: S3Options) {
		const missing = (['accessKeyId', 'secretAccessKey', 'region', 'bucket'] as const).filter(k => !options[k]);
		if (missing.length > 0) {
			throw new UpliftyError('config', `S3 requires: ${missing.join(', ')}`);
		}
		if (options.endpoint !== undefined) {
			assertHttpUrl('endpoint', options.endpoint);
		} else {
			assertHostPart('region', options.region);
		}
		// The bucket is concatenated into a hostname, so an unvalidated one is a
		// way to redirect a signed request somewhere else entirely - and
		// `deleteObject` makes that a request your server actually sends. This
		// only matters when the bucket is tenant-supplied, which is exactly what
		// "bring your own bucket" products do.
		//
		// A path-style endpoint keeps the bucket out of the host, and providers
		// there have looser rules: `user_avatars` is a valid Supabase bucket.
		if (options.endpoint !== undefined && options.forcePathStyle) {
			assertPathBucket(options.bucket);
		} else if (!BUCKET_PATTERN.test(options.bucket)) {
			throw new UpliftyError(
				'config',
				`bucket "${options.bucket}" is not a valid S3 bucket name (lowercase letters, digits, dots and hyphens; 3-63 characters)`,
			);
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

		// Already validated in the constructor; this cannot throw. The scheme is
		// carried through, because rewriting `http://` to `https://` breaks every
		// local MinIO. AWS China lives under its own domain suffix.
		const base = new URL(endpoint ?? `https://s3.${region}.amazonaws.com${region.startsWith('cn-') ? '.cn' : ''}`);
		// Supabase's S3 endpoint lives under /storage/v1/s3, so keep the base path.
		const basePath = base.pathname.replace(/\/+$/, '');

		// AWS's wildcard certificate covers one label, so a bucket with a dot in it
		// can never pass TLS as a subdomain and has to be addressed by path.
		const pathStyle = forcePathStyle || (!endpoint && bucket.includes('.'));
		const host = pathStyle ? base.host : `${bucket}.${base.host}`;
		const path = pathStyle ? `${basePath}/${bucket}/${key}` : `${basePath}/${key}`;

		// The signed path is percent-encoded, so the plain-text object URL has to
		// be too. Otherwise a key containing `#` or `?` silently addresses a
		// different object than the one that was signed.
		return { host, protocol: base.protocol, path, objectUrl: `${base.protocol}//${host}${uriEncode(path, false)}` };
	}

	/** Where an object is publicly readable, given the configured CDN base. */
	private resolvePublicUrl(key: string, objectUrl: string): string | undefined {
		const { publicUrl } = this.options;
		if (!publicUrl) {
			// R2 never serves the public from its API host, only from r2.dev or a
			// custom domain, so this URL would be broken even for a public bucket.
			return new URL(objectUrl).host.endsWith('.r2.cloudflarestorage.com') ? undefined : objectUrl;
		}
		return `${publicUrl.replace(/\/+$/, '')}/${uriEncode(key, false)}`;
	}

	private validate(options: CreateUploadTicketOptions): void {
		const { metadata } = options;
		const { maxSize, allowedContentTypes } = this.options;

		validateUpload(options, { maxSize, allowedContentTypes });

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
			if (NON_ASCII.test(value)) {
				throw new UpliftyError(
					'validation',
					`metadata value for "${name}" must be ASCII; wrap it in encodeURIComponent() and decode it on read`,
				);
			}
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
		const key = resolveKey({ key: options.key, fileName, prefix });

		const { host, protocol, path, objectUrl } = this.resolveTarget(key);

		// Binding these into the signature is what makes the ticket safe to hand
		// out: the client cannot change the type it declared, nor upload more
		// bytes than it said it would.
		const signedHeaders: Record<string, string> = {
			'content-type': contentType,
			'content-length': String(size),
			...objectHeaders(this.options.defaultHeaders, options.headers),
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
			// Not followed: a redirect would let whoever runs a tenant-supplied
			// endpoint bounce this request to an address inside your network.
			response = await providerFetch(url, { method: 'DELETE', redirect: 'manual' });
		} catch (error) {
			throw new UpliftyError('upload', `Could not reach storage to delete "${key}"`, { cause: error });
		}
		if (response.ok) return;

		// S3 returns 204 for an absent object, but some compatible servers say 404,
		// which is also the state the caller wanted. A missing *bucket* is a 404
		// too, and calling that a success would report every delete as done while
		// the objects sit in the bucket you meant.
		// The tag, not the bare word: S3 echoes the key back in the same body.
		const raw = await response.text().catch(() => undefined);
		if (response.status === 404 && raw !== undefined && !raw.includes('<Code>NoSuchBucket</Code>')) return;
		const redirected = response.status >= 300 && response.status < 400 ? ' (redirects are not followed)' : '';
		throw new UpliftyError(
			'upload',
			`Failed to delete "${key}": ${response.status} ${response.statusText}${redirected}`,
			{ status: response.status, response: raw?.slice(0, 500) },
		);
	}
}
