# Contributing to Uplifty

Thanks for helping out. This is a small, deliberately minimal library — the bar for adding surface area is high, and the bar for adding a dependency is higher.

## Getting started

```bash
git clone https://github.com/nitin-1926/UpLifty.git
cd UpLifty
npm install
npm run check   # typecheck + lint + tests
```

Requires Node 18+.

| Command                 | Purpose                    |
| ----------------------- | -------------------------- |
| `npm test`              | Run the suite once         |
| `npm run test:watch`    | Watch mode                 |
| `npm run test:coverage` | Coverage report            |
| `npm run typecheck`     | `tsc --noEmit`             |
| `npm run lint`          | ESLint                     |
| `npm run format`        | Prettier                   |
| `npm run build`         | Build to `dist/` with tsup |
| `npm run check`         | Everything CI runs         |

## Project shape

```
src/
├── types.ts          UploadTicket contract — shared by both halves
├── errors.ts         UpliftyError and its stable codes
├── mime.ts           Content-type guessing
├── client/           Browser half. Zero dependencies. Never imports server/
│   ├── index.ts      Uplifty class: tickets, retry, concurrency
│   └── redeem.ts     XHR upload with progress and abort
├── server/           Server half. Holds credentials. Never imported by client/
│   ├── sigv4.ts      AWS SigV4 presigning via WebCrypto
│   ├── s3.ts         S3 provider
│   ├── presets.ts    Per-vendor configuration
│   └── keys.ts       Key generation and validation
├── react/            useUpload hook. react is an optional peer dependency
└── __tests__/
```

**The one rule that matters:** nothing in `src/client/` or `src/react/` may import from `src/server/`. That separation is what keeps credentials out of browser bundles, and CI checks the built output for it.

## Adding a storage provider

### S3-compatible (R2, Spaces, MinIO, Backblaze, …)

Usually about ten lines. Add a preset to `src/server/presets.ts`:

```ts
/**
 * Vendor name, with anything a user would otherwise have to look up.
 *
 * @param region - Whatever shape this vendor uses, with an example.
 */
export const Vendor = (options: PresetOptions & { region: string }): S3 =>
	new S3({
		...options,
		region: options.region,
		endpoint: `https://s3.${options.region}.vendor.com`,
		// forcePathStyle: true — only if the vendor lacks wildcard DNS
	});
```

Then add a test to `src/__tests__/s3.test.ts` asserting the resolved host and path, export it from `src/server/index.ts`, and add a line to the README provider list.

### Not S3-compatible (GCS, Azure, Cloudflare Images, …)

More involved, and each has an open issue with the research already done. The contract to satisfy is `UploadTicket` in `src/types.ts` — if you can express the upload as a method, a URL, headers and optional form fields, the existing browser client will redeem it with no changes. **Do not modify the browser client to special-case a provider.** If a provider genuinely cannot be expressed in the ticket shape, that is a design discussion for the issue, not a patch.

New providers must not add a runtime dependency. Signing is HMAC or RSA over a canonical string, and WebCrypto does both.

## Testing

Every behavioural change needs a test. Some guidance specific to this codebase:

- **Crypto is tested against external vectors, never against itself.** `sigv4.test.ts` asserts AWS's published signature and cross-checks key derivation against `node:crypto`. A test that captures whatever the implementation currently produces proves nothing. If you touch the signer, the AWS vector must still pass.
- **Client tests use a fake `XMLHttpRequest`**, since the point is progress, abort and retry behaviour rather than network plumbing.
- **Test the boundary, not the happy path only.** Validation, traversal attempts, expiry and abort are where the bugs live.

## Style

Prettier and ESLint are configured; run `npm run format` before pushing. Beyond that:

- Comments explain **why**, not what. If a comment restates the code, delete it.
- Public API gets TSDoc. Include the units — seconds or milliseconds, bytes or kilobytes.
- No `any`. No `console`.
- Prefer deleting code over adding an option.

## Pull requests

1. Branch from `main`.
2. Make the change, with tests.
3. `npm run check` must pass.
4. Add a `CHANGELOG.md` entry under an `## [Unreleased]` heading.
5. Open the PR and describe what changed and why. Link the issue if there is one.

Small, focused PRs get reviewed quickly. A PR that reformats half the repo alongside a one-line fix does not.

## Reporting bugs

Open an [issue](https://github.com/nitin-1926/UpLifty/issues/new/choose) with your Uplifty version, runtime, storage provider, a minimal reproduction, and what you expected versus what happened.

**Never paste real credentials, presigned URLs or bucket names into an issue.** A presigned URL is a working credential until it expires.

Security vulnerabilities go through [SECURITY.md](../SECURITY.md), not the issue tracker.
