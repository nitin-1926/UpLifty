/**
 * Machine-readable failure categories. Stable across versions - branch on these
 * rather than on message text. Each is defined, alongside whether
 * it is worth retrying, in
 * https://github.com/nitin-1926/UpLifty/blob/HEAD/docs/api.md#error-codes
 */
export type UpliftyErrorCode = 'aborted' | 'validation' | 'ticket' | 'upload' | 'expired' | 'config';

/**
 * Every error this library throws is an UpliftyError, so callers can branch on
 * `err.code` instead of string-matching messages.
 */
export class UpliftyError extends Error {
	readonly code: UpliftyErrorCode;
	/** HTTP status from the storage provider, when the failure came from one. */
	readonly status?: number;
	/** Raw response body, truncated, to make provider errors debuggable. */
	readonly response?: string;

	constructor(
		code: UpliftyErrorCode,
		message: string,
		options?: { status?: number; response?: string; cause?: unknown },
	) {
		super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
		this.name = 'UpliftyError';
		this.code = code;
		this.status = options?.status;
		this.response = options?.response;
	}
}

/** Narrowing helper so consumers do not need `instanceof` across bundle boundaries. */
export const isUpliftyError = (error: unknown): error is UpliftyError =>
	error instanceof Error && error.name === 'UpliftyError';
