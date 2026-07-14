import { describe, expect, it } from 'vitest';
import { MinIO, R2, S3, Spaces, Supabase } from '../server';

const credentials = {
	accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
	secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
};

const s3 = new S3({ ...credentials, region: 'us-east-1', bucket: 'my-bucket' });

const png = { fileName: 'cat.png', contentType: 'image/png', size: 1024 };

describe('S3 construction', () => {
	it('names every missing required option at once', () => {
		// @ts-expect-error - deliberately incomplete
		expect(() => new S3({ accessKeyId: 'x' })).toThrow(/secretAccessKey, region, bucket/);
	});

	it('rejects an unparseable endpoint at construction, not at ticket time', () => {
		expect(() => new S3({ ...credentials, region: 'auto', bucket: 'buk', endpoint: 'not a url' })).toThrow(
			/not a valid URL/,
		);
	});

	it('rejects a bucket name that could smuggle a host', () => {
		// `deleteObject` turns an unvalidated bucket into a request the server
		// actually sends, so this is checked before anything is signed.
		expect(() => new S3({ ...credentials, region: 'us-east-1', bucket: 'attacker.com/x' })).toThrow(
			/not a valid S3 bucket name/,
		);
		expect(() => new S3({ ...credentials, region: 'us-east-1', bucket: 'b' })).toThrow(/not a valid S3 bucket/);
	});

	it('rejects an endpoint carrying credentials or a query string', () => {
		expect(
			() => new S3({ ...credentials, region: 'auto', bucket: 'buk', endpoint: 'https://u:p@example.com' }),
		).toThrow(/must not carry credentials/);
		expect(
			() => new S3({ ...credentials, region: 'auto', bucket: 'buk', endpoint: 'https://example.com?a=1' }),
		).toThrow(/must not carry credentials/);
	});
});

describe('createUploadTicket', () => {
	it('mints a signed PUT ticket', async () => {
		const ticket = await s3.createUploadTicket(png);

		expect(ticket.method).toBe('PUT');
		const url = new URL(ticket.url);
		expect(url.host).toBe('my-bucket.s3.us-east-1.amazonaws.com');
		expect(url.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256');
		expect(url.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
		expect(ticket.key).toMatch(/-cat\.png$/);
	});

	it('binds content type and length into the signature', async () => {
		const ticket = await s3.createUploadTicket(png);
		expect(new URL(ticket.url).searchParams.get('X-Amz-SignedHeaders')).toBe('content-length;content-type;host');
	});

	it('omits headers the browser refuses to let scripts set', async () => {
		const ticket = await s3.createUploadTicket(png);
		// Content-Length is signed, but returning it would make XHR throw.
		expect(Object.keys(ticket.headers ?? {})).toEqual(['content-type']);
		expect(ticket.headers?.['content-type']).toBe('image/png');
	});

	it('signs metadata as x-amz-meta-* and returns it for the client to echo', async () => {
		const ticket = await s3.createUploadTicket({ ...png, metadata: { userId: '42' } });
		expect(ticket.headers?.['x-amz-meta-userid']).toBe('42');
		expect(new URL(ticket.url).searchParams.get('X-Amz-SignedHeaders')).toContain('x-amz-meta-userid');
	});

	it('honours an explicit key', async () => {
		const ticket = await s3.createUploadTicket({ ...png, key: 'avatars/me.png' });
		expect(ticket.key).toBe('avatars/me.png');
		expect(ticket.url).toContain('/avatars/me.png?');
	});

	it('refuses an explicit key that tries to escape its prefix', async () => {
		await expect(s3.createUploadTicket({ ...png, key: '../../secret' })).rejects.toThrow(/relative path/);
	});

	it('sets expiresAt from the requested lifetime', async () => {
		const before = Date.now();
		const ticket = await s3.createUploadTicket({ ...png, expiresIn: 60 });
		expect(ticket.expiresAt).toBeGreaterThanOrEqual(before + 60_000);
		expect(ticket.expiresAt).toBeLessThan(before + 61_000);
	});

	it('percent-encodes spaces in generated keys', async () => {
		const ticket = await s3.createUploadTicket({ ...png, key: 'a b.png' });
		expect(ticket.url).toContain('/a%20b.png?');
	});
});

describe('createUploadTicket validation', () => {
	const limited = new S3({
		...credentials,
		region: 'us-east-1',
		bucket: 'buk',
		maxSize: 5_000,
		allowedContentTypes: ['image/*'],
	});

	it('rejects a file over the size limit', async () => {
		await expect(limited.createUploadTicket({ ...png, size: 5_001 })).rejects.toThrow(/exceeds the 5000 byte/);
	});

	it('accepts a file exactly at the limit', async () => {
		await expect(limited.createUploadTicket({ ...png, size: 5_000 })).resolves.toBeDefined();
	});

	it('rejects a disallowed content type', async () => {
		await expect(limited.createUploadTicket({ ...png, contentType: 'application/pdf' })).rejects.toThrow(
			/not allowed/,
		);
	});

	it('rejects a negative or fractional size', async () => {
		await expect(limited.createUploadTicket({ ...png, size: -1 })).rejects.toThrow(/non-negative integer/);
		await expect(limited.createUploadTicket({ ...png, size: 1.5 })).rejects.toThrow(/non-negative integer/);
	});

	it('requires fileName and contentType', async () => {
		await expect(limited.createUploadTicket({ ...png, fileName: '' })).rejects.toThrow(/fileName is required/);
		await expect(limited.createUploadTicket({ ...png, contentType: '' })).rejects.toThrow(
			/contentType is required/,
		);
	});
});
