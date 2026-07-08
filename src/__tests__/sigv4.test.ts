import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { deriveSigningKey, formatDates, presign, uriEncode } from '../server/sigv4';

const toHex = (bytes: Uint8Array): string =>
	Array.from(bytes)
		.map(b => b.toString(16).padStart(2, '0'))
		.join('');

const AWS_EXAMPLE_SECRET = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';

/**
 * The anchor test. This signature is published by AWS, so it was not produced by
 * this implementation - if this passes, our canonical request, string-to-sign
 * and key derivation all agree with AWS end to end.
 *
 * @see https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html
 */
describe('SigV4 against the AWS published presigned-URL vector', () => {
	it('produces the documented presigned GET signature', async () => {
		const url = await presign({
			method: 'GET',
			host: 'examplebucket.s3.amazonaws.com',
			path: '/test.txt',
			region: 'us-east-1',
			service: 's3',
			accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
			secretAccessKey: AWS_EXAMPLE_SECRET,
			expiresIn: 86400,
			date: new Date('2013-05-24T00:00:00Z'),
		});

		expect(new URL(url).searchParams.get('X-Amz-Signature')).toBe(
			'aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404',
		);
	});
});

/**
 * Differential test: derive the same key with Node's HMAC instead of WebCrypto.
 * An independent implementation agreeing is stronger evidence than a constant
 * copied into the file, because a copied constant can only ever be as trustworthy
 * as whoever copied it.
 */
