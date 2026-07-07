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
