import { UpliftyError } from '../errors';
import type { ProgressEvent as UpliftyProgressEvent, UploadTicket } from '../types';

/**
 * XMLHttpRequest, not fetch. `fetch` still cannot report upload progress in any
 * shipping browser - request streaming is Chromium-only and HTTP/2-only. XHR is
 * the boring option that works everywhere.
 */

export interface RedeemOptions {
	onProgress?: (progress: UpliftyProgressEvent) => void;
	signal?: AbortSignal;
	/** Abort the request if it takes longer than this, in ms. 0 disables. Default 0. */
	timeout?: number;
	/** Send even if the ticket looks expired by the local clock. */
	ignoreExpiry?: boolean;
}

const percentOf = (loaded: number, total: number): number =>
	total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 0;

/**
 * Builds the `multipart/form-data` body a POST ticket describes.
 *
 * Field order is load-bearing: an S3 POST policy requires the file last, and
 * providers that stream the parse stop reading fields once they reach it.
 */
const buildFormData = (ticket: UploadTicket, file: Blob): FormData => {
	const form = new FormData();
	for (const [name, value] of Object.entries(ticket.fields ?? {})) {
		form.append(name, value);
	}
	// Providers sniff the format from the part's filename, so send a real one.
	// A Blob has no `name`; fall back to the last segment of the key.
	const fileName = (file as File).name || ticket.key?.split('/').pop() || 'upload';
	form.append(ticket.fileField ?? 'file', file, fileName);
	return form;
};

/**
 * Sends one file to the destination described by a ticket.
 *
 * @returns The ETag the provider assigned, when CORS exposes it.
 */
export const redeemTicket = (
	ticket: UploadTicket,
	file: Blob,
	options: RedeemOptions = {},
): Promise<{ etag?: string }> => {
	const { onProgress, signal, timeout = 0, ignoreExpiry = false } = options;
	const isMultipart = ticket.method === 'POST';

	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new UpliftyError('aborted', 'Upload aborted before it started'));
			return;
		}

		// Fail with something actionable rather than letting the provider return
		// an opaque 403. This is retryable, and the retry path fetches a fresh
		// ticket - which matters when `getTicket` returns a cached one.
		if (!ignoreExpiry && ticket.expiresAt <= Date.now()) {
			reject(new UpliftyError('expired', 'Upload ticket expired before the upload started'));
			return;
		}

		const xhr = new XMLHttpRequest();
		// `open` and `setRequestHeader` throw raw DOMExceptions for a malformed
		// URL or an illegal header name. Those would escape the UpliftyError
		// contract entirely, so a caller switching on `error.code` would crash.
		try {
			xhr.open(ticket.method, ticket.url, true);
			xhr.timeout = timeout;

			for (const [name, value] of Object.entries(ticket.headers ?? {})) {
				// Setting content-type on a multipart POST replaces what the browser
				// would have written, losing the boundary parameter with it. The
				// provider then cannot split the body and rejects it as malformed,
				// so dropping the header is the only correct handling.
				if (isMultipart && name.toLowerCase() === 'content-type') continue;
				xhr.setRequestHeader(name, value);
			}
		} catch (error) {
			reject(
				new UpliftyError('ticket', `Ticket is not usable: ${(error as Error)?.message ?? error}`, {
					cause: error,
				}),
			);
			return;
		}

		const onAbortSignal = (): void => xhr.abort();
		signal?.addEventListener('abort', onAbortSignal, { once: true });
		const cleanup = (): void => signal?.removeEventListener('abort', onAbortSignal);

		if (onProgress) {
			xhr.upload.onprogress = event => {
				const wire = event.lengthComputable ? event.total : file.size;
				const percent = percentOf(event.loaded, wire);
				// A multipart body is bigger than the file. Reported in file bytes, so
				// the count does not drop when the final tick below arrives.
				if (isMultipart) {
					onProgress({ loaded: Math.round((file.size * percent) / 100), total: file.size, percent });
				} else {
					onProgress({ loaded: event.loaded, total: wire, percent });
				}
			};
		}

		xhr.onload = () => {
			cleanup();
			if (xhr.status >= 200 && xhr.status < 300) {
				// Resolved before the callback, which is the caller's code: if it threw
				// first, the bytes would be stored and this promise never settle. The
				// caller's continuation still runs after it, as a microtask.
				resolve({ etag: xhr.getResponseHeader('ETag')?.replace(/"/g, '') ?? undefined });
				// Reported separately from onprogress: some browsers skip the final tick.
				onProgress?.({ loaded: file.size, total: file.size, percent: 100 });
				return;
			}
			reject(
				new UpliftyError('upload', `Storage provider rejected the upload: ${xhr.status} ${xhr.statusText}`, {
					status: xhr.status,
					response: xhr.responseText?.slice(0, 500),
				}),
			);
		};

		xhr.onerror = () => {
			cleanup();
			// The browser withholds details on cross-origin failures; the usual
			// cause by far is a missing CORS rule on the bucket.
			reject(
				new UpliftyError(
					'upload',
					'Network error during upload. If this is reproducible, check the CORS configuration on your bucket.',
				),
			);
		};

		xhr.ontimeout = () => {
			cleanup();
			reject(new UpliftyError('upload', `Upload timed out after ${timeout}ms`));
		};

		xhr.onabort = () => {
			cleanup();
			reject(new UpliftyError('aborted', 'Upload aborted'));
		};

		xhr.send(isMultipart ? buildFormData(ticket, file) : file);
	});
};
