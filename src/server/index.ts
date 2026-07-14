/**
 * Server half of Uplifty.
 *
 * Everything here handles secret credentials. Import it only from trusted
 * runtimes - a Node server, an edge function, a route handler. Importing this
 * module into browser code would ship your storage keys to every visitor.
 *
 * @packageDocumentation
 */

export { S3, type S3Options, type CreateUploadTicketOptions } from './s3';
export { R2, Spaces, MinIO, Backblaze, Wasabi, Tigris, Supabase } from './presets';

// `presign`, `generateKey`, `sanitizeFileName`, `assertSafeKey` and
// `isContentTypeAllowed` are deliberately NOT exported. They had no consumers -
// every use, including the tests, imports the module directly - and each name
// here is an API that can never be renamed. Export one when something needs it.

export { UpliftyError, isUpliftyError, type UpliftyErrorCode } from '../errors';
export type { UploadTicket, TicketRequest } from '../types';
