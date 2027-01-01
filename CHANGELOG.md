# Changelog

All notable changes to this project are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- S3 and its presets can sign standard object headers with `defaultHeaders` or per-ticket `headers` (#10). [Allow the corresponding HTTP headers in CORS](docs/aws-s3-setup.md#optional-object-headers) before enabling them.

## [2.1.1] - 2026-12-27

A whole-codebase review. Upgrade if you use `allowedContentTypes` on a bucket that serves files to browsers.

### Security

- **`allowedContentTypes` could be bypassed to store HTML.** Only the text before the first `;` was checked, but the whole string was signed and stored. Browsers obey the *last* comma-separated type, so `image/png;x=x,text/html` passed an images-only allowlist and Chrome ran the file as a page: stored XSS on whatever origin serves the bucket. Every listed type must now be well-formed and allowed. `video/webm;codecs=vp8,opus`, which `MediaRecorder` produces, still passes. Affects 2.0.0 to 2.1.0, all providers.
- **`region`, `accountId` and `projectRef` can no longer change the host.** They were placed in the URL unchecked, so an app that lets tenants supply them could be pointed at another server. A fixed value from your own configuration was never at risk.
- **`maxSize: NaN` removed the limit.** `Number(process.env.MAX_SIZE)` with the variable unset is `NaN`, and nothing is greater than `NaN`. It now throws `config`, on the server and in the browser client.
- **The migration guide's ticket endpoint spread the request body**, which lets a client choose its own `key`, `expiresIn` and `metadata`. If you copied it, name the fields explicitly.

### Fixed

**Browser client**

- An `onProgress` callback that threw on the final tick left the upload promise pending forever, after the file was stored.
- A `getTicket` function that returned nothing sent the file to the page's own origin and could report success. The ticket is now checked before anything is sent.
- `signal` now cancels the ticket stage, including a custom `getTicket`, and `timeout` covers the request to a `getTicket` endpoint. A custom `getTicket` function is not timed out.
- A `200` response that is not JSON, such as a login page, is a `ticket` error carrying its status, instead of a raw `SyntaxError`.
- A device whose clock runs ahead could never upload, because every new ticket looked expired. A second, different ticket is now sent anyway, so this needs `retries` of at least 1 (the default is 2).
- `uploadAll` rejects with the failure that stopped the batch. When two files failed it could report the later one.
- Multipart progress counts file bytes, so it no longer jumps past the total or backwards.
- `useUpload` no longer sticks at `isUploading` when its options are invalid, and removes its listener from your `signal`.

**Server**

- `R2` tickets no longer carry a `publicUrl` that can never work. Set `publicUrl` to get one.
- AWS buckets with a dot in the name are addressed by path, since TLS fails otherwise. `forcePathStyle` is honoured without an `endpoint`, where it was ignored. Both change the upload host, so update a CSP `connect-src` that names the bucket's own host. China regions use `amazonaws.com.cn`.
- The `Supabase` preset and `MinIO` accept bucket names with underscores, capitals and spaces.
- `deleteObject()` reported success when the *bucket* did not exist. It now throws. It also no longer follows redirects, so give `endpoint` its final URL.
- Rejected credentials are `config` errors on every Cloudflare Images and `SupabaseStorage` method, not only when minting.
- Requests the server makes itself time out after 15 seconds rather than hanging.
- Non-ASCII `metadata` and content types are refused with a clear message, instead of failing later as `SignatureDoesNotMatch`.
- Types resolve for CommonJS projects using `moduleResolution: node16`, which failed with TS1479.

### Added

- `SupabaseStorage` accepts the new `sb_secret_…` keys, sent the way Supabase documents. Not yet run against a hosted project.

## [2.1.0] - 2026-12-26

### Added

- **`CloudflareImages`** — Cloudflare Images via Direct Creator Upload. A different product from R2: Cloudflare stores, transforms and serves the image, and there is no bucket. Mints one-shot upload URLs, builds `imagedelivery.net` URLs from an account hash and variant, and deletes by image id.
- **`SupabaseStorage`** — Supabase Storage through its native REST API rather than its S3-compatible endpoint. Adds what the S3 endpoint cannot do: row-level security evaluated per request, and image transformations (`width`, `height`, `resize`, `format`, `quality`) on signed download URLs. The `Supabase` preset remains the right default.
- **Multipart `POST` tickets.** `UploadTicket.method` is now `'PUT' | 'POST'`, with `fields` and `fileField` for the form parts. The browser client builds the `FormData` itself, sending fields before the file and leaving `content-type` to the browser so the multipart boundary survives. This is what Cloudflare Images needs, and what an S3 POST policy will need.
- **`UploadTicket.singleUse`.** Marks a URL that any attempt spends. The client previously reused a ticket across retries unless the error indicted it, which for a one-shot URL meant replaying a consumed URL after a network blip and failing for a second, unrelated reason. A `singleUse` ticket is now discarded after any failed attempt and the retry mints a fresh one.
- **Live integration suite.** `npm run s3:up && npm run test:integration` runs a round trip against a real S3-compatible server in Docker: bytes are read back and compared, and a body that disagrees with the signed `content-length` or `content-type` is confirmed to be refused. That last part is the library's central security claim, and until now nothing verified it against a real server — the unit tests can only check that the signer agrees with itself. Runs in CI on every push.
- `smoke` now asserts that a consumer importing only `S3` tree-shakes every other provider away, and budgets that bundle separately. The server entry file necessarily grows with each provider; what a consumer ships does not, and that is the number worth guarding.

- `docs/server-side-uploads.md` — uploading bytes you already hold, with the `size` footgun spelled out: `content-length` is bound into the signature, so a wrong `size` fails as `SignatureDoesNotMatch` and reads like a credentials problem.
- A migration row mapping v1's server-side `.upload(file)` onto mint-and-redeem.

### Fixed

- **`uplifty/server` now explains, in the types you actually get, that a ticket is not browser-only.** Two independent reviewers read the 2.0.x source, saw `createUploadTicket()` with no `upload()` beside it, and concluded v2 had dropped v1's server-side upload. It had not: a ticket is a presigned PUT URL plus the headers it was signed with, and `fetch` on your own server can redeem one. The explanation was added to `src/server/index.ts` in 2.0.1 as an `@packageDocumentation` block — which the bundler strips, because that module is pure re-exports and the comment attaches to no declaration. It never reached `node_modules`. It now lives on the `S3` class and `createUploadTicket()`, which do survive into `dist/server/index.d.ts`, so it shows up on hover.
- **`MIGRATION.md` is now in the published tarball.** It was referenced from the README and the 2.0.0 changelog but excluded by `files`, so every link to it from inside an installed copy was dead.
- **The migration guide no longer lists symbols that never existed.** It claimed `sanitizeFileName` and `generateKey` were exported from `uplifty/server`; neither is. A migration guide that misdirects is worse than one that omits, because it turns a lookup into a search.

### Changed

- Shared upload validation moved into one place, so `maxSize`, `allowedContentTypes`, and the `size`/`contentType` checks behave and read identically across all three adapters.

### Notes

Both new adapters are weaker than the S3 path in one specific way, and the docs say so rather than implying parity: neither provider's API can bind `content-type` or `content-length` to the URL it issues, so `maxSize` and `allowedContentTypes` are enforced only at mint time and the provider's own bucket limits become the real ceiling. Both also reach the network when minting, so `createUploadTicket()` can fail for transport reasons. See [Non-S3 providers](https://github.com/nitin-1926/UpLifty/blob/main/docs/providers.md#non-s3-providers).

**`SupabaseStorage` is verified end-to-end against a real `supabase/storage-api` 1.106.1** — mint, redeem, byte-for-byte read-back, signed transform URL, delete. Doing so found three defects that its stubbed tests could not: sending `content-type` on the signing request drew a `415` from Fastify before the route ran and would have failed every upload; a bad key reported `code: 'upload'` because Supabase wraps auth failures in a wire-level `400`; and `deleteObject()` threw for an already-deleted object for the same reason. All three are fixed, and the real response envelopes are now regression tests.

**`CloudflareImages` has not been run against a live Cloudflare account.** It was built from Cloudflare's documented contract, and its `multipart/form-data` encoding of the mint request is the specific thing their docs are self-contradictory about. Treat the first integration as a test.

There is no 2.0.2 release. Its fixes were prepared as one and are published here instead; the three `Fixed` entries above are that work.

**A 2.0.x browser client cannot redeem a `POST` ticket.** `fields`, `fileField` and the `FormData` body arrived in 2.1.0, and an older client would send the raw bytes with a `POST` and no boundary. If your server mints Cloudflare Images tickets, the browser half must be 2.1.0 or newer. Mixing an older client with a newer server is safe for every other provider, since their tickets are unchanged `PUT`s.

## [2.0.1] - 2026-07-27

### Fixed

- **Minimum Node is now 20, and `engines` says so.** 2.0.0 declared `>=18.0.0`, which was never true: `uplifty/server` needs `globalThis.crypto`, and Node 18 keeps it behind `--experimental-global-webcrypto` — it was only unflagged in Node 19. Installing 2.0.0 on Node 18 succeeded and then threw `crypto.randomUUID is unavailable` on the first `createUploadTicket()` call. Node 18 reached end-of-life in April 2025. The "requires Node 18+" text in the error messages and docs was wrong for the same reason and now reads Node 20+.
- CI now runs on Node 20, 22 and 24. The Node 18 job had been failing 36 of 121 tests, which is what surfaced this.

## [2.0.0] - 2026-07-27

Complete redesign. 2.0 shares no API with 1.x — see [MIGRATION.md](./MIGRATION.md).

### Security

- **1.x required AWS credentials in browser code, exposing them to every visitor.** The architecture is inverted in 2.0: secrets stay on the server, which mints short-lived presigned tickets. Anyone who shipped a 1.x integration should rotate their IAM access key. All `1.x` releases will be deprecated on npm when 2.0.0 publishes.
- Upload constraints are now enforced at the storage provider rather than on trust. `content-type` and `content-length` are bound into the signature, so a ticket issued for a 2 MB PNG cannot be redeemed for a 5 GB binary.
- Object keys are validated against path traversal, empty segments, control characters and the 1024-byte S3 limit.

### Added

- `uplifty/server` — presigned ticket minting. `S3` plus presets for Cloudflare R2, DigitalOcean Spaces, MinIO, Backblaze B2, Wasabi, Tigris and Supabase Storage.
- `uplifty` — zero-dependency browser client, 3.9 kB gzipped, with byte-accurate progress, `AbortSignal` cancellation, retry with exponential backoff, and automatic ticket refresh when one expires mid-retry.
- `uplifty/react` — the `useUpload` hook the 1.x README had promised, including abort-on-unmount.
- The `UploadTicket` contract: a transport-neutral description of one upload, so the browser never learns which provider it is talking to.
- Hand-rolled AWS SigV4 signer built on WebCrypto, verified against AWS's published presigned-URL test vector and cross-checked against `node:crypto`.
- `createDownloadUrl()` for reading from private buckets, and `deleteObject()`.
- `UpliftyError` with stable machine-readable codes: `aborted`, `validation`, `ticket`, `upload`, `expired`, `config`.
- CJS builds alongside ESM, and subpath exports so the server half can never be bundled into client code.
- 121 tests, plus CI on Node 18/20/22.

### Changed

- `upload()` now takes a single `File`; `uploadAll()` takes an array. 1.x's `upload()` took an array while its documentation described a single file.
- Progress events are `{ loaded, total, percent }`. Status and errors are no longer folded into them.
- Results are `{ key, url, fileName, size, contentType, etag }`. `fileId` is replaced by `key`; `mimeType` is now `contentType`.
- `maxConcurrentUploads` — declared but never used in 1.x — is now `concurrency`, and actually bounds parallelism.
- Minimum Node version raised from 14 to 18, for global WebCrypto and `fetch`.

### Fixed

- Generated object keys now include a UUID. In 1.x two users uploading `photo.jpg` silently overwrote each other.
- Progress callbacks are no longer deferred through `setTimeout`, which could deliver a progress event after completion.
- `getPresignedUrl()` was declared on the provider interface in 1.x but never implemented, and `@aws-sdk/s3-request-presigner` was a dependency that was never imported.
- `tsconfig` declared no DOM lib while the entire API was built on `File`.

### Removed

- All `@aws-sdk/*` dependencies. The package now has zero runtime dependencies.
- `StorageType` enum, `FolderPath` enum and MIME-based automatic folder routing.
- `S3StorageProvider`, `getConfig()`, and the `generateUniqueId` / `getDestinationFolder` / `getFileExtension` helpers.

## [1.0.0] - 2025-11-15

Deprecated. See the security note above.

[2.0.1]: https://github.com/nitin-1926/UpLifty/releases/tag/v2.0.1
[2.0.0]: https://github.com/nitin-1926/UpLifty/releases/tag/v2.0.0
