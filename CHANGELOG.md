# Changelog

All notable changes to this project are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.0.2] - 2026-12-09

Documentation only. No runtime code changed.

### Fixed

- **`uplifty/server` now explains, in the types you actually get, that a ticket is not browser-only.** Two independent reviewers read the 2.0.x source, saw `createUploadTicket()` with no `upload()` beside it, and concluded v2 had dropped v1's server-side upload. It had not: a ticket is a presigned PUT URL plus the headers it was signed with, and `fetch` on your own server can redeem one. The explanation was added to `src/server/index.ts` in 2.0.1 as an `@packageDocumentation` block — which the bundler strips, because that module is pure re-exports and the comment attaches to no declaration. It never reached `node_modules`. It now lives on the `S3` class and `createUploadTicket()`, which do survive into `dist/server/index.d.ts`, so it shows up on hover.
- **`MIGRATION.md` is now in the published tarball.** It was referenced from the README and the 2.0.0 changelog but excluded by `files`, so every link to it from inside an installed copy was dead.
- **The migration guide no longer lists symbols that never existed.** It claimed `sanitizeFileName` and `generateKey` were exported from `uplifty/server`; neither is. A migration guide that misdirects is worse than one that omits, because it turns a lookup into a search.

### Added

- `docs/server-side-uploads.md` — uploading bytes you already hold, with the `size` footgun spelled out: `content-length` is bound into the signature, so a wrong `size` fails as `SignatureDoesNotMatch` and reads like a credentials problem.
- A migration row mapping v1's server-side `.upload(file)` onto mint-and-redeem.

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
