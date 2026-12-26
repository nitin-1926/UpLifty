import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SupabaseStorage } from '../server';
import { isUpliftyError } from '../errors';

const base = { projectRef: 'abcdefgh', serviceRoleKey: 'service-role-key', bucket: 'media' };

/** A real-shaped upload token: base64url JWT whose payload carries `exp`. */
const makeToken = (expSeconds: number): string => {
	const part = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
	return `${part({ alg: 'HS256', typ: 'JWT' })}.${part({
		url: 'media/cat.png',
		upsert: false,
		scope: 'upload',
		iat: 1,
		exp: expSeconds,
	})}.sig`;
};

let fetchMock: ReturnType<typeof vi.fn>;
const lastRequest = (): { url: string; init: RequestInit } => {
	const [url, init] = fetchMock.mock.calls[fetchMock.mock.calls.length - 1];
	return { url: String(url), init: init as RequestInit };
};
const okJson = (body: unknown) =>
	({ ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify(body) }) as unknown as Response;

const file = { fileName: 'cat.png', contentType: 'image/png', size: 1000, key: 'cat.png' };

beforeEach(() => {
	fetchMock = vi.fn(async () => okJson({ url: '/object/upload/sign/media/cat.png?token=t', token: makeToken(2_000_000_000) }));
	vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('SupabaseStorage config', () => {
	it('requires either projectRef or url, and refuses both', () => {
		expect(() => new SupabaseStorage({ serviceRoleKey: 'k', bucket: 'b' })).toThrowError(/either projectRef or url/);
		expect(
			() => new SupabaseStorage({ ...base, url: 'http://localhost:54321/storage/v1' }),
		).toThrowError(/not both/);
	});

	it('refuses a bucket that could escape its path segment', () => {
		expect(() => new SupabaseStorage({ ...base, bucket: '../other' })).toThrowError(/single path segment/);
	});

	it('accepts a self-hosted base URL', async () => {
		await new SupabaseStorage({
			url: 'http://localhost:54321/storage/v1/',
			serviceRoleKey: 'k',
			bucket: 'media',
		}).createUploadTicket(file);

		expect(lastRequest().url).toBe('http://localhost:54321/storage/v1/object/upload/sign/media/cat.png');
	});
});

describe('SupabaseStorage.createUploadTicket', () => {
	it('signs at /object/upload/sign, the path the server actually serves', async () => {
		// Supabase published response schema still shows /object/sign/upload/...
		// Building from that example would produce a URL that 404s.
		await new SupabaseStorage(base).createUploadTicket(file);

		const { url, init } = lastRequest();
		expect(url).toBe('https://abcdefgh.supabase.co/storage/v1/object/upload/sign/media/cat.png');
		expect(init.method).toBe('POST');
		expect((init.headers as Record<string, string>).authorization).toBe('Bearer service-role-key');
	});

	it('returns a PUT ticket carrying the token as a query parameter', async () => {
		const ticket = await new SupabaseStorage(base).createUploadTicket(file);

		expect(ticket.method).toBe('PUT');
		expect(ticket.url).toContain('/object/upload/sign/media/cat.png?token=');
		expect(ticket.headers).toEqual({ 'content-type': 'image/png' });
		expect(ticket.key).toBe('cat.png');
	});

	it('reads expiresAt out of the issued token rather than guessing', async () => {
		// The lifetime is a server-side env var we cannot see, so the token is the
		// only honest source.
		const exp = Math.floor(Date.now() / 1000) + 120;
		fetchMock.mockResolvedValueOnce(okJson({ token: makeToken(exp) }));

		const ticket = await new SupabaseStorage(base).createUploadTicket(file);
		expect(ticket.expiresAt).toBe(exp * 1000);
	});

	it('falls back to a pessimistic 60s when the token is unreadable', async () => {
		fetchMock.mockResolvedValueOnce(okJson({ token: 'not-a-jwt' }));

		const ticket = await new SupabaseStorage(base).createUploadTicket(file);
		expect(ticket.expiresAt).toBeGreaterThan(Date.now() + 50_000);
		expect(ticket.expiresAt).toBeLessThanOrEqual(Date.now() + 60_000);
	});

	it('sends no content-type on the signing request', async () => {
		// The signing POST has no body, and Fastify answers 415
		// FST_ERR_CTP_INVALID_MEDIA_TYPE for a content-type it has no parser for,
		// before the route handler runs. Sending one broke every upload.
		await new SupabaseStorage(base).createUploadTicket(file);

		const headers = lastRequest().init.headers as Record<string, string>;
		expect(Object.keys(headers).map(k => k.toLowerCase())).not.toContain('content-type');
	});

	it('still puts content-type on the ticket, where the client must send it', async () => {
		const ticket = await new SupabaseStorage(base).createUploadTicket(file);
		expect(ticket.headers).toEqual({ 'content-type': 'image/png' });
	});

	it('sends x-upsert only when overwriting is allowed', async () => {
		await new SupabaseStorage(base).createUploadTicket(file);
		expect((lastRequest().init.headers as Record<string, string>)['x-upsert']).toBeUndefined();

		await new SupabaseStorage({ ...base, upsert: true }).createUploadTicket(file);
		expect((lastRequest().init.headers as Record<string, string>)['x-upsert']).toBe('true');
	});

	it('enforces the prefix on an explicit key', async () => {
		const storage = new SupabaseStorage({ ...base, prefix: 'users/u1' });
		await expect(storage.createUploadTicket({ ...file, key: 'users/u2/cat.png' })).rejects.toThrowError(
			/must start with the configured prefix/,
		);
	});

	it('generates a key inside the prefix when none is given', async () => {
		const ticket = await new SupabaseStorage({ ...base, prefix: 'uploads' }).createUploadTicket({
			fileName: 'cat.png',
			contentType: 'image/png',
			size: 10,
		});
		expect(ticket.key.startsWith('uploads/')).toBe(true);
	});

	it('percent-encodes each key segment but keeps the separators', async () => {
		await new SupabaseStorage(base).createUploadTicket({ ...file, key: 'a b/c?d.png' });
		expect(lastRequest().url).toBe(
			'https://abcdefgh.supabase.co/storage/v1/object/upload/sign/media/a%20b/c%3Fd.png',
		);
	});

	it('says an anon key cannot sign, instead of reporting a bare 401', async () => {
		fetchMock.mockResolvedValueOnce({
			ok: false,
			status: 401,
			statusText: 'Unauthorized',
			text: async () => '{"message":"Invalid JWT"}',
		} as unknown as Response);

		const error = await new SupabaseStorage(base).createUploadTicket(file).catch(e => e);
		expect(isUpliftyError(error) && error.code).toBe('config');
		// A genuine wire-level 401, as opposed to the 400-wrapped 403 Supabase
		// sends for most auth failures. Both must land as `config`.
		expect(error.message).toContain('needs the service-role key');
	});

	it('enforces maxSize locally, since nothing binds size to the token', async () => {
		await expect(
			new SupabaseStorage({ ...base, maxSize: 500 }).createUploadTicket({ ...file, size: 900 }),
		).rejects.toThrowError(/exceeds the 500 byte limit/);
		expect(fetchMock).not.toHaveBeenCalled();
	});
});

describe('SupabaseStorage.createDownloadUrl', () => {
	it('POSTs expiresIn and returns an absolute URL from the relative signedURL', async () => {
		fetchMock.mockResolvedValueOnce(okJson({ signedURL: '/object/sign/media/cat.png?token=dl' }));

		const url = await new SupabaseStorage(base).createDownloadUrl('cat.png', { expiresIn: 60 });

		expect(url).toBe('https://abcdefgh.supabase.co/storage/v1/object/sign/media/cat.png?token=dl');
		expect(JSON.parse(String(lastRequest().init.body))).toEqual({ expiresIn: 60 });
	});

	it('passes transform options through', async () => {
		fetchMock.mockResolvedValueOnce(okJson({ signedURL: '/object/sign/media/cat.png?token=dl' }));

		await new SupabaseStorage(base).createDownloadUrl('cat.png', {
			transform: { width: 400, resize: 'cover', quality: 80 },
		});

		expect(JSON.parse(String(lastRequest().init.body))).toEqual({
			expiresIn: 900,
			transform: { width: 400, resize: 'cover', quality: 80 },
		});
	});

	it('omits transform entirely when not asked for', async () => {
		fetchMock.mockResolvedValueOnce(okJson({ signedURL: '/x' }));
		await new SupabaseStorage(base).createDownloadUrl('cat.png');
		expect(JSON.parse(String(lastRequest().init.body))).not.toHaveProperty('transform');
	});
});

describe('SupabaseStorage.deleteObject', () => {
	it('DELETEs the object route', async () => {
		fetchMock.mockResolvedValueOnce({ ok: true, status: 200, text: async () => '' } as unknown as Response);
		await new SupabaseStorage(base).deleteObject('cat.png');

		const { url, init } = lastRequest();
		expect(url).toBe('https://abcdefgh.supabase.co/storage/v1/object/media/cat.png');
		expect(init.method).toBe('DELETE');
	});

	it('treats a missing object as deleted', async () => {
		fetchMock.mockResolvedValueOnce({ ok: false, status: 404, text: async () => '' } as unknown as Response);
		await expect(new SupabaseStorage(base).deleteObject('gone')).resolves.toBeUndefined();
	});

	it('refuses a traversing key before it reaches the network', async () => {
		await expect(new SupabaseStorage(base).deleteObject('../../etc/passwd')).rejects.toThrowError();
		expect(fetchMock).not.toHaveBeenCalled();
	});
});

describe('SupabaseStorage error envelopes', () => {
	// Every body below is a verbatim response from storage-api 1.106.1. Supabase
	// answers 400 on the wire and puts the real status in the body as a string,
	// so anything branching on response.status alone misreads all of these.
	const wrapped = (body: string) =>
		({ ok: false, status: 400, statusText: 'Bad Request', text: async () => body }) as unknown as Response;

	it('reads an auth failure out of a 400 and blames the credentials', async () => {
		fetchMock.mockResolvedValueOnce(
			wrapped('{"statusCode":"403","error":"Unauthorized","message":"Invalid Compact JWS","code":"AccessDenied"}'),
		);

		const error = await new SupabaseStorage(base).createUploadTicket(file).catch(e => e);
		expect(isUpliftyError(error) && error.code).toBe('config');
		expect(error.status).toBe(403);
		expect(error.message).toContain('Invalid Compact JWS');
		expect(error.message).toContain('service-role key');
	});

	it('explains that an RLS violation means the key is not service-role', async () => {
		fetchMock.mockResolvedValueOnce(
			wrapped(
				'{"statusCode":"403","error":"Unauthorized","message":"new row violates row-level security policy","code":"AccessDenied"}',
			),
		);

		const error = await new SupabaseStorage(base).createUploadTicket(file).catch(e => e);
		expect(error.code).toBe('config');
		expect(error.message).toContain('row-level security');
	});

	it('names a missing bucket instead of reporting a generic failure', async () => {
		fetchMock.mockResolvedValueOnce(
			wrapped('{"statusCode":"404","error":"not_found","message":"Bucket not found","code":"NoSuchBucket"}'),
		);

		const error = await new SupabaseStorage(base).createUploadTicket(file).catch(e => e);
		expect(error.code).toBe('config');
		expect(error.message).toContain('no bucket "media"');
	});

	it('treats a wrapped 404 on delete as success, so delete stays idempotent', async () => {
		// The wire status is 400. Checking it alone made deleteObject throw for an
		// object that was already gone, which is the state the caller asked for.
		fetchMock.mockResolvedValueOnce(
			wrapped('{"statusCode":"404","error":"not_found","message":"Object not found","code":"NoSuchKey"}'),
		);

		await expect(new SupabaseStorage(base).deleteObject('gone.png')).resolves.toBeUndefined();
	});

	it('still throws for a delete that genuinely failed', async () => {
		fetchMock.mockResolvedValueOnce(
			wrapped('{"statusCode":"500","error":"internal","message":"disk on fire","code":"InternalError"}'),
		);

		const error = await new SupabaseStorage(base).deleteObject('x.png').catch(e => e);
		expect(error.code).toBe('upload');
		expect(error.message).toContain('disk on fire');
	});
});

describe('SupabaseStorage: auth, URLs and refusals on every method', () => {
	const calls = {
		ticket: (s: SupabaseStorage) => s.createUploadTicket(file),
		download: (s: SupabaseStorage) => s.createDownloadUrl('cat.png'),
		delete: (s: SupabaseStorage) => s.deleteObject('cat.png'),
	};
	const methods = Object.entries(calls);
	const refuse = (status: number, body: string) =>
		fetchMock.mockResolvedValueOnce(new Response(body, { status }));

	it.each(methods)('%s: legacy JWT goes on authorization, sb_ keys on apikey only', async (_name, call) => {
		fetchMock.mockImplementation(async () => okJson({ token: 't', signedURL: '/x' }));
		await call(new SupabaseStorage(base));
		expect(lastRequest().init.headers).toMatchObject({ authorization: 'Bearer service-role-key' });
		expect(lastRequest().init.signal).toBeInstanceOf(AbortSignal);

		// Not a JWT, so Supabase refuses it as a bearer token.
		await call(new SupabaseStorage({ ...base, serviceRoleKey: 'sb_secret_abc' }));
		expect(lastRequest().init.headers).toMatchObject({ apikey: 'sb_secret_abc' });
		expect(lastRequest().init.headers).not.toHaveProperty('authorization');
	});

	it.each(methods)('%s: a rejected key is `config`, a server failure is `upload`', async (_name, call) => {
		refuse(400, '{"statusCode":"403","message":"Invalid Compact JWS","code":"AccessDenied"}');
		await expect(call(new SupabaseStorage(base))).rejects.toMatchObject({ code: 'config', status: 403 });
		refuse(500, 'oops');
		await expect(call(new SupabaseStorage(base))).rejects.toMatchObject({ code: 'upload', status: 500 });
	});

	it.each(methods)('%s: wraps a transport failure', async (_name, call) => {
		fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
		await expect(call(new SupabaseStorage(base))).rejects.toMatchObject({ name: 'UpliftyError', code: 'upload' });
	});

	it('returns the exact redeem and public URLs', async () => {
		const token = makeToken(2_000_000_000);
		const ticket = await new SupabaseStorage(base).createUploadTicket(file);
		const root = 'https://abcdefgh.supabase.co/storage/v1/object';
		expect(ticket.url).toBe(`${root}/upload/sign/media/cat.png?token=${encodeURIComponent(token)}`);
		expect(ticket.publicUrl).toBe(`${root}/public/media/cat.png`);
	});

	it('refuses unsafe keys, bad lifetimes and a missing token', async () => {
		const storage = new SupabaseStorage(base);
		await expect(storage.createUploadTicket({ ...file, key: '../x' })).rejects.toThrow(/relative path/);
		await expect(storage.createDownloadUrl('../x')).rejects.toThrow(/relative path/);
		await expect(storage.createDownloadUrl('x', { expiresIn: Number.NaN })).rejects.toThrow(/positive integer/);
		expect(fetchMock).not.toHaveBeenCalled();
		fetchMock.mockResolvedValueOnce(okJson({}));
		await expect(storage.createUploadTicket(file)).rejects.toThrow(/no token/);
	});

	it('lets a ticket override upsert', async () => {
		await new SupabaseStorage({ ...base, upsert: true }).createUploadTicket({ ...file, upsert: false });
		expect(lastRequest().init.headers).not.toHaveProperty('x-upsert');
	});

	it('does not report a delete from a missing bucket as done', async () => {
		refuse(400, '{"statusCode":"404","message":"Bucket not found","code":"NoSuchBucket"}');
		await expect(new SupabaseStorage(base).deleteObject('x')).rejects.toMatchObject({ code: 'upload', status: 404 });
	});

	it('refuses a bucket of "." and a url carrying a query string', () => {
		expect(() => new SupabaseStorage({ ...base, bucket: '.' })).toThrow(/single path segment/);
		expect(() => new SupabaseStorage({ serviceRoleKey: 'k', bucket: 'b', url: 'https://h/storage/v1?x=1' })).toThrow(
			/query string/,
		);
	});
});
