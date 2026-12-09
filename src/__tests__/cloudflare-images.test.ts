import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CloudflareImages } from '../server';
import { isUpliftyError } from '../errors';

const ACCOUNT = 'a'.repeat(32);
const base = { accountId: ACCOUNT, apiToken: 'cf-token' };

/** The documented success shape, so a change to our parsing shows up here. */
const directUploadOk = (id = 'img-1') => ({
	ok: true,
	status: 200,
	statusText: 'OK',
	text: async () =>
		JSON.stringify({
			result: { id, uploadURL: `https://upload.imagedelivery.net/hash/${id}` },
			success: true,
			errors: [],
		}),
});

let fetchMock: ReturnType<typeof vi.fn>;
const lastRequest = (): { url: string; init: RequestInit } => {
	const [url, init] = fetchMock.mock.calls[fetchMock.mock.calls.length - 1];
	return { url: String(url), init: init as RequestInit };
};

beforeEach(() => {
	fetchMock = vi.fn(async () => directUploadOk() as unknown as Response);
	vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const file = { fileName: 'cat.png', contentType: 'image/png', size: 1000 };

describe('CloudflareImages config', () => {
	it('rejects an accountId that is not a 32-char hex id', () => {
		// Unchecked, this is concatenated into an authenticated request path.
		expect(() => new CloudflareImages({ ...base, accountId: '../../evil' })).toThrowError(/32-character hex/);
	});

	it('names every missing credential at once', () => {
		expect(() => new CloudflareImages({ accountId: '', apiToken: '' })).toThrowError(/accountId, apiToken/);
	});
});

describe('CloudflareImages.createUploadTicket', () => {
	it('POSTs to the documented direct_upload endpoint with a bearer token', async () => {
		await new CloudflareImages(base).createUploadTicket(file);

		const { url, init } = lastRequest();
		expect(url).toBe(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/images/v2/direct_upload`);
		expect(init.method).toBe('POST');
		expect((init.headers as Record<string, string>).Authorization).toBe('Bearer cf-token');
		expect(init.body).toBeInstanceOf(FormData);
	});

	it('returns a single-use multipart ticket keyed by the image id', async () => {
		const ticket = await new CloudflareImages(base).createUploadTicket(file);

		expect(ticket).toMatchObject({
			method: 'POST',
			url: 'https://upload.imagedelivery.net/hash/img-1',
			fileField: 'file',
			key: 'img-1',
			singleUse: true,
		});
		// No content-type: the browser must own the multipart boundary.
		expect(ticket.headers).toBeUndefined();
	});

	it('sends expiry as an absolute ISO instant, not a duration', async () => {
		await new CloudflareImages(base).createUploadTicket({ ...file, expiresIn: 600 });

		const expiry = (lastRequest().init.body as FormData).get('expiry') as string;
		expect(expiry).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
		const delta = new Date(expiry).getTime() - Date.now();
		expect(delta).toBeGreaterThan(590_000);
		expect(delta).toBeLessThan(601_000);
	});

	it('refuses an expiry outside Cloudflare 2-minute to 6-hour window', async () => {
		const cf = new CloudflareImages(base);
		// Clamping silently would make `expiresAt` lie, and the client trusts it.
		await expect(cf.createUploadTicket({ ...file, expiresIn: 60 })).rejects.toThrowError(/between 120 and 21600/);
		await expect(cf.createUploadTicket({ ...file, expiresIn: 86_400 })).rejects.toThrowError(/between 120 and 21600/);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('defaults maxSize to Cloudflare 10 MB ceiling', async () => {
		await expect(
			new CloudflareImages(base).createUploadTicket({ ...file, size: 11 * 1024 * 1024 }),
		).rejects.toThrowError(/exceeds the 10485760 byte limit/);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('rejects metadata over the 1024-byte JSON budget', async () => {
		await expect(
			new CloudflareImages(base).createUploadTicket({ ...file, metadata: { blob: 'x'.repeat(1100) } }),
		).rejects.toThrowError(/over Cloudflare's 1024 byte limit/);
	});

	it('omits publicUrl when no accountHash is configured', async () => {
		const withoutHash = await new CloudflareImages(base).createUploadTicket(file);
		expect(withoutHash.publicUrl).toBeUndefined();

		const withHash = await new CloudflareImages({ ...base, accountHash: 'HASH' }).createUploadTicket(file);
		expect(withHash.publicUrl).toBe('https://imagedelivery.net/HASH/img-1/public');
	});

	it('uses the configured variant in the delivery URL', async () => {
		const ticket = await new CloudflareImages({ ...base, accountHash: 'HASH', variant: 'thumb' }).createUploadTicket(
			file,
		);
		expect(ticket.publicUrl).toBe('https://imagedelivery.net/HASH/img-1/thumb');
	});

	it('blames the token, not the network, on a 403', async () => {
		fetchMock.mockResolvedValueOnce({
			ok: false,
			status: 403,
			statusText: 'Forbidden',
			text: async () => JSON.stringify({ success: false, errors: [{ code: 10000, message: 'Authentication error' }] }),
		} as unknown as Response);

		const error = await new CloudflareImages(base).createUploadTicket(file).catch(e => e);
		expect(isUpliftyError(error) && error.code).toBe('config');
		expect(error.message).toContain('Cloudflare Images Write permission');
		expect(error.message).toContain('10000: Authentication error');
	});

	it('surfaces Cloudflare own error text rather than a bare status', async () => {
		fetchMock.mockResolvedValueOnce({
			ok: true,
			status: 200,
			statusText: 'OK',
			text: async () => JSON.stringify({ success: false, errors: [{ code: 5455, message: 'Images not enabled' }] }),
		} as unknown as Response);

		await expect(new CloudflareImages(base).createUploadTicket(file)).rejects.toThrowError(
			/5455: Images not enabled/,
		);
	});

	it('wraps a transport failure as an upload error', async () => {
		fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
		const error = await new CloudflareImages(base).createUploadTicket(file).catch(e => e);
		expect(isUpliftyError(error) && error.code).toBe('upload');
		expect(error.message).toContain('Could not reach the Cloudflare Images API');
	});
});

describe('CloudflareImages.deleteObject', () => {
	it('DELETEs the v1 image endpoint with the id encoded', async () => {
		fetchMock.mockResolvedValueOnce({ ok: true, status: 200, text: async () => '' } as unknown as Response);
		await new CloudflareImages(base).deleteObject('with/slash');

		const { url, init } = lastRequest();
		expect(url).toBe(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/images/v1/with%2Fslash`);
		expect(init.method).toBe('DELETE');
	});

	it('treats an already-deleted image as success', async () => {
		fetchMock.mockResolvedValueOnce({ ok: false, status: 404, text: async () => '' } as unknown as Response);
		await expect(new CloudflareImages(base).deleteObject('gone')).resolves.toBeUndefined();
	});
});
