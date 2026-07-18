/**
 * @vitest-environment jsdom
 */
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useUpload } from '../react';
import type { UploadTicket } from '../types';

/** Same minimal XHR stand-in as the client suite, trimmed to what the hook needs. */
class FakeXHR {
	static fail = false;
	static delay = 0;
	upload = { onprogress: null as null | ((e: { loaded: number; total: number; lengthComputable: boolean }) => void) };
	onload: null | (() => void) = null;
	onerror: null | (() => void) = null;
	onabort: null | (() => void) = null;
	ontimeout: null | (() => void) = null;
	status = 0;
	statusText = '';
	responseText = '';
	timeout = 0;
	private settled = false;
	private timer?: ReturnType<typeof setTimeout>;

	open(): void {}
	setRequestHeader(): void {}
	getResponseHeader(): string | null {
		return null;
	}

	send(body: unknown): void {
		const size = body instanceof Blob ? body.size : 100;
		this.upload.onprogress?.({ loaded: size / 2, total: size, lengthComputable: true });
		this.timer = setTimeout(() => {
			if (this.settled) return;
			this.settled = true;
			if (FakeXHR.fail) {
				this.status = 403;
				this.statusText = 'Forbidden';
			} else {
				this.status = 200;
				this.statusText = 'OK';
			}
			this.onload?.();
		}, FakeXHR.delay);
	}

	abort(): void {
		if (this.settled) return;
		this.settled = true;
		clearTimeout(this.timer);
		this.onabort?.();
	}
}

const ticket = (key: string): UploadTicket => ({
	method: 'PUT',
	url: `https://bucket.s3.amazonaws.com/${key}?X-Amz-Signature=x`,
	key,
	publicUrl: `https://cdn.example.com/${key}`,
	expiresAt: Date.now() + 900_000,
});

const makeFile = (name = 'cat.png', size = 1000): File => new File([new Uint8Array(size)], name, { type: 'image/png' });

const options = { getTicket: async () => ticket('uploads/cat.png'), retries: 0 };

beforeEach(() => {
	FakeXHR.fail = false;
	FakeXHR.delay = 0;
	vi.stubGlobal('XMLHttpRequest', FakeXHR);
});

afterEach(() => vi.unstubAllGlobals());

describe('useUpload', () => {
	it('starts idle', () => {
		const { result } = renderHook(() => useUpload(options));
		expect(result.current).toMatchObject({ progress: 0, isUploading: false, error: null, results: [] });
	});

	it('tracks a successful upload through to results', async () => {
		const { result } = renderHook(() => useUpload(options));

		await act(async () => {
			await result.current.upload(makeFile());
		});

		expect(result.current.isUploading).toBe(false);
		expect(result.current.progress).toBe(100);
		expect(result.current.error).toBeNull();
		expect(result.current.results).toHaveLength(1);
		expect(result.current.results[0].url).toBe('https://cdn.example.com/uploads/cat.png');
	});

	it('flags isUploading while in flight', async () => {
		FakeXHR.delay = 30;
		const { result } = renderHook(() => useUpload(options));

		let pending!: Promise<unknown>;
		act(() => {
			pending = result.current.upload(makeFile()).catch(() => undefined);
		});

		await waitFor(() => expect(result.current.isUploading).toBe(true));
		await act(async () => {
			await pending;
		});
		expect(result.current.isUploading).toBe(false);
	});

	it('surfaces a failure as an UpliftyError and still clears isUploading', async () => {
		FakeXHR.fail = true;
		const { result } = renderHook(() => useUpload(options));

		await act(async () => {
			await expect(result.current.upload(makeFile())).rejects.toMatchObject({ code: 'upload' });
		});

		expect(result.current.error?.code).toBe('upload');
		expect(result.current.error?.status).toBe(403);
		expect(result.current.isUploading).toBe(false);
	});

	it('aborts an in-flight upload', async () => {
		FakeXHR.delay = 100;
		const { result } = renderHook(() => useUpload(options));

		let pending!: Promise<unknown>;
		act(() => {
			pending = result.current.upload(makeFile());
		});
		await waitFor(() => expect(result.current.isUploading).toBe(true));

		await act(async () => {
			result.current.abort();
			await expect(pending).rejects.toMatchObject({ code: 'aborted' });
		});

		expect(result.current.error?.code).toBe('aborted');
	});

	it('reset clears state without cancelling anything', async () => {
		const { result } = renderHook(() => useUpload(options));
		await act(async () => {
			await result.current.upload(makeFile());
		});

		act(() => result.current.reset());

		expect(result.current).toMatchObject({ progress: 0, error: null, results: [] });
	});

	it('reads options fresh on each call, so an inline object literal is safe', async () => {
		const first = vi.fn(async () => ticket('first.png'));
		const second = vi.fn(async () => ticket('second.png'));

		const { result, rerender } = renderHook(({ getTicket }) => useUpload({ getTicket, retries: 0 }), {
			initialProps: { getTicket: first },
		});

		rerender({ getTicket: second });
		await act(async () => {
			await result.current.upload(makeFile());
		});

		expect(first).not.toHaveBeenCalled();
		expect(second).toHaveBeenCalledOnce();
	});

	it('aborts on unmount rather than leaving a request running', async () => {
		FakeXHR.delay = 100;
		const { result, unmount } = renderHook(() => useUpload(options));

		let pending!: Promise<unknown>;
		act(() => {
			pending = result.current.upload(makeFile());
		});
		await waitFor(() => expect(result.current.isUploading).toBe(true));

		unmount();
		await expect(pending).rejects.toMatchObject({ code: 'aborted' });
	});

	it('uploads many files and collects every result', async () => {
		const { result } = renderHook(() => useUpload(options));

		await act(async () => {
			await result.current.uploadAll([makeFile('a.png'), makeFile('b.png')]);
		});

		expect(result.current.results).toHaveLength(2);
		expect(result.current.progress).toBe(100);
	});
});
