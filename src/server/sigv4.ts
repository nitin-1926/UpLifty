/**
 * AWS Signature Version 4 query-string ("presigned URL") signing, implemented
 * against the WebCrypto API so it runs unchanged on Node 18+, Bun, Deno,
 * Cloudflare Workers and Vercel Edge.
 *
 * Scope is deliberately narrow. This signs URLs offline - it builds a canonical
 * string and derives a signature through four chained HMACs. It is not an S3
 * client: no requests, no retries, no XML parsing. That narrowness is what makes
 * owning the code reasonable instead of reckless.
 *
 * Verified against AWS's published test vectors in `src/__tests__/sigv4.test.ts`.
 *
 * @see https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html
 */

import { UpliftyError } from '../errors';

const ALGORITHM = 'AWS4-HMAC-SHA256';
const UNSIGNED_PAYLOAD = 'UNSIGNED-PAYLOAD';

const encoder = new TextEncoder();

const subtle = (): SubtleCrypto => {
	const c = globalThis.crypto;
	if (!c?.subtle) {
		throw new UpliftyError(
			'config',
			'WebCrypto (globalThis.crypto.subtle) is unavailable. Uplifty requires Node 18+, Bun, Deno, or an edge runtime.',
		);
	}
	return c.subtle;
};

const toHex = (bytes: ArrayBuffer | Uint8Array): string => {
	const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
	let out = '';
	for (let i = 0; i < view.length; i++) {
		out += view[i].toString(16).padStart(2, '0');
	}
	return out;
};

const sha256Hex = async (data: string): Promise<string> =>
	toHex(await subtle().digest('SHA-256', encoder.encode(data)));

const hmac = async (key: Uint8Array, data: string): Promise<Uint8Array> => {
	const cryptoKey = await subtle().importKey('raw', key as BufferSource, { name: 'HMAC', hash: 'SHA-256' }, false, [
		'sign',
	]);
	return new Uint8Array(await subtle().sign('HMAC', cryptoKey, encoder.encode(data)));
};

/**
 * Percent-encode per RFC 3986 as AWS requires. Note this is stricter than
 * `encodeURIComponent`, which leaves `!'()*` unescaped.
 *
 * @param value - The raw string to encode.
 * @param encodeSlash - When false, `/` passes through. Object key paths need this.
 */
export const uriEncode = (value: string, encodeSlash = true): string => {
	let out = '';
	for (const char of encoder.encode(value)) {
		const c = String.fromCharCode(char);
		if (/[A-Za-z0-9\-_.~]/.test(c)) {
			out += c;
		} else if (c === '/' && !encodeSlash) {
			out += c;
		} else {
			out += `%${char.toString(16).toUpperCase().padStart(2, '0')}`;
		}
	}
	return out;
};

/**
 * Derives the SigV4 signing key: four chained HMACs, each using the previous
 * digest as the key. Exported so tests can assert it against AWS's vector.
 */
export const deriveSigningKey = async (
	secretAccessKey: string,
	dateStamp: string,
	region: string,
	service: string,
): Promise<Uint8Array> => {
	const kDate = await hmac(encoder.encode(`AWS4${secretAccessKey}`), dateStamp);
	const kRegion = await hmac(kDate, region);
	const kService = await hmac(kRegion, service);
	return hmac(kService, 'aws4_request');
};

/** Formats a Date as the two timestamp shapes SigV4 needs. */
export const formatDates = (date: Date): { amzDate: string; dateStamp: string } => {
	const amzDate = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
	return { amzDate, dateStamp: amzDate.slice(0, 8) };
};

export interface PresignOptions {
	method: string;
	/** Host only, no scheme, e.g. `bucket.s3.us-east-1.amazonaws.com`. */
	host: string;
	/**
	 * URL scheme, including the colon. Defaults to `https:`. Only worth setting
	 * for a self-hosted endpoint served over plain http, such as a local MinIO.
	 * The scheme is not part of the signature.
	 */
	protocol?: string;
	/** Absolute path beginning with `/`. Encoded here - pass it raw. */
	path: string;
	region: string;
	service?: string;
	accessKeyId: string;
	secretAccessKey: string;
	sessionToken?: string;
	/** Seconds until the URL stops working. AWS caps this at 604800 (7 days). */
	expiresIn: number;
	/** Extra query parameters to sign, e.g. `response-content-disposition`. */
	query?: Record<string, string>;
	/**
	 * Headers to bind into the signature. `host` is added automatically. Any
	 * header signed here MUST be sent by the client with an identical value or
	 * the provider rejects the request - that binding is what lets the server
	 * enforce content type and size.
	 */
	headers?: Record<string, string>;
	/** Injectable for deterministic tests. Defaults to now. */
	date?: Date;
}

