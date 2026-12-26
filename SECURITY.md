# Security Policy

## Supported versions

| Version | Supported                 |
| ------- | ------------------------- |
| 2.x     | ✅                        |
| 0.1.x   | ❌ Unsupported — see below |
| 1.x     | ❌ Unsupported — see below |

## 1.x is unsafe by design

Uplifty 1.x required AWS credentials to be passed to a class constructed in browser code, which placed them in the public JavaScript bundle. There is no patch for this; the design was wrong. Every 0.x and 1.x version is deprecated on npm.

**If you shipped a 1.x integration:**

1. Rotate the IAM access key immediately.
2. Review CloudTrail for `PutObject`, `DeleteObject` and `ListBucket` activity you cannot account for.
3. Audit the bucket for unexpected objects and your bill for unexpected transfer.
4. Upgrade following [MIGRATION.md](./MIGRATION.md).

## Reporting a vulnerability

**Do not open a public issue.**

Use [GitHub's private vulnerability reporting](https://github.com/nitin-1926/UpLifty/security/advisories/new) — it goes only to the maintainers.

Please include: affected version, a description of the impact, and steps to reproduce or a proof of concept.

**What to expect:** acknowledgement within 72 hours, an assessment within 7 days, and a fix released as fast as severity warrants. You will be credited in the advisory unless you prefer otherwise.

## Threat model

Understanding what Uplifty does and does not protect makes reports more useful.

### What the library guarantees

- **Credentials stay server-side.** `uplifty/server` is a separate entry point with no path from the browser bundle. The browser client has no credential handling at all.
- **Tickets are narrowly scoped.** A ticket from `S3` or any of its presets is bound to one object key, one content type, one exact byte length, and a short expiry. `content-type` and `content-length` are part of the signature, so a ticket for a 2 MB PNG cannot be redeemed for anything else. Enforcement happens at the storage provider. **This does not hold for `CloudflareImages` and `SupabaseStorage`**, whose APIs cannot bind either value: there the limits are checked when the ticket is minted, and the provider's own bucket limits are the real ceiling.
- **A ticket is not single-use.** Until it expires, whoever holds it can write that one key again, with different bytes of the same type and length. If you validate an object and then rely on it, pin the version you validated (its ETag) when you copy or serve it. Cloudflare Images tickets are the exception: any attempt spends them.
- **Generated keys cannot escape their prefix.** Path traversal, empty segments, control characters and oversized keys are rejected before signing, and an explicit `key` must start with the configured prefix. Never build a key, prefix or `expiresIn` out of unvalidated client input — pass the fields through explicitly rather than spreading a request body.
- **Generated keys do not collide.** Every generated key carries a UUID, so one user cannot overwrite another's object by uploading the same filename.

### Two sharp edges worth knowing

- **`image/*` includes `image/svg+xml`.** SVG is a script-bearing format. If the bucket is publicly readable and served from an origin that shares cookies or CORS trust with your app, an uploaded SVG is stored XSS. Enumerate raster types (`image/png`, `image/jpeg`, `image/webp`) instead of the wildcard, serve user content from a separate origin, or have your CDN add `Content-Disposition: attachment`.
- **Never spread a request body into `createUploadTicket`.** `key`, `prefix`, `expiresIn` and `metadata` are all trusted inputs. TypeScript annotations are erased at runtime, so `createUploadTicket({ ...body, prefix })` lets a client name any key inside that prefix, extend the ticket to seven days, and write metadata you never approved. List the three fields you actually want explicitly. An explicit `key` must start with the prefix, but that guard only helps when *you* set the prefix.
- **Do not trust a key the browser reports back.** After an upload your client tells you which key it used. Check that it starts with that user's prefix before saving it, or one user can attach another's object to their own account and read it through your download route.

### What is your responsibility

- **Authorising ticket requests.** Uplifty does not know who your users are. A ticket endpoint without an auth check is an open upload endpoint for the internet.
- **Scoping keys per user.** Pass a per-user `prefix`. Without one, a user who can guess a key can request a ticket that overwrites it.
- **Bucket policy and CORS.** Restrict `AllowedOrigins` to your own origins. Do not make a bucket public unless the content is genuinely public.
- **Trusting file contents.** The declared content type is what the client claimed. The signature makes it consistent, not honest. Scan or verify server-side if it matters.
- **Server-side quotas.** A signed ticket per request means an authenticated user can request many. Rate-limit your endpoint.

### Explicitly not security boundaries

`maxSize` and `allowedContentTypes` on the **browser** `Uplifty` client are UX conveniences that give users an instant error. They are trivially bypassed. The equivalent options on the **server** `S3` instance are the real controls. Reports that these client-side options can be bypassed are working as documented.
