import { UpliftyError, isUpliftyError } from '../errors';
import { isContentTypeAllowed, resolveContentType } from '../mime';
import type { ProgressEvent, TicketRequest, UploadResult, UploadTicket } from '../types';
import { redeemTicket } from './redeem';

/** Resolves a ticket for one file. Supply this, or an endpoint URL to POST to. */
export type TicketResolver = (request: TicketRequest) => Promise<UploadTicket> | UploadTicket;

export interface UpliftyOptions {
	/**
	 * Where tickets come from. Either an endpoint that accepts a JSON
	 * `TicketRequest` via POST and returns an `UploadTicket`, or your own
	 * function - useful for tRPC, server actions, or a GraphQL mutation.
	 */
	getTicket: string | TicketResolver;
	/**
	 * Headers for the ticket request, typically auth. A function is called per
	 * request, so short-lived tokens stay fresh.
	 */
	headers?: Record<string, string> | (() => Record<string, string> | Promise<Record<string, string>>);
	/** Retries after a transient failure. Default 2. */
	retries?: number;
	/** Base backoff in ms, doubled each attempt. Default 500. */
	retryDelay?: number;
	/** Parallel uploads in `uploadAll`. Default 3. */
	concurrency?: number;
	/** Per-request timeout in ms. 0 disables. Default 0. */
	timeout?: number;
	/**
	 * Reject oversized files before uploading. This is a UX convenience only -
	 * anyone can bypass it. Enforce the real limit with `maxSize` on the server.
	 */
	maxSize?: number;
	/** Same caveat as `maxSize`: convenience, not security. Supports `image/*`. */
	allowedContentTypes?: string[];
}

export interface UploadOptions {
	onProgress?: (progress: ProgressEvent) => void;
	signal?: AbortSignal;
	/** Passed through to the ticket endpoint, e.g. `{ albumId }`. */
	metadata?: Record<string, string>;
}

export interface UploadAllOptions extends Omit<UploadOptions, 'onProgress'> {
	/** Aggregate progress across every file, weighted by byte count. */
	onProgress?: (progress: ProgressEvent) => void;
	/** Progress for a single file. */
	onFileProgress?: (index: number, file: File, progress: ProgressEvent) => void;
	/** Fired as each file lands, so a UI can render results incrementally. */
	onFileComplete?: (index: number, result: UploadResult) => void;
	/** Overrides the instance concurrency for this call. */
	concurrency?: number;
}

const isRetryable = (error: unknown, ticket?: UploadTicket): boolean => {
	if (!isUpliftyError(error)) return false;
	if (error.code === 'aborted' || error.code === 'validation' || error.code === 'config') return false;
	// No status means the request never landed - a network blip, worth retrying.
	if (error.status === undefined) return true;
	// A 403 is normally a deliberate refusal, so retrying the same request is
	// pointless. The exception is a ticket that died while the bytes were still
	// moving: there the signature really will improve, because the next attempt
	// mints a new one.
	if (error.status === 403) {
		return ticket !== undefined && Number.isFinite(ticket.expiresAt) && Date.now() >= ticket.expiresAt;
	}
	return error.status === 408 || error.status === 429 || error.status >= 500;
};

const wait = (ms: number, signal?: AbortSignal): Promise<void> =>
	new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new UpliftyError('aborted', 'Upload aborted'));
			return;
		}
		const timer = setTimeout(() => {
			signal?.removeEventListener('abort', onAbort);
			resolve();
		}, ms);
		const onAbort = (): void => {
			clearTimeout(timer);
			reject(new UpliftyError('aborted', 'Upload aborted'));
		};
		signal?.addEventListener('abort', onAbort, { once: true });
	});

// `isContentTypeAllowed` is imported from ../mime rather than duplicated: the
// client check must agree with the server's exactly, or a file passes here and
// is rejected there.

/**
 * Browser half of Uplifty.
 *
 * Holds no credentials. It asks your server for a ticket, sends the bytes
 * straight to storage, and has no idea which provider is on the other end.
 */
export class Uplifty {
	private readonly options: UpliftyOptions;

	constructor(options: UpliftyOptions) {
		if (!options?.getTicket) {
			throw new UpliftyError('config', 'Uplifty requires `getTicket`: an endpoint URL or a resolver function');
		}
		this.options = options;
	}

	private async resolveHeaders(): Promise<Record<string, string>> {
		const { headers } = this.options;
		if (!headers) return {};
		return typeof headers === 'function' ? headers() : headers;
	}

	/** Fetches a ticket, either from the configured endpoint or the supplied resolver. */
	private async requestTicket(request: TicketRequest, signal?: AbortSignal): Promise<UploadTicket> {
		const { getTicket } = this.options;

		if (typeof getTicket === 'function') {
			try {
				return await getTicket(request);
			} catch (error) {
				if (isUpliftyError(error)) throw error;
				throw new UpliftyError('ticket', `getTicket failed: ${(error as Error)?.message ?? error}`, {
					cause: error,
				});
			}
		}

		let response: Response;
		try {
			response = await fetch(getTicket, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', ...(await this.resolveHeaders()) },
				body: JSON.stringify(request),
				signal,
			});
		} catch (error) {
			if ((error as Error)?.name === 'AbortError') {
				throw new UpliftyError('aborted', 'Upload aborted');
			}
			throw new UpliftyError('ticket', `Could not reach the ticket endpoint at ${getTicket}`, { cause: error });
		}

		if (!response.ok) {
			throw new UpliftyError('ticket', `Ticket endpoint returned ${response.status} ${response.statusText}`, {
				status: response.status,
				response: (await response.text().catch(() => '')).slice(0, 500),
			});
		}

		const ticket = (await response.json()) as UploadTicket;
		if (!ticket?.url || !ticket?.method) {
			// Carries the 2xx status so `isRetryable` sees a non-retryable code.
			// The endpoint answered successfully with the wrong shape - that is a
			// bug in your handler, and it will be just as wrong on the next try.
			throw new UpliftyError('ticket', 'Ticket endpoint returned a malformed ticket (missing url or method)', {
				status: response.status,
			});
		}
		return ticket;
	}

	private precheck(file: File, contentType: string): void {
		const { maxSize, allowedContentTypes } = this.options;
		if (maxSize !== undefined && file.size > maxSize) {
			throw new UpliftyError(
				'validation',
				`"${file.name}" is ${file.size} bytes, over the ${maxSize} byte limit`,
			);
		}
		if (!isContentTypeAllowed(contentType, allowedContentTypes)) {
			throw new UpliftyError('validation', `"${file.name}" has disallowed type "${contentType}"`);
		}
	}
