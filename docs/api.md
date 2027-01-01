# API reference

Three entry points. `uplifty` is browser-safe, `uplifty/server` must never reach a browser, `uplifty/react` is optional bindings.

```ts
import { Uplifty, UpliftyError, isUpliftyError } from 'uplifty';
import { S3, R2, Spaces, MinIO, Backblaze, Wasabi, Tigris, Supabase } from 'uplifty/server';
import { useUpload } from 'uplifty/react';
```

---

# `uplifty` — browser

## `new Uplifty(options)`

Holds no credentials. Asks your server for a ticket, then sends bytes directly to storage.

```ts
const uplifty = new Uplifty({ getTicket: '/api/upload' });
```

### Options

| Option                | Type                                             | Default | Description                                                                                          |
| --------------------- | ------------------------------------------------ | ------- | ---------------------------------------------------------------------------------------------------- |
| `getTicket`           | `string \| (req) => UploadTicket \| Promise<UploadTicket>` | —       | **Required.** Endpoint URL to POST a `TicketRequest` to, or your own resolver function (sync or async). |
| `headers`             | `Record<string,string> \| () => …`               | `{}`    | Headers for the ticket request, typically auth. A function is called per request, so tokens stay fresh. |
| `retries`             | `number`                                         | `2`     | Retries after a transient failure.                                                                    |
| `retryDelay`          | `number`                                         | `500`   | Base backoff in ms, doubled each attempt.                                                             |
| `concurrency`         | `number`                                         | `3`     | Parallel uploads in `uploadAll`.                                                                      |
| `timeout`             | `number`                                         | `0`     | Limit in ms for each request to a `getTicket` endpoint and, separately, each upload attempt. A `getTicket` function is not timed out. It covers the whole transfer, not idle time, so allow for your largest file on a slow connection. `0` disables. |
| `maxSize`             | `number`                                         | —       | Reject oversized files before uploading. **UX only** — enforce the real limit on the server.          |
| `allowedContentTypes` | `string[]`                                       | —       | Allowlist supporting `image/*`. Same caveat: convenience, not security.                               |

> `maxSize` and `allowedContentTypes` here fail fast with a good message. Anyone can bypass them by calling your endpoint directly. The identically named options on the server are the enforcement.

### `upload(file, options?) → Promise<UploadResult>`

Fetches a ticket, sends the bytes, retries transient failures.

```ts
const result = await uplifty.upload(file, {
	onProgress: ({ loaded, total, percent }) => setProgress(percent),
	signal: controller.signal,
	metadata: { albumId: '42' },
});
```

| Option       | Type                          | Description                                                                                |
| ------------ | ----------------------------- | ------------------------------------------------------------------------------------------ |
| `onProgress` | `(p: ProgressEvent) => void`  | Fires as bytes leave the browser.                                                          |
| `signal`     | `AbortSignal`                 | Cancels the upload. Rejects with code `aborted`.                                           |
| `metadata`   | `Record<string,string>`       | Passed through to your ticket endpoint. If the server signs it, the keys need a CORS entry. |