/**
 * Builds a presigned URL.
 *
 * @returns A fully-signed absolute URL, valid until `expiresIn` seconds elapse.
 */
export const presign = async (options: PresignOptions): Promise<string> => {
	const {
		method,
		host,
		protocol = 'https:',
		path,
		region,
		service = 's3',
		accessKeyId,
		secretAccessKey,
		sessionToken,
		expiresIn,
		query = {},
		headers = {},
		date = new Date(),
	} = options;

	// Number.isInteger first: both comparisons below are false for NaN, so a
	// bare range check lets `Number(undefined)` through and emits
	// `X-Amz-Expires=NaN`. That produces an opaque 400 at the provider, and
	// worse, poisons `expiresAt` so the client's own expiry guards - which
	// compare against it - silently stop firing.
	if (!Number.isInteger(expiresIn) || expiresIn < 1 || expiresIn > 604800) {
		throw new UpliftyError('config', `expiresIn must be an integer between 1 and 604800 seconds, got ${expiresIn}`);
	}

	const { amzDate, dateStamp } = formatDates(date);
	const scope = `${dateStamp}/${region}/${service}/aws4_request`;

	// `host` is always signed. Everything else the caller asked for joins it.
	const signedHeaderMap: Record<string, string> = { host, ...headers };
	// SigV4 requires header values with sequential spaces collapsed to one.
	// Providers do this when they recompute the signature, so skipping it here
	// yields SignatureDoesNotMatch for something as ordinary as a browser
	// reporting `text/plain;  charset=utf-8`.
	const lowerCased = Object.fromEntries(
		Object.entries(signedHeaderMap).map(([k, v]) => [k.toLowerCase(), String(v).trim().replace(/\s+/g, ' ')]),
	);
	// Names are deduped after lowercasing. `presign` is exported, so a caller
	// can pass both `Content-Type` and `content-type`; without this they would
	// appear twice in SignedHeaders and never verify.
	const canonicalHeaderNames = Object.keys(lowerCased).sort();
	const canonicalHeaders = canonicalHeaderNames.map(name => `${name}:${lowerCased[name]}\n`).join('');
	const signedHeaders = canonicalHeaderNames.join(';');

	const queryParams: Record<string, string> = {
		...query,
		'X-Amz-Algorithm': ALGORITHM,
		'X-Amz-Credential': `${accessKeyId}/${scope}`,
		'X-Amz-Date': amzDate,
		'X-Amz-Expires': String(expiresIn),
		'X-Amz-SignedHeaders': signedHeaders,
	};
	if (sessionToken) {
		queryParams['X-Amz-Security-Token'] = sessionToken;
	}

	// Canonical query strings sort by encoded key, then encoded value.
	const canonicalQuery = Object.keys(queryParams)
		.map(key => [uriEncode(key), uriEncode(queryParams[key])] as const)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([k, v]) => `${k}=${v}`)
		.join('&');

	const canonicalPath = uriEncode(path, false);

	const canonicalRequest = [
		method.toUpperCase(),
		canonicalPath,
		canonicalQuery,
		canonicalHeaders,
		signedHeaders,
		UNSIGNED_PAYLOAD,
	].join('\n');

	const stringToSign = [ALGORITHM, amzDate, scope, await sha256Hex(canonicalRequest)].join('\n');

	const signingKey = await deriveSigningKey(secretAccessKey, dateStamp, region, service);
	const signature = toHex(await hmac(signingKey, stringToSign));

	return `${protocol}//${host}${canonicalPath}?${canonicalQuery}&X-Amz-Signature=${signature}`;
};
