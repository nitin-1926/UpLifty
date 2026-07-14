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

describe('endpoint and addressing resolution', () => {
	it('uses virtual-hosted style for AWS', async () => {
		const ticket = await s3.createUploadTicket({ ...png, key: 'k.png' });
		expect(new URL(ticket.url).host).toBe('my-bucket.s3.us-east-1.amazonaws.com');
		expect(new URL(ticket.url).pathname).toBe('/k.png');
	});

	it('uses path style for R2', async () => {
		const ticket = await R2({ ...credentials, accountId: 'acct123', bucket: 'media' }).createUploadTicket({
			...png,
			key: 'k.png',
		});
		const url = new URL(ticket.url);
		expect(url.host).toBe('acct123.r2.cloudflarestorage.com');
		expect(url.pathname).toBe('/media/k.png');
	});

	it('uses path style for MinIO', async () => {
		const ticket = await MinIO({
			...credentials,
			endpoint: 'https://minio.example.com',
			bucket: 'media',
		}).createUploadTicket({ ...png, key: 'k.png' });
		expect(new URL(ticket.url).pathname).toBe('/media/k.png');
	});

	it('preserves the base path of the Supabase endpoint', async () => {
		const ticket = await Supabase({
			...credentials,
			projectRef: 'abcdefgh',
			region: 'us-east-1',
			bucket: 'avatars',
		}).createUploadTicket({ ...png, key: 'k.png' });
		const url = new URL(ticket.url);
		expect(url.host).toBe('abcdefgh.supabase.co');
		expect(url.pathname).toBe('/storage/v1/s3/avatars/k.png');
	});

	it('uses virtual-hosted style for Spaces', async () => {
		const ticket = await Spaces({ ...credentials, region: 'nyc3', bucket: 'media' }).createUploadTicket({
			...png,
			key: 'k.png',
		});
		expect(new URL(ticket.url).host).toBe('media.nyc3.digitaloceanspaces.com');
	});
});

describe('publicUrl', () => {
	it('falls back to the canonical object URL', async () => {
		const ticket = await s3.createUploadTicket({ ...png, key: 'k.png' });
		expect(ticket.publicUrl).toBe('https://my-bucket.s3.us-east-1.amazonaws.com/k.png');
	});

	it('uses a configured CDN base and tolerates a trailing slash', async () => {
		const cdn = new S3({ ...credentials, region: 'us-east-1', bucket: 'buk', publicUrl: 'https://cdn.example.com/' });
		const ticket = await cdn.createUploadTicket({ ...png, key: 'k.png' });
		expect(ticket.publicUrl).toBe('https://cdn.example.com/k.png');
	});

	it('defaults Supabase to its public object URL', async () => {
		const ticket = await Supabase({
			...credentials,
			projectRef: 'abcdefgh',
			region: 'us-east-1',
			bucket: 'avatars',
		}).createUploadTicket({ ...png, key: 'k.png' });
		expect(ticket.publicUrl).toBe('https://abcdefgh.supabase.co/storage/v1/object/public/avatars/k.png');
	});
});

describe('createDownloadUrl', () => {
	it('signs a GET for a private object', async () => {
		const url = new URL(await s3.createDownloadUrl('private/report.pdf', 300));
		expect(url.pathname).toBe('/private/report.pdf');
		expect(url.searchParams.get('X-Amz-Expires')).toBe('300');
		expect(url.searchParams.get('X-Amz-SignedHeaders')).toBe('host');
	});

	it('applies the same key safety checks', async () => {
		await expect(s3.createDownloadUrl('../secret')).rejects.toThrow(/relative path/);
	});
});
