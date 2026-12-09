/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Uplifty } from '../client';
import type { UploadTicket } from '../types';

interface Scenario {
	/** Omitted when `fail` is set - the request never produces a status. */
	status?: number;
	responseText?: string;
	etag?: string;
	/** Simulate a transport failure instead of an HTTP response. */
	fail?: 'error' | 'timeout';
	/** Milliseconds to hold the request open, for concurrency assertions. */
	delay?: number;
}

/**
 * Minimal XMLHttpRequest stand-in. jsdom ships one, but it insists on real
 * sockets - and the point here is to assert progress, abort and retry behaviour,
 * not network plumbing.
 */
class FakeXHR {
	static scenarios: Scenario[] = [];
	static sent: { method: string; url: string; headers: Record<string, string>; body: unknown }[] = [];
	static inFlight = 0;
	static peakInFlight = 0;

	upload = { onprogress: null as null | ((e: { loaded: number; total: number; lengthComputable: boolean }) => void) };
	onload: null | (() => void) = null;
	onerror: null | (() => void) = null;
	onabort: null | (() => void) = null;
	ontimeout: null | (() => void) = null;

	status = 0;
	statusText = '';
	responseText = '';
	timeout = 0;

	private method = '';
	private url = '';
	private headers: Record<string, string> = {};
	private etag?: string;
	private settled = false;
	private timer?: ReturnType<typeof setTimeout>;

	static reset(): void {
		FakeXHR.scenarios = [];
		FakeXHR.sent = [];
		FakeXHR.inFlight = 0;
		FakeXHR.peakInFlight = 0;
	}

	open(method: string, url: string): void {
		this.method = method;
		this.url = url;
	}

	setRequestHeader(name: string, value: string): void {
		this.headers[name] = value;
	}

	getResponseHeader(name: string): string | null {
		return name.toLowerCase() === 'etag' && this.etag ? `"${this.etag}"` : null;
	}

	send(body: unknown): void {
		FakeXHR.sent.push({ method: this.method, url: this.url, headers: this.headers, body });
		const scenario = FakeXHR.scenarios.shift() ?? { status: 200 };

		FakeXHR.inFlight++;
		FakeXHR.peakInFlight = Math.max(FakeXHR.peakInFlight, FakeXHR.inFlight);

		const size = body instanceof Blob ? body.size : 100;
		this.upload.onprogress?.({ loaded: Math.floor(size / 2), total: size, lengthComputable: true });

		this.timer = setTimeout(() => {
			if (this.settled) return;
			this.settled = true;
			FakeXHR.inFlight--;
			if (scenario.fail === 'error') return this.onerror?.();
			if (scenario.fail === 'timeout') return this.ontimeout?.();
			this.status = scenario.status ?? 200;
			this.statusText = this.status === 200 ? 'OK' : 'Error';
			this.responseText = scenario.responseText ?? '';
			this.etag = scenario.etag;
			this.onload?.();
		}, scenario.delay ?? 0);
	}

	abort(): void {
		if (this.settled) return;
		this.settled = true;
		FakeXHR.inFlight--;
		clearTimeout(this.timer);
		this.onabort?.();
	}
}

const ticketFor = (key: string, overrides: Partial<UploadTicket> = {}): UploadTicket => ({
	method: 'PUT',
	url: `https://bucket.s3.us-east-1.amazonaws.com/${key}?X-Amz-Signature=deadbeef`,
	headers: { 'content-type': 'image/png' },
	key,
	publicUrl: `https://cdn.example.com/${key}`,
	expiresAt: Date.now() + 900_000,
	...overrides,
});

const makeFile = (name = 'cat.png', size = 1000): File => new File([new Uint8Array(size)], name, { type: 'image/png' });

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
	FakeXHR.reset();
	vi.stubGlobal('XMLHttpRequest', FakeXHR);
	fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
		const request = JSON.parse(String(init.body)) as { fileName: string };
		return {
			ok: true,
			status: 200,
			statusText: 'OK',
			json: async () => ticketFor(`uploads/${request.fileName}`),
			text: async () => '',
		} as unknown as Response;
	});
	vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => vi.unstubAllGlobals());

