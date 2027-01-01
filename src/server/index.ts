/**
 * Server half of Uplifty.
 *
 * Everything here handles secret credentials. Import it only from trusted
 * runtimes - a Node server, an edge function, a route handler. Importing this
 * module into browser code would ship your storage keys to every visitor.
 *
 * There is no `upload()` method here, and that is not the same as being unable
 * to upload from a server. A ticket is a presigned PUT URL plus the headers it
 * was signed with; any HTTP client that sends those headers verbatim can redeem
 * one, including `fetch` on your own server. If you already hold the bytes, see
 * docs/server-side-uploads.md - it is four lines, and `size` must be the exact
 * byte length because `content-length` is bound into the signature.
 *
 * @packageDocumentation
 */

export { S3, type S3Options, type S3ObjectHeaders, type CreateUploadTicketOptions } from './s3';
export { R2, Spaces, MinIO, Backblaze, Wasabi, Tigris, Supabase } from './presets';

// Providers that are not S3-compatible, so they do not go through the signer.
// Both mint over the network and both are weaker than the S3 path: neither binds
// content type or size to the URL it hands out. Their module docs say so in
// full - read them before choosing one over `Supabase` or `R2`.
export {
	CloudflareImages,
	type CloudflareImagesOptions,
	type CreateImageTicketOptions,
} from './cloudflare-images';
export {
	SupabaseStorage,
	type SupabaseStorageOptions,
	type CreateSupabaseTicketOptions,
	type SupabaseTransform,
} from './supabase-storage';

// `presign`, `generateKey`, `sanitizeFileName`, `assertSafeKey` and
// `isContentTypeAllowed` are deliberately NOT exported. They had no consumers -
// every use, including the tests, imports the module directly - and each name
// here is an API that can never be renamed. Export one when something needs it.

export { UpliftyError, isUpliftyError, type UpliftyErrorCode } from '../errors';
export type { UploadTicket, TicketRequest } from '../types';
