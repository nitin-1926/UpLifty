/**
 * Upload constraints every provider shares, so a limit means the same thing and
 * fails with the same message whichever adapter you reached for.
 *
 * Provider-specific checks stay with their provider: S3 validates metadata as
 * HTTP header names because that is what it turns them into, Cloudflare Images
 * validates them as a JSON budget because that is what it turns them into.
 */

import { UpliftyError } from '../errors';
import { isContentTypeAllowed } from '../mime';

/** Control characters, which must never reach a header value or a signed string. */
// eslint-disable-next-line no-control-regex
export const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

/**
 * Anything outside printable ASCII. We sign UTF-8 bytes but HTTP clients send
 * header values as Latin-1 or refuse them, so `José` can never verify.
 */
export const NON_ASCII = /[^\x20-\x7e]/;

/**
 * Guards a value that gets concatenated into a hostname. Without it a
 * tenant-supplied region or account ID such as `evil.example/x` aims a signed
 * request - and `deleteObject`, which your server sends - at another host.
 */
export const assertHostPart = (name: string, value: string): void => {
	if (!/^[a-z0-9.-]+$/i.test(value)) {
		throw new UpliftyError('config', `${name} "${value}" may contain only letters, digits, dots and hyphens`);
	}
};

/** Guards a bucket that goes into a URL path rather than a hostname. */
export const assertPathBucket = (bucket: string): void => {
	if (bucket.includes('/') || bucket === '.' || bucket === '..' || CONTROL_CHARS.test(bucket)) {
		throw new UpliftyError('config', `bucket "${bucket}" must be a single path segment`);
	}
};

/** Validates a caller-supplied base URL. */
export const assertHttpUrl = (name: string, value: string): void => {
	let parsed: URL;
	try {
		parsed = new URL(value);
	} catch {
		throw new UpliftyError('config', `${name} is not a valid URL: "${value}"`);
	}
	if (parsed.username || parsed.password || parsed.search || parsed.hash) {
		throw new UpliftyError('config', `${name} must not carry credentials, a query string, or a fragment`);
	}
	if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
		throw new UpliftyError('config', `${name} must be http or https, got "${parsed.protocol}"`);
	}
};

export interface UploadConstraints {
	maxSize?: number;
	allowedContentTypes?: string[];
}

export interface UploadDescriptor {
	fileName: string;
	contentType: string;
	size: number;
}

/**
 * @throws {UpliftyError} with code `validation` on the first constraint broken.
 */
export const validateUpload = (
	{ fileName, contentType, size }: UploadDescriptor,
	{ maxSize, allowedContentTypes }: UploadConstraints,
): void => {
	// Typed as strings, but these arrive from a JSON request body, where a client
	// can send `fileName: 123` and turn a 400 into an unhandled TypeError.
	if (!fileName || typeof fileName !== 'string') {
		throw new UpliftyError('validation', 'fileName is required and must be a string');
	}
	if (!contentType || typeof contentType !== 'string') {
		throw new UpliftyError('validation', 'contentType is required and must be a string');
	}
	// contentType is signed and handed back for the client to set as a header. A
	// newline in it splits the canonical-headers block and, in any lenient HTTP
	// client, injects a header.
	if (CONTROL_CHARS.test(contentType)) {
		throw new UpliftyError('validation', 'contentType must not contain control characters');
	}
	if (NON_ASCII.test(contentType)) {
		throw new UpliftyError('validation', 'contentType must contain only ASCII characters');
	}
	if (!Number.isInteger(size) || size < 0) {
		throw new UpliftyError('validation', `size must be a non-negative integer, got ${size}`);
	}
	// `size > NaN` is false, so `maxSize: Number(process.env.UNSET)` would
	// silently remove the limit.
	if (maxSize !== undefined && Number.isNaN(maxSize)) {
		throw new UpliftyError('config', 'maxSize is NaN');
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
};
