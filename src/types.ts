/**
 * Shared contract between the server half (which mints tickets) and the browser
 * half (which redeems them). Nothing in this file imports anything, so it is
 * safe on every runtime.
 */

/**
 * A transport-neutral description of how to perform one upload.
 *
 * This is the keystone of the library: the server knows which storage provider
 * it is talking to, the browser does not. A ticket for S3, R2, Azure Blob or
 * Cloudflare Images all redeem through the same client code path.
 */
export interface UploadTicket {
	/**
	 * How to send the bytes. Only `PUT` today - multipart `POST` (S3 POST
	 * policies, Cloudflare Images) arrives with that provider, along with the
	 * `fields`/`fileField` this interface will need. Kept as a union so adding
	 * it is not a breaking change.
	 */
	method: 'PUT';
	/** The fully-signed destination URL. */
	url: string;
	/**
	 * Headers the client MUST send verbatim. Forbidden headers (`host`,
	 * `content-length`) are never included here - browsers set those themselves
	 * and refuse to let scripts override them.
	 */
	headers?: Record<string, string>;
	/** The object key the file will live at. */
	key: string;
	/** Where the object will be readable once uploaded, if it is publicly readable. */
	publicUrl?: string;
	/** Unix epoch milliseconds after which this ticket is worthless. */
	expiresAt: number;
}

/** Emitted repeatedly during an upload. */
export interface ProgressEvent {
	/** Bytes transferred so far. */
	loaded: number;
	/** Total bytes to transfer. */
	total: number;
	/** Integer 0-100. */
	percent: number;
}

/** Returned once an upload has succeeded. */
export interface UploadResult {
	/** The object key the file was written to. */
	key: string;
	/** Public URL, when the bucket exposes one. */
	url?: string;
	/** Original file name as supplied by the browser. */
	fileName: string;
	/** Size in bytes. */
	size: number;
	/** Content type used for the upload. */
	contentType: string;
	/** ETag returned by the storage provider, when it exposes one. */
	etag?: string;
}

/** Metadata the client sends to the server when asking for a ticket. */
export interface TicketRequest {
	fileName: string;
	contentType: string;
	size: number;
	/** Arbitrary passthrough, e.g. `{ userId, albumId }`. */
	metadata?: Record<string, string>;
}
