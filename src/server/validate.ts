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
	if (!fileName) {
		throw new UpliftyError('validation', 'fileName is required');
	}
	if (!contentType) {
		throw new UpliftyError('validation', 'contentType is required');
	}
	// contentType is signed and handed back for the client to set as a header. A
	// newline in it splits the canonical-headers block and, in any lenient HTTP
	// client, injects a header.
	if (CONTROL_CHARS.test(contentType)) {
		throw new UpliftyError('validation', 'contentType must not contain control characters');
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
};
