import { afterEach, describe, expect, it, vi } from 'vitest';
import { Backblaze, MinIO, R2, S3, type S3ObjectHeaders, Spaces, Supabase, Tigris, Wasabi } from '../server';
import { presign } from '../server/sigv4';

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

describe('S3 object headers', () => {
	afterEach(() => vi.useRealTimers());

	it('returns the same headers it signs, alongside metadata but not host or content-length', async () => {
		const ticket = await s3.createUploadTicket({
			...png,
			metadata: { userId: '42' },
			headers: {
				cacheControl: ' private, max-age=60 ',
				contentDisposition: 'attachment; filename="cat.png"',
				contentEncoding: 'gzip',
				storageClass: 'STANDARD_IA',
				serverSideEncryption: 'aws:kms',
				kmsKeyId: 'alias/uploads',
			},
		});
		const expected = {
			'content-type': 'image/png',
			'x-amz-meta-userid': '42',
			'cache-control': 'private, max-age=60',
			'content-disposition': 'attachment; filename="cat.png"',
			'content-encoding': 'gzip',
			'x-amz-storage-class': 'STANDARD_IA',
			'x-amz-server-side-encryption': 'aws:kms',
			'x-amz-server-side-encryption-aws-kms-key-id': 'alias/uploads',
		};
		expect(ticket.headers).toEqual(expected);
		expect(new URL(ticket.url).searchParams.get('X-Amz-SignedHeaders')).toBe(
			[...Object.keys(expected), 'content-length', 'host'].sort().join(';'),
		);
	});

	it.each([
		['cacheControl', 'private', 'no-store'],
		['contentDisposition', 'inline', 'attachment'],
		['contentEncoding', 'gzip', 'br'],
		['storageClass', 'STANDARD', 'GLACIER_IR'],
		['serverSideEncryption', 'AES256', 'aws:kms'],
		['kmsKeyId', 'alias/one', 'alias/two'],
	])('binds the presence and value of %s', async (name, a, b) => {
		vi.useFakeTimers({ now: new Date('2024-01-02T03:04:05Z') });
		const signature = async (value?: string) => {
			const headers: S3ObjectHeaders = name === 'kmsKeyId' ? { serverSideEncryption: 'aws:kms' } : {};
			const ticket = await s3.createUploadTicket({
				...png,
				key: 'fixed.png',
				headers: value === undefined ? headers : { ...headers, [name]: value },
			});
			return new URL(ticket.url).searchParams.get('X-Amz-Signature');
		};
		const signed = await signature(a);
		expect(signed).not.toBe(await signature(b));
		expect(signed).not.toBe(await signature());
	});

	it('overrides defaults per field for just one PUT', async () => {
		const storage = R2({
			...credentials,
			accountId: 'acct',
			bucket: 'media',
			defaultHeaders: { cacheControl: 'private', contentDisposition: 'attachment' },
		});
		const ticket = await storage.createUploadTicket({ ...png, headers: { cacheControl: 'no-cache' } });
		expect(ticket.headers).toMatchObject({ 'cache-control': 'no-cache', 'content-disposition': 'attachment' });
		expect((await storage.createUploadTicket(png)).headers?.['cache-control']).toBe('private');
		expect(new URL(await storage.createDownloadUrl('cat.png')).searchParams.get('X-Amz-SignedHeaders')).toBe(
			'host',
		);
	});

	it('checks the KMS key against the effective encryption setting', async () => {
		const storage = new S3({
			...credentials,
			region: 'us-east-1',
			bucket: 'media',
			defaultHeaders: { serverSideEncryption: 'aws:kms', kmsKeyId: 'alias/default' },
		});
		const ticket = await storage.createUploadTicket({ ...png, headers: { kmsKeyId: 'alias/override' } });
		expect(ticket.headers?.['x-amz-server-side-encryption-aws-kms-key-id']).toBe('alias/override');
		await expect(
			storage.createUploadTicket({ ...png, headers: { serverSideEncryption: 'AES256' } }),
		).rejects.toMatchObject({
			code: 'validation',
		});
	});

	it.each<Record<string, unknown>>([
		{ acl: 'public-read' },
		{ 'x-amz-acl': 'public-read' },
		{ 'content-type': 'text/plain' },
		{ 'bad name': 'value' },
		{ ['__proto__']: 'value' },
		{ constructor: 'value' },
		{ cacheControl: 'private\r\n' },
		{ contentDisposition: 'café' },
		{ contentEncoding: '  ' },
		{ cacheControl: 123 },
		{ storageClass: 'unknown' },
		{ serverSideEncryption: 'other' },
		{ kmsKeyId: 'alias/uploads' },
		{ serverSideEncryption: 'AES256', kmsKeyId: 'alias/uploads' },
	])('rejects invalid headers %j from JavaScript callers', async headers => {
		await expect(s3.createUploadTicket({ ...png, headers: headers as S3ObjectHeaders })).rejects.toMatchObject({
			code: 'validation',
		});
	});

	it('rejects raw headers in defaults even if a ticket supplies valid overrides', async () => {
		const storage = new S3({
			...credentials,
			region: 'us-east-1',
			bucket: 'media',
			// @ts-expect-error Only named object options are accepted.
			defaultHeaders: { 'x-amz-acl': 'public-read' },
		});
		await expect(
			storage.createUploadTicket({ ...png, headers: { cacheControl: 'private' } }),
		).rejects.toMatchObject({
			code: 'validation',
		});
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

describe('what is actually signed', () => {
	afterEach(() => vi.useRealTimers());

	// X-Amz-SignedHeaders only lists names. Signing the wrong length or method
	// still produced a plausible URL and passed every shape assertion above.
	it('signs the declared size and type, and the session token', async () => {
		vi.useFakeTimers({ now: new Date('2024-01-02T03:04:05Z') });
		const sts = { ...credentials, sessionToken: 'sts-token' };
		const ticket = await new S3({ ...sts, region: 'us-east-1', bucket: 'my-bucket' }).createUploadTicket({
			...png,
			key: 'k.png',
		});
		expect(ticket.url).toBe(
			await presign({
				...sts,
				method: 'PUT',
				host: 'my-bucket.s3.us-east-1.amazonaws.com',
				path: '/k.png',
				region: 'us-east-1',
				expiresIn: 900,
				headers: { 'content-type': 'image/png', 'content-length': '1024' },
			}),
		);
	});

	it('signs a download as a GET, with the session token', async () => {
		vi.useFakeTimers({ now: new Date('2024-01-02T03:04:05Z') });
		const sts = { ...credentials, sessionToken: 'sts-token' };
		expect(
			await new S3({ ...sts, region: 'us-east-1', bucket: 'my-bucket' }).createDownloadUrl('k.png', 60),
		).toBe(
			await presign({
				...sts,
				method: 'GET',
				host: 'my-bucket.s3.us-east-1.amazonaws.com',
				path: '/k.png',
				region: 'us-east-1',
				expiresIn: 60,
			}),
		);
	});
});

describe('presets', () => {
	const ticketFor = (storage: S3) => storage.createUploadTicket({ ...png, key: 'k.png' });

	it.each([
		['R2', () => R2({ ...credentials, accountId: 'acct', bucket: 'media' }), 'acct.r2.cloudflarestorage.com', '/media/k.png', 'auto', undefined],
		['Spaces', () => Spaces({ ...credentials, region: 'nyc3', bucket: 'media' }), 'media.nyc3.digitaloceanspaces.com', '/k.png', 'nyc3', 'https://media.nyc3.digitaloceanspaces.com/k.png'],
		['Backblaze', () => Backblaze({ ...credentials, region: 'us-west-004', bucket: 'media' }), 'media.s3.us-west-004.backblazeb2.com', '/k.png', 'us-west-004', 'https://media.s3.us-west-004.backblazeb2.com/k.png'],
		['Wasabi', () => Wasabi({ ...credentials, region: 'eu-central-1', bucket: 'media' }), 'media.s3.eu-central-1.wasabisys.com', '/k.png', 'eu-central-1', 'https://media.s3.eu-central-1.wasabisys.com/k.png'],
		['Tigris', () => Tigris({ ...credentials, bucket: 'media' }), 'media.fly.storage.tigris.dev', '/k.png', 'auto', 'https://media.fly.storage.tigris.dev/k.png'],
	])('%s: host, path, region and publicUrl', async (_name, make, host, path, region, publicUrl) => {
		const ticket = await ticketFor(make());
		const url = new URL(ticket.url);
		expect(url.host).toBe(host);
		expect(url.pathname).toBe(path);
		expect(url.searchParams.get('X-Amz-Credential')?.split('/')[2]).toBe(region);
		// R2 is undefined on purpose: its API host never serves the public.
		expect(ticket.publicUrl).toBe(publicUrl);
	});

	it('uses a configured publicUrl for R2', async () => {
		const r2 = R2({ ...credentials, accountId: 'acct', bucket: 'media', publicUrl: 'https://cdn.example.com' });
		expect((await ticketFor(r2)).publicUrl).toBe('https://cdn.example.com/k.png');
	});

	it('accepts bucket names Supabase allows and AWS does not', async () => {
		const storage = Supabase({ ...credentials, projectRef: 'abc', region: 'us-east-1', bucket: 'User avatars_1' });
		const ticket = await ticketFor(storage);
		expect(new URL(ticket.url).pathname).toBe('/storage/v1/s3/User%20avatars_1/k.png');
		expect(ticket.publicUrl).toBe('https://abc.supabase.co/storage/v1/object/public/User%20avatars_1/k.png');
	});

	it('still refuses a path-style bucket that is not one path segment', () => {
		for (const bucket of ['a/b', '.', '..']) {
			expect(() => MinIO({ ...credentials, endpoint: 'https://minio.example.com', bucket })).toThrow(
				/single path segment/,
			);
		}
	});
});

describe('AWS addressing edge cases', () => {
	const hostAndPath = async (options: { region: string; bucket: string; forcePathStyle?: boolean }) => {
		const url = new URL((await new S3({ ...credentials, ...options }).createUploadTicket({ ...png, key: 'k.png' })).url);
		return `${url.host}${url.pathname}`;
	};

	it('addresses a dotted bucket by path, since the wildcard certificate cannot cover it', async () => {
		expect(await hostAndPath({ region: 'us-east-1', bucket: 'assets.example.com' })).toBe(
			's3.us-east-1.amazonaws.com/assets.example.com/k.png',
		);
	});

	it('honours forcePathStyle without an endpoint', async () => {
		expect(await hostAndPath({ region: 'us-east-1', bucket: 'media', forcePathStyle: true })).toBe(
			's3.us-east-1.amazonaws.com/media/k.png',
		);
	});

	it('uses the China domain for China regions', async () => {
		expect(await hostAndPath({ region: 'cn-north-1', bucket: 'media' })).toBe(
			'media.s3.cn-north-1.amazonaws.com.cn/k.png',
		);
	});
});

describe('deleteObject', () => {
	afterEach(() => vi.unstubAllGlobals());
	const stub = (respond: () => Response | Promise<Response>) => {
		const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => respond());
		vi.stubGlobal('fetch', fetchMock);
		return fetchMock;
	};

	it('sends a DELETE with a deadline, and does not follow redirects', async () => {
		const fetchMock = stub(() => new Response(null, { status: 204 }));
		await s3.deleteObject('k.png');
		const [url, init] = fetchMock.mock.calls[0];
		expect(new URL(url).pathname).toBe('/k.png');
		expect(init).toMatchObject({ method: 'DELETE', redirect: 'manual' });
		expect(init.signal).toBeInstanceOf(AbortSignal);
	});

	it.each([
		[403, '<Code>AccessDenied</Code>'],
		[500, 'oops'],
		[307, ''],
		// The objects are still in whichever bucket was actually meant.
		[404, '<Code>NoSuchBucket</Code>'],
	])('throws on %i %s', async (status, body) => {
		stub(() => new Response(body, { status }));
		await expect(s3.deleteObject('k.png')).rejects.toMatchObject({ code: 'upload', status });
	});

	it('treats an absent object as deleted, even one named after the bucket error', async () => {
		stub(() => new Response('<Code>NoSuchKey</Code><Key>NoSuchBucket.txt</Key>', { status: 404 }));
		await expect(s3.deleteObject('NoSuchBucket.txt')).resolves.toBeUndefined();
	});

	it('does not call a 404 it could not read a success', async () => {
		const broken = new ReadableStream({ start: c => c.error(new Error('stalled')) });
		stub(() => new Response(broken, { status: 404 }));
		await expect(s3.deleteObject('k.png')).rejects.toMatchObject({ code: 'upload', status: 404 });
	});

	it('wraps a transport failure', async () => {
		stub(() => Promise.reject(new TypeError('fetch failed')));
		await expect(s3.deleteObject('k.png')).rejects.toMatchObject({ name: 'UpliftyError', code: 'upload' });
	});

	it('refuses an unsafe key before touching the network', async () => {
		const fetchMock = stub(() => new Response(null, { status: 204 }));
		await expect(s3.deleteObject('../x')).rejects.toThrow(/relative path/);
		expect(fetchMock).not.toHaveBeenCalled();
	});
});
