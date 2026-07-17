/**
 * Uplifty - direct-to-storage uploads from the browser.
 *
 * This entry point is the browser half. It has zero dependencies and holds no
 * credentials: it asks your server for an upload ticket, then sends the bytes
 * straight to storage.
 *
 * The server half lives at `uplifty/server` and must never be imported here.
 * The React hook lives at `uplifty/react`.
 *
 * @packageDocumentation
 */

export { Uplifty, type UpliftyOptions, type UploadOptions, type UploadAllOptions, type TicketResolver } from './client';

export { UpliftyError, isUpliftyError, type UpliftyErrorCode } from './errors';

// Documented in MIGRATION.md as the replacement for 1.x's `guessMimeType`.
// `resolveContentType`, `DEFAULT_CONTENT_TYPE` and `redeemTicket` are
// deliberately not exported: they are internals, and exporting them would be a
// permanent commitment bought for no current use.
export { guessContentType } from './mime';

export type { UploadTicket, UploadResult, ProgressEvent, TicketRequest } from './types';