describe('upload', () => {
	it('requests a ticket describing the file, then PUTs to the signed URL', async () => {
		const client = new Uplifty({ getTicket: '/api/ticket' });
		const result = await client.upload(makeFile('cat.png', 1000));

		expect(JSON.parse(String(fetchMock.mock.calls[0][1].body))).toEqual({
			fileName: 'cat.png',
			contentType: 'image/png',
			size: 1000,
			metadata: undefined,
		});
		expect(FakeXHR.sent[0].method).toBe('PUT');
		expect(FakeXHR.sent[0].url).toContain('X-Amz-Signature=deadbeef');
		expect(result).toMatchObject({
			key: 'uploads/cat.png',
			url: 'https://cdn.example.com/uploads/cat.png',
			fileName: 'cat.png',
			size: 1000,
			contentType: 'image/png',
		});
	});

	it('sends exactly the headers the ticket specified', async () => {
		const client = new Uplifty({ getTicket: '/api/ticket' });
		await client.upload(makeFile());
		expect(FakeXHR.sent[0].headers).toEqual({ 'content-type': 'image/png' });
	});

	it('accepts a resolver function instead of an endpoint', async () => {
		const getTicket = vi.fn(async () => ticketFor('custom/key.png'));
		const client = new Uplifty({ getTicket });
		const result = await client.upload(makeFile());

		expect(getTicket).toHaveBeenCalledOnce();
		expect(fetchMock).not.toHaveBeenCalled();
		expect(result.key).toBe('custom/key.png');
	});

	it('applies auth headers from a function on every ticket request', async () => {
		const headers = vi.fn(() => ({ Authorization: 'Bearer fresh' }));
		const client = new Uplifty({ getTicket: '/api/ticket', headers });
		await client.upload(makeFile());
		await client.upload(makeFile());

		expect(headers).toHaveBeenCalledTimes(2);
		expect(fetchMock.mock.calls[0][1].headers).toMatchObject({ Authorization: 'Bearer fresh' });
	});

	it('reports progress and always finishes at 100', async () => {
		const onProgress = vi.fn();
		await new Uplifty({ getTicket: '/api/ticket' }).upload(makeFile('a.png', 1000), { onProgress });

		expect(onProgress.mock.calls[0][0]).toEqual({ loaded: 500, total: 1000, percent: 50 });
		expect(onProgress.mock.lastCall?.[0]).toEqual({ loaded: 1000, total: 1000, percent: 100 });
	});

	it('exposes the ETag when the provider returns one', async () => {
		FakeXHR.scenarios = [{ status: 200, etag: 'abc123' }];
		const result = await new Uplifty({ getTicket: '/api/ticket' }).upload(makeFile());
		expect(result.etag).toBe('abc123');
	});

	it('guesses a content type when the browser reports none', async () => {
		const client = new Uplifty({ getTicket: '/api/ticket' });
		await client.upload(new File([new Uint8Array(10)], 'archive.zip', { type: '' }));
		expect(JSON.parse(String(fetchMock.mock.calls[0][1].body)).contentType).toBe('application/zip');
	});
});

describe('failure handling', () => {
	it('retries a 500 and then succeeds', async () => {
		FakeXHR.scenarios = [{ status: 500 }, { status: 200 }];
		const client = new Uplifty({ getTicket: '/api/ticket', retryDelay: 1 });

		await expect(client.upload(makeFile())).resolves.toBeDefined();
		expect(FakeXHR.sent).toHaveLength(2);
	});

	it('retries a network error', async () => {
		FakeXHR.scenarios = [{ fail: 'error' }, { status: 200 }];
		const client = new Uplifty({ getTicket: '/api/ticket', retryDelay: 1 });

		await expect(client.upload(makeFile())).resolves.toBeDefined();
		expect(FakeXHR.sent).toHaveLength(2);
	});

	it('does not retry a 403, because the signature will not improve', async () => {
		FakeXHR.scenarios = [{ status: 403 }, { status: 200 }];
		const client = new Uplifty({ getTicket: '/api/ticket', retryDelay: 1 });

		await expect(client.upload(makeFile())).rejects.toMatchObject({ code: 'upload', status: 403 });
		expect(FakeXHR.sent).toHaveLength(1);
	});

	it('gives up after the configured number of retries', async () => {
		FakeXHR.scenarios = [{ status: 500 }, { status: 500 }, { status: 500 }];
		const client = new Uplifty({ getTicket: '/api/ticket', retries: 2, retryDelay: 1 });

		await expect(client.upload(makeFile())).rejects.toMatchObject({ status: 500 });
		expect(FakeXHR.sent).toHaveLength(3);
	});

	it('reports a failing ticket endpoint as a ticket error, not an upload error', async () => {
		fetchMock.mockResolvedValueOnce({
			ok: false,
			status: 401,
			statusText: 'Unauthorized',
			text: async () => 'nope',
		} as unknown as Response);

		await expect(new Uplifty({ getTicket: '/api/ticket' }).upload(makeFile())).rejects.toMatchObject({
			code: 'ticket',
			status: 401,
		});
		expect(FakeXHR.sent).toHaveLength(0);
	});

	it('rejects a malformed ticket instead of uploading nowhere', async () => {
		fetchMock.mockResolvedValueOnce({
			ok: true,
			status: 200,
			json: async () => ({ key: 'x' }),
		} as unknown as Response);

		await expect(new Uplifty({ getTicket: '/api/ticket' }).upload(makeFile())).rejects.toMatchObject({
			code: 'ticket',
		});
	});

	it('reports an already-expired ticket clearly instead of letting storage return an opaque 403', async () => {
		const expired = ticketFor('k', { expiresAt: Date.now() - 1 });
		const client = new Uplifty({ getTicket: () => expired, retries: 0 });

		await expect(client.upload(makeFile())).rejects.toMatchObject({ code: 'expired' });
		expect(FakeXHR.sent).toHaveLength(0);
	});

	it('refetches the ticket when a retry follows an expiry', async () => {
		let issued = 0;
		const getTicket = vi.fn(() => {
			issued++;
			// The first ticket is already dead; the retry must not reuse it.
			return ticketFor('k', { expiresAt: issued === 1 ? Date.now() - 1 : Date.now() + 900_000 });
		});

		await expect(new Uplifty({ getTicket, retryDelay: 1 }).upload(makeFile())).resolves.toBeDefined();
		expect(getTicket).toHaveBeenCalledTimes(2);
		expect(FakeXHR.sent).toHaveLength(1);
	});
});

