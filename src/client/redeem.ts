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
	/** Abort the request if it stalls this long, in ms. 0 disables. Default 0. */
	timeout?: number;
}

const percentOf = (loaded: number, total: number): number =>
	total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 0;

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
	const { onProgress, signal, timeout = 0 } = options;

	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new UpliftyError('aborted', 'Upload aborted before it started'));
			return;
		}

		// Fail with something actionable rather than letting the provider return
		// an opaque 403. This is retryable, and the retry path fetches a fresh
		// ticket - which matters when `getTicket` returns a cached one.
		if (ticket.expiresAt <= Date.now()) {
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
