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
| `timeout`             | `number`                                         | `0`     | Per-request timeout in ms. `0` disables.                                                              |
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

Rejects on the first failure and stops dispatching new uploads. Files that already completed were reported through `onFileComplete` before the throw, so orphans are recoverable.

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
| `forcePathStyle`      | `boolean`  | `false` | Use `endpoint/bucket/key` instead of `bucket.endpoint/key`. Required by MinIO, R2 and Supabase.          |
| `publicUrl`           | `string`   | —       | Base URL objects are publicly readable at, e.g. a CDN domain.                                            |
| `prefix`              | `string`   | `''`    | Default key prefix for generated keys, e.g. `uploads/`.                                                  |
| `expiresIn`           | `number`   | `900`   | Default ticket lifetime in seconds.                                                                      |
| `maxSize`             | `number`   | —       | Largest upload permitted, in bytes. **Enforced** — rejected before signing and bound into the signature. |
| `allowedContentTypes` | `string[]` | —       | Allowlist supporting `image/*`. **Enforced** at signing time.                                            |

Throws `UpliftyError` with code `config` if a required option is missing.

### `createUploadTicket(options) → Promise<UploadTicket>`

Mints a ticket the browser can redeem for exactly one upload.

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
| `metadata`    | `Record<string,string>` | Written as `x-amz-meta-*`. **Every key must also appear in the bucket's CORS `AllowedHeaders`.**   |

Generated keys look like `users/42/a1b2c3d4-e5f6-…-holiday-photo.jpg` — a UUID for collision-freedom, plus the sanitized original name so buckets stay debuggable. A per-ticket `prefix` **replaces** the instance `prefix`; it does not nest inside it.

Throws `UpliftyError` with code `validation` when a file breaks a configured constraint.

### `createDownloadUrl(key, expiresIn?) → Promise<string>`

Presigned GET URL for reading from a private bucket.

```ts
const url = await storage.createDownloadUrl('uploads/photo.jpg', 300);
```

### `deleteObject(key) → Promise<void>`

Deletes an object. Unlike the other methods this performs a network request, since deletion has no browser half. A missing object is not an error.
