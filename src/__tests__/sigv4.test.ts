import { createHash, createHmac } from 'node:crypto';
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
describe('signing key derivation, cross-checked against node:crypto', () => {
	const referenceKey = (secret: string, stamp: string, region: string, service: string): string => {
		const hmac = (key: Buffer | string, data: string): Buffer =>
			createHmac('sha256', key).update(data, 'utf8').digest();
		let key = hmac(`AWS4${secret}`, stamp);
		key = hmac(key, region);
		key = hmac(key, service);
		return hmac(key, 'aws4_request').toString('hex');
	};

	it.each([
		['20150830', 'us-east-1', 'iam'],
		['20130524', 'us-east-1', 's3'],
		['20240101', 'ap-south-1', 's3'],
		['20240101', 'auto', 's3'],
	])('matches node:crypto for %s / %s / %s', async (stamp, region, service) => {
		const ours = await deriveSigningKey(AWS_EXAMPLE_SECRET, stamp, region, service);
		expect(toHex(ours)).toBe(referenceKey(AWS_EXAMPLE_SECRET, stamp, region, service));
	});
});

describe('uriEncode', () => {
	it('leaves RFC 3986 unreserved characters alone', () => {
		expect(uriEncode('abcXYZ019-_.~')).toBe('abcXYZ019-_.~');
	});

	it('escapes characters encodeURIComponent would not', () => {
		expect(uriEncode("!'()*")).toBe('%21%27%28%29%2A');
	});

	it('escapes spaces as %20, never as +', () => {
		expect(uriEncode('a b')).toBe('a%20b');
	});

	it('preserves path separators only when asked', () => {
		expect(uriEncode('/a/b', false)).toBe('/a/b');
		expect(uriEncode('/a/b', true)).toBe('%2Fa%2Fb');
	});

	it('percent-encodes multi-byte UTF-8 per byte', () => {
		expect(uriEncode('é')).toBe('%C3%A9');
	});
});

describe('formatDates', () => {
	it('emits both SigV4 timestamp shapes', () => {
		expect(formatDates(new Date('2013-05-24T00:00:00Z'))).toEqual({
			amzDate: '20130524T000000Z',
			dateStamp: '20130524',
		});
	});
});

describe('presign guardrails', () => {
	const base = {
		method: 'PUT',
		host: 'b.s3.us-east-1.amazonaws.com',
		path: '/k',
		region: 'us-east-1',
		accessKeyId: 'AKIA',
		secretAccessKey: 'secret',
	};

	it('rejects a lifetime beyond the AWS 7-day maximum', async () => {
		await expect(presign({ ...base, expiresIn: 604801 })).rejects.toThrow(/between 1 and 604800/);
	});

	it('rejects a non-positive lifetime', async () => {
		await expect(presign({ ...base, expiresIn: 0 })).rejects.toThrow(/between 1 and 604800/);
	});

	it('includes a session token when credentials are temporary', async () => {
		const url = await presign({ ...base, expiresIn: 900, sessionToken: 'tok/en+value' });
		expect(new URL(url).searchParams.get('X-Amz-Security-Token')).toBe('tok/en+value');
	});

	it('binds every supplied header into X-Amz-SignedHeaders, sorted', async () => {
		const url = await presign({
			...base,
			expiresIn: 900,
			headers: { 'Content-Type': 'image/png', 'content-length': '42' },
		});
		expect(new URL(url).searchParams.get('X-Amz-SignedHeaders')).toBe('content-length;content-type;host');
	});

	it('changes the signature when a signed header value changes', async () => {
		const date = new Date('2024-01-01T00:00:00Z');
		const png = await presign({ ...base, expiresIn: 900, date, headers: { 'content-type': 'image/png' } });
		const jpeg = await presign({ ...base, expiresIn: 900, date, headers: { 'content-type': 'image/jpeg' } });
		expect(new URL(png).searchParams.get('X-Amz-Signature')).not.toBe(
			new URL(jpeg).searchParams.get('X-Amz-Signature'),
		);
	});

	it('encodes key paths without encoding the separators', async () => {
		const url = await presign({ ...base, path: '/folder/my file.png', expiresIn: 900 });
		expect(url).toContain('/folder/my%20file.png');
	});
});

/**
 * AWS publishes no vector for the request this library actually makes: a PUT
 * with signed content headers, an awkward key and temporary credentials. So the
 * canonical request is written out here by hand, from the spec, and hashed with
 * node:crypto. Corrupting header joining, query sorting or path encoding in the
 * signer passed every other test in this file.
 */
describe('full PUT signature, cross-checked against node:crypto', () => {
	it('matches a hand-written canonical request', async () => {
		const url = await presign({
			method: 'PUT',
			host: 'b.s3.us-east-1.amazonaws.com',
			path: '/dir/a b(1)+&é.png',
			region: 'us-east-1',
			accessKeyId: 'AKIA',
			secretAccessKey: AWS_EXAMPLE_SECRET,
			sessionToken: 'tok/en+value=',
			expiresIn: 900,
			headers: { 'content-type': 'image/png', 'content-length': '42' },
			date: new Date('2024-01-02T03:04:05Z'),
		});

		const canonicalRequest = [
			'PUT',
			'/dir/a%20b%281%29%2B%26%C3%A9.png',
			[
				'X-Amz-Algorithm=AWS4-HMAC-SHA256',
				'X-Amz-Credential=AKIA%2F20240102%2Fus-east-1%2Fs3%2Faws4_request',
				'X-Amz-Date=20240102T030405Z',
				'X-Amz-Expires=900',
				'X-Amz-Security-Token=tok%2Fen%2Bvalue%3D',
				'X-Amz-SignedHeaders=content-length%3Bcontent-type%3Bhost',
			].join('&'),
			'content-length:42',
			'content-type:image/png',
			'host:b.s3.us-east-1.amazonaws.com',
			'',
			'content-length;content-type;host',
			'UNSIGNED-PAYLOAD',
		].join('\n');
		const stringToSign = [
			'AWS4-HMAC-SHA256',
			'20240102T030405Z',
			'20240102/us-east-1/s3/aws4_request',
			createHash('sha256').update(canonicalRequest).digest('hex'),
		].join('\n');
		const key = ['20240102', 'us-east-1', 's3', 'aws4_request'].reduce<Buffer | string>(
			(k, part) => createHmac('sha256', k).update(part).digest(),
			`AWS4${AWS_EXAMPLE_SECRET}`,
		);

		expect(new URL(url).searchParams.get('X-Amz-Signature')).toBe(
			createHmac('sha256', key).update(stringToSign).digest('hex'),
		);
	});
});