Throws `UpliftyError` — see [error codes](#error-codes).

### `uploadAll(files, options?) → Promise<UploadResult[]>`

Bounded-concurrency upload of many files. Results come back in the same order as `files`.

```ts
const results = await uplifty.uploadAll(files, {
	concurrency: 3,
	onProgress: ({ percent }) => setOverall(percent),
	onFileProgress: (index, file, { percent }) => setPerFile(index, percent),
	onFileComplete: (index, result) => appendToGallery(result),
});
```

| Option           | Type                                                  | Description                                             |
| ---------------- | ----------------------------------------------------- | ------------------------------------------------------- |
| `concurrency`    | `number`                                              | Overrides the instance setting for this call.           |
| `onProgress`     | `(p: ProgressEvent) => void`                          | Aggregate across all files, weighted by byte count.     |
| `onFileProgress` | `(index, file, p) => void`                            | Progress for one file.                                  |
| `onFileComplete` | `(index, result) => void`                             | Fires as each file lands, for incremental UI.           |
| `signal`         | `AbortSignal`                                         | Cancels everything in flight.                           |
| `metadata`       | `Record<string,string>`                               | Applied to every file.                                  |

Rejects with the first failure. Nothing new is dispatched after it, uploads already in flight finish, and every completed file was reported through `onFileComplete` before the rejection, so orphans are recoverable.

---

# `uplifty/server`

> ⚠️ This module holds your secret key. Import it only from server code, edge functions, or another trusted runtime. Never from anything that reaches a browser bundle.

## `new S3(options)`

```ts
const storage = new S3({
	accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
	secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
	region: 'us-east-1',
	bucket: 'my-uploads',
});
```

### Options

| Option                | Type       | Default | Description                                                                                              |
| --------------------- | ---------- | ------- | -------------------------------------------------------------------------------------------------------- |
| `accessKeyId`         | `string`   | —       | **Required.**                                                                                            |
| `secretAccessKey`     | `string`   | —       | **Required.**                                                                                            |
| `region`              | `string`   | —       | **Required.** e.g. `us-east-1`, or `auto` for R2 and Tigris.                                             |
| `bucket`              | `string`   | —       | **Required.**                                                                                            |
| `sessionToken`        | `string`   | —       | For STS / assumed-role credentials.                                                                      |
| `endpoint`            | `string`   | —       | Custom S3-compatible endpoint. Omit for AWS. A path component is preserved, which Supabase needs.        |
| `forcePathStyle`      | `boolean`  | `false` | Use `endpoint/bucket/key` instead of `bucket.endpoint/key`. Required by MinIO, R2 and Supabase, whose presets set it. Automatic for AWS buckets with a dot in the name, which TLS cannot cover otherwise. |
| `publicUrl`           | `string`   | —       | Base URL objects are publicly readable at, e.g. a CDN domain. Defaults to the provider's object URL, which only resolves if the bucket is public. `R2` has no such URL, so without this its tickets carry no `publicUrl`. |
| `prefix`              | `string`   | `''`    | Default key prefix for generated keys, e.g. `uploads/`.                                                  |
| `expiresIn`           | `number`   | `900`   | Default ticket lifetime in seconds.                                                                      |
| `maxSize`             | `number`   | —       | Largest upload permitted, in bytes. **Enforced** — rejected before signing and bound into the signature. |
| `allowedContentTypes` | `string[]` | —       | Allowlist supporting `image/*`, which includes SVG. Every comma-separated type in the value must be allowed. **Enforced** at signing time. |
| `defaultHeaders`      | `S3ObjectHeaders` | — | Object headers for PUT tickets. See [the CORS example](aws-s3-setup.md#optional-object-headers). |

Throws `UpliftyError` with code `config` if a required option is missing or malformed.

### `createUploadTicket(options) → Promise<UploadTicket>`

Mints a ticket the browser can redeem for one object key. It works until it expires, so it can be redeemed again, always to that key.

```ts
const ticket = await storage.createUploadTicket({
	fileName: 'holiday photo.jpg',
	contentType: 'image/jpeg',
	size: 2_400_000,
	prefix: `users/${userId}/`,
	metadata: { uploadedBy: userId },
});
```

| Option        | Type                    | Description                                                                                       |
| ------------- | ----------------------- | ------------------------------------------------------------------------------------------------- |
| `fileName`    | `string`                | **Required.** Used to build the key and choose an extension.                                      |
| `contentType` | `string`                | **Required.** Bound into the signature — the client must send it verbatim.                        |
| `size`        | `number`                | **Required.** Exact byte length. Bound into the signature.                                        |
| `key`         | `string`                | Explicit key. When omitted, a collision-free one is generated. Must start with the resolved prefix. **Never derive from client input.** |
| `prefix`      | `string`                | Overrides the instance prefix for this ticket only.                                               |
| `expiresIn`   | `number`                | Overrides the instance lifetime for this ticket only. Must be an integer from 1 to 604800 (7 days); anything else throws `config`. |
| `metadata`    | `Record<string,string>` | Written as `x-amz-meta-*`. Values must be ASCII; encode anything else. **Every key must also appear in the bucket's CORS `AllowedHeaders`.**   |
| `headers`     | `S3ObjectHeaders`       | Overrides `defaultHeaders` per field for this PUT. Omitted or `undefined` fields inherit the default. |

Generated keys look like `users/42/a1b2c3d4-e5f6-…-holiday-photo.jpg` — a UUID for collision-freedom, plus the sanitized original name so buckets stay debuggable. A per-ticket `prefix` **replaces** the instance `prefix`; it does not nest inside it.

Throws `UpliftyError` with code `validation` when a file breaks a configured constraint. Return a 400 for it: the client treats a 500 as transient and retries.

#### S3 object headers

`S3ObjectHeaders` is exported from `uplifty/server`. Use the option names below, not raw HTTP names. The HTTP names go in your bucket's CORS `AllowedHeaders`.

| Option | HTTP name | Accepted values |
| ------ | --------- | --------------- |
| `cacheControl` | `cache-control` | e.g. `private, max-age=60` |
| `contentDisposition` | `content-disposition` | e.g. `attachment; filename="report.pdf"` |
| `contentEncoding` | `content-encoding` | e.g. `gzip` if the file is already compressed |
| `storageClass` | `x-amz-storage-class` | `STANDARD`, `STANDARD_IA`, `INTELLIGENT_TIERING`, `GLACIER_IR` |
| `serverSideEncryption` | `x-amz-server-side-encryption` | `AES256`, `aws:kms` |
| `kmsKeyId` | `x-amz-server-side-encryption-aws-kms-key-id` | Requires `aws:kms` after merging defaults. The uploader can see this ID. |

Values must be non-empty printable ASCII. Unknown options and invalid values throw `UpliftyError` with code `validation` when creating a ticket. Check which storage classes and encryption modes your provider supports.

### `createDownloadUrl(key, expiresIn?) → Promise<string>`

Presigned GET URL for reading from a private bucket.

```ts
const url = await storage.createDownloadUrl('uploads/photo.jpg', 300);
```

### `deleteObject(key) → Promise<void>`

Deletes an object. Unlike the other methods this performs a network request, since deletion has no browser half. A missing object is not an error; a missing bucket is.

## Provider presets

Each returns a plain `S3` instance. See [providers.md](providers.md) for credentials and CORS.

```ts
R2({ accountId, accessKeyId, secretAccessKey, bucket });
Spaces({ region, accessKeyId, secretAccessKey, bucket });
MinIO({ endpoint, accessKeyId, secretAccessKey, bucket });
Backblaze({ region, accessKeyId, secretAccessKey, bucket });
Wasabi({ region, accessKeyId, secretAccessKey, bucket });
Tigris({ accessKeyId, secretAccessKey, bucket });
Supabase({ projectRef, region, accessKeyId, secretAccessKey, bucket });
```

Every preset also accepts the shared `S3` options — `prefix`, `maxSize`, `allowedContentTypes`, `expiresIn`, `publicUrl`, `sessionToken`, `defaultHeaders`.

## `new CloudflareImages(options)`

Cloudflare Images via Direct Creator Upload. Not S3-compatible, so it does not go through the signer. **Neither size nor content type is bound to the URL it issues** — see [providers.md](providers.md#non-s3-providers) before choosing it.

### Options

| Option                | Type       | Default    | Notes |
| --------------------- | ---------- | ---------- | ----- |
| `accountId`           | `string`   | —          | **Required.** 32-character hex account id. |
| `apiToken`            | `string`   | —          | **Required.** Needs Cloudflare Images Write. A secret. |
| `accountHash`         | `string`   | —          | Needed for `publicUrl`. Not the account id. |
| `variant`             | `string`   | `'public'` | Variant used in delivery URLs. |
| `expiresIn`           | `number`   | `1800`     | Seconds, 120–21600. Outside that range it throws. |
| `maxSize`             | `number`   | `10485760` | Cloudflare's own ceiling. |
| `allowedContentTypes` | `string[]` | —          | Checked at mint only. |
| `requireSignedURLs`   | `boolean`  | —          | Require signed delivery URLs. |

### `createUploadTicket(options) → Promise<UploadTicket>`

Performs a network request. Returns a `singleUse` multipart POST ticket whose `key` is the Cloudflare image id.

Takes `fileName`, `contentType`, `size`, and optionally `metadata` (JSON, 1024-byte cap), `expiresIn`, `id` (custom image id), `requireSignedURLs`.

### `deleteObject(imageId) → Promise<void>`

Deletes an image, drafts included. A 404 is treated as success.

## `new SupabaseStorage(options)`

Supabase Storage through its native REST API. Prefer the `Supabase` preset unless you need row-level security per request or image transformations. **The upload token binds neither size nor content type** — see [providers.md](providers.md#non-s3-providers).

### Options

| Option                | Type       | Default | Notes |
| --------------------- | ---------- | ------- | ----- |
| `projectRef`          | `string`   | —       | Subdomain of your Supabase URL. One of this or `url`. |
| `url`                 | `string`   | —       | Full storage base URL, for self-hosted. |
| `serviceRoleKey`      | `string`   | —       | **Required.** An `sb_secret_…` key or the legacy service-role JWT. Bypasses RLS. Pass a user JWT instead to have RLS apply. |
| `bucket`              | `string`   | —       | **Required.** |
| `prefix`              | `string`   | `''`    | Enforced on explicit keys, as with `S3`. |
| `publicUrl`           | `string`   | —       | CDN base for `publicUrl`. |
| `maxSize`             | `number`   | —       | Checked at mint only. |
| `allowedContentTypes` | `string[]` | —       | Checked at mint only. |
| `upsert`              | `boolean`  | `false` | Allow overwriting. |

### `createUploadTicket(options) → Promise<UploadTicket>`

Performs a network request. Takes `fileName`, `contentType`, `size`, and optionally `key`, `prefix`, `upsert`. There is deliberately **no `expiresIn`**: the signing route ignores it and uses the storage server's own setting, so the real expiry is read back out of the issued token.

### `createDownloadUrl(key, options?) → Promise<string>`

`options` takes `expiresIn` (seconds, default 900 — honoured here, unlike uploads) and `transform`:

```ts
await storage.createDownloadUrl('uploads/photo.jpg', {
	expiresIn: 300,
	transform: { width: 400, height: 300, resize: 'cover', format: 'webp', quality: 80 },
});
```

`resize` is `'cover' | 'contain' | 'fill'`, `format` is `'origin' | 'avif' | 'webp'`, `quality` is 20–100.

### `deleteObject(key) → Promise<void>`

A 404 is treated as success.

---

# `uplifty/react`

## `useUpload(options) → UseUploadResult`

Wraps the client in React state. `options` takes the same shape as `new Uplifty(options)` and is read fresh on every call, so an inline object literal is fine — there is nothing to memoize.

```tsx
const { upload, uploadAll, abort, reset, progress, progressEvent, isUploading, error, results } = useUpload({
	getTicket: '/api/upload',
});
```

| Returned        | Type                                                | Description                                            |
| --------------- | --------------------------------------------------- | ------------------------------------------------------ |
| `upload`        | `(file, options?) => Promise<UploadResult>`         | Uploads one file.                                      |
| `uploadAll`     | `(files, options?) => Promise<UploadResult[]>`      | Uploads many with the configured concurrency.          |
| `abort`         | `() => void`                                        | Cancels whatever is in flight. Safe to call when idle. |
| `reset`         | `() => void`                                        | Clears progress, error and results without cancelling. |
| `progress`      | `number`                                            | Aggregate progress, 0–100.                             |
| `progressEvent` | `ProgressEvent \| null`                             | Detailed byte counts, `null` before the first tick.    |
| `isUploading`   | `boolean`                                           |                                                        |
| `error`         | `UpliftyError \| null`                              |                                                        |
| `results`       | `UploadResult[]`                                    | Results of the most recent successful call.            |

Starting a new upload aborts any previous one. `upload` and `uploadAll` still reject as well as setting `error`, so catch them. In-flight uploads are aborted on unmount.

---

# Types

```ts
interface UploadTicket {
	method: 'PUT' | 'POST'; // POST sends multipart/form-data
	url: string;
	headers?: Record<string, string>;
	fields?: Record<string, string>; // POST only, sent before the file
	fileField?: string; // POST only, defaults to 'file'
	key: string;
	publicUrl?: string;
	expiresAt: number; // epoch ms
	singleUse?: boolean; // a failed attempt spends the URL; retry mints a new one
}

interface UploadResult {
	key: string; // ← store this
	url?: string;
	fileName: string;
	size: number;
	contentType: string;
	etag?: string; // requires ExposeHeaders: ["ETag"] in CORS
}

interface ProgressEvent {
	loaded: number;
	total: number;
	percent: number; // 0–100
}

interface TicketRequest {
	fileName: string;
	contentType: string;
	size: number;
	metadata?: Record<string, string>;
}
```

`UploadTicket` is transport-neutral by design — no provider name, no region, no bucket. That is what lets you swap storage without touching client code. See [architecture.md](architecture.md#the-uploadticket-contract).

---

# Errors

Everything this library throws is an `UpliftyError` with a stable machine-readable `code`.

```ts
import { isUpliftyError } from 'uplifty';

try {
	await uplifty.upload(file);
} catch (error) {
	if (!isUpliftyError(error)) throw error;

	switch (error.code) {
		case 'aborted':
			break; // user cancelled — usually nothing to do
		case 'validation':
			toast(error.message); // too big, wrong type
			break;
		case 'expired':
			toast('That took too long. Try again.');
			break;
		case 'ticket':
			toast('Could not start the upload.'); // your endpoint failed
			break;
		case 'upload':
			toast('The storage provider rejected the upload.');
			break;
		case 'config':
			throw error; // a bug in your setup — do not swallow it
	}
}
```

## Error codes

| Code         | Thrown when                                                       | Retryable |
| ------------ | ----------------------------------------------------------------- | --------- |
| `aborted`    | An `AbortSignal` fired, or the component unmounted.               | no        |
| `validation` | A file broke `maxSize` or `allowedContentTypes`, or a bad key.    | no        |
| `ticket`     | Your ticket endpoint was unreachable, errored, or returned junk.  | when it never answered, timed out, or answered 408, 429 or 5xx |
| `upload`     | The storage provider rejected the bytes, or the network failed.   | on the same statuses, or when there was none |
| `expired`    | The ticket expired before the upload started.                     | yes, with a new ticket |
| `config`     | Missing or invalid options, a `NaN` limit, or credentials the provider refused (Cloudflare Images, native Supabase). | no        |

## Properties

| Property   | Type                | Description                                             |
| ---------- | ------------------- | ------------------------------------------------------- |
| `code`     | `UpliftyErrorCode`  | Stable across versions — switch on this, not `message`.  |
| `message`  | `string`            | Human-readable. Wording may change; do not parse it.     |
| `status`   | `number?`           | HTTP status, when there was one.                         |
| `response` | `string?`           | First 500 characters of the provider's response body.    |
| `cause`    | `unknown?`          | The underlying error, when there was one.                |

`isUpliftyError` checks `error.name` rather than class identity, so it works across duplicated bundled copies of the package. It still requires a real `Error` from the same realm, so it returns `false` for an error crossing an iframe or `vm` boundary.

---

## See also

- [Recipes](recipes.md) — worked examples
- [Troubleshooting](troubleshooting.md) — what each error actually means in practice
- [Architecture](architecture.md) — why the API is shaped this way