describe('abort', () => {
	it('rejects with an aborted error when the signal fires mid-flight', async () => {
		FakeXHR.scenarios = [{ status: 200, delay: 50 }];
		const controller = new AbortController();
		const promise = new Uplifty({ getTicket: '/api/ticket' }).upload(makeFile(), {
			signal: controller.signal,
		});

		await Promise.resolve();
		controller.abort();

		await expect(promise).rejects.toMatchObject({ code: 'aborted' });
	});

	it('does not start at all when the signal is already aborted', async () => {
		const controller = new AbortController();
		controller.abort();

		await expect(
			new Uplifty({ getTicket: () => ticketFor('k') }).upload(makeFile(), { signal: controller.signal }),
		).rejects.toMatchObject({ code: 'aborted' });
		expect(FakeXHR.sent).toHaveLength(0);
	});
});

describe('client-side prechecks', () => {
	it('rejects an oversized file before asking for a ticket', async () => {
		const client = new Uplifty({ getTicket: '/api/ticket', maxSize: 500 });

		await expect(client.upload(makeFile('big.png', 1000))).rejects.toMatchObject({ code: 'validation' });
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('rejects a disallowed content type before asking for a ticket', async () => {
		const client = new Uplifty({ getTicket: '/api/ticket', allowedContentTypes: ['video/*'] });

		await expect(client.upload(makeFile())).rejects.toMatchObject({ code: 'validation' });
		expect(fetchMock).not.toHaveBeenCalled();
	});
});

describe('uploadAll', () => {
	const files = () => [makeFile('a.png', 100), makeFile('b.png', 200), makeFile('c.png', 300)];

	it('returns results in input order', async () => {
		const results = await new Uplifty({ getTicket: '/api/ticket' }).uploadAll(files());
		expect(results.map(r => r.fileName)).toEqual(['a.png', 'b.png', 'c.png']);
	});

	it('returns an empty array for no files without touching the network', async () => {
		expect(await new Uplifty({ getTicket: '/api/ticket' }).uploadAll([])).toEqual([]);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('never exceeds the configured concurrency', async () => {
		FakeXHR.scenarios = Array.from({ length: 6 }, () => ({ status: 200, delay: 20 }));
		const many = Array.from({ length: 6 }, (_, i) => makeFile(`f${i}.png`, 100));

		await new Uplifty({ getTicket: '/api/ticket', concurrency: 2 }).uploadAll(many);
		expect(FakeXHR.peakInFlight).toBeLessThanOrEqual(2);
	});

	it('weights aggregate progress by bytes, not by file count', async () => {
		const onProgress = vi.fn();
		await new Uplifty({ getTicket: '/api/ticket', concurrency: 1 }).uploadAll(files(), { onProgress });

		// 600 bytes total; after a.png (100) completes the bar must read 17%, not 33%.
		expect(onProgress.mock.calls.map(c => c[0].percent)).toContain(17);
		expect(onProgress.mock.lastCall?.[0].percent).toBe(100);
	});

	it('reports each file as it lands', async () => {
		const onFileComplete = vi.fn();
		await new Uplifty({ getTicket: '/api/ticket', concurrency: 1 }).uploadAll(files(), { onFileComplete });

		expect(onFileComplete).toHaveBeenCalledTimes(3);
		expect(onFileComplete.mock.calls[0][0]).toBe(0);
		expect(onFileComplete.mock.calls[2][1].fileName).toBe('c.png');
	});

	it('stops starting new uploads once one fails', async () => {
		FakeXHR.scenarios = [{ status: 403 }, { status: 200 }, { status: 200 }];
		const client = new Uplifty({ getTicket: '/api/ticket', concurrency: 1, retries: 0 });

		await expect(client.uploadAll(files())).rejects.toMatchObject({ code: 'upload' });
		// The first file failed, so the second and third must never have been sent.
		expect(FakeXHR.sent).toHaveLength(1);
	});
});

describe('multipart POST tickets', () => {
	const postTicket = (overrides: Partial<UploadTicket> = {}): UploadTicket =>
		ticketFor('img-id', {
			method: 'POST',
			url: 'https://upload.imagedelivery.net/hash/img-id',
			headers: undefined,
			fields: { requireSignedURLs: 'true', metadata: '{"userId":"u1"}' },
			...overrides,
		});

	const resolver = (ticket: UploadTicket) => ({ getTicket: async () => ticket });

	it('sends a FormData body with the fields before the file', async () => {
		const client = new Uplifty(resolver(postTicket()));
		await client.upload(makeFile('cat.png', 10));

		expect(FakeXHR.sent[0].method).toBe('POST');
		const body = FakeXHR.sent[0].body as FormData;
		expect(body).toBeInstanceOf(FormData);
		// Order is load-bearing: the file must be the last part.
		expect([...body.keys()]).toEqual(['requireSignedURLs', 'metadata', 'file']);
		expect(body.get('metadata')).toBe('{"userId":"u1"}');
	});

	it('names the file part `file` by default and honours fileField', async () => {
		const client = new Uplifty(resolver(postTicket({ fileField: 'blob' })));
		await client.upload(makeFile('cat.png', 10));

		const body = FakeXHR.sent[0].body as FormData;
		expect(body.get('blob')).toBeInstanceOf(File);
		expect((body.get('blob') as File).name).toBe('cat.png');
	});

	it('never sets content-type on a multipart POST, so the boundary survives', async () => {
		// A hand-rolled ticket server could easily include it. If we forwarded it,
		// the browser would omit the boundary and the provider would 400.
		const client = new Uplifty(resolver(postTicket({ headers: { 'content-type': 'image/png' } })));
		await client.upload(makeFile('cat.png', 10));

		expect(Object.keys(FakeXHR.sent[0].headers)).not.toContain('content-type');
	});

	it('still sends a raw body for PUT tickets', async () => {
		const client = new Uplifty(resolver(ticketFor('uploads/cat.png')));
		await client.upload(makeFile('cat.png', 10));

		expect(FakeXHR.sent[0].body).toBeInstanceOf(File);
		expect(FakeXHR.sent[0].headers['content-type']).toBe('image/png');
	});
});

describe('single-use tickets', () => {
	it('mints a fresh ticket after a network blip instead of replaying a spent URL', async () => {
		const getTicket = vi.fn(async () => ({
			...ticketFor('img-id', { method: 'POST', singleUse: true, headers: undefined }),
			url: `https://upload.imagedelivery.net/hash/${getTicket.mock.calls.length}`,
		}));
		// First attempt dies in transport, so we cannot know whether the provider
		// consumed the URL. A one-shot URL must be assumed spent either way.
		FakeXHR.scenarios = [{ fail: 'error' }, { status: 200 }];

		const client = new Uplifty({ getTicket, retryDelay: 0 });
		await client.upload(makeFile('cat.png', 10));

		expect(getTicket).toHaveBeenCalledTimes(2);
		expect(FakeXHR.sent[0].url).not.toBe(FakeXHR.sent[1].url);
	});

	it('reuses a replayable ticket across the same blip', async () => {
		const getTicket = vi.fn(async () => ticketFor('uploads/cat.png'));
		FakeXHR.scenarios = [{ fail: 'error' }, { status: 200 }];

		const client = new Uplifty({ getTicket, retryDelay: 0 });
		await client.upload(makeFile('cat.png', 10));

		expect(getTicket).toHaveBeenCalledTimes(1);
		expect(FakeXHR.sent[0].url).toBe(FakeXHR.sent[1].url);
	});
});
