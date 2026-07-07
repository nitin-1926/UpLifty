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
