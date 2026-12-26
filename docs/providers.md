# Providers

Eight S3-compatible backends on one signer, plus [two that are not](#non-s3-providers). Every preset returns a plain `S3` instance — there is no per-vendor behaviour, only per-vendor configuration, so anything documented for `S3` works for all of them.

```mermaid
flowchart TB
    P["Your code:<br/>createUploadTicket()"] --> S["S3 class<br/>+ SigV4 signer"]
    S --> A["AWS S3"]
    S --> B["Cloudflare R2"]
    S --> C["DigitalOcean Spaces"]
    S --> D["MinIO / self-hosted"]
    S --> E["Backblaze B2"]
    S --> F["Wasabi"]
    S --> G["Tigris"]
    S --> H["Supabase Storage"]
```

Switching providers is a server-side configuration change. The browser half never learns which one you picked, so no client rebuild is needed.

## At a glance

| Provider              | Preset       | Credentials come from                            | Notable trait                          |
| --------------------- | ------------ | ------------------------------------------------ | -------------------------------------- |
| AWS S3                | `S3`         | IAM user or role                                 | The reference implementation           |
| Cloudflare R2         | `R2`         | R2 → Manage API Tokens                           | Zero egress fees                       |
| DigitalOcean Spaces   | `Spaces`     | API → Spaces Keys                                | CDN included                           |
| MinIO / self-hosted   | `MinIO`      | Your own server                                  | Runs locally, ideal for tests          |
| Backblaze B2          | `Backblaze`  | App Keys                                         | Cheapest storage                       |
| Wasabi                | `Wasabi`     | Access Keys                                      | Flat pricing, no egress fees           |
| Tigris (Fly.io)       | `Tigris`     | `fly storage create`                             | Globally distributed                   |
| Supabase Storage      | `Supabase`   | Project Settings → Storage → S3 access keys      | Sits beside your Postgres              |

Two providers are reached through their own API rather than an S3-compatible one, so they are classes rather than presets, and they are weaker in one specific way. Read [Non-S3 providers](#non-s3-providers) before picking either.

| Provider             | Class              | Credentials come from                   | Why you would |
| -------------------- | ------------------ | --------------------------------------- | ------------- |
| Cloudflare Images    | `CloudflareImages` | API token with Images Write             | Transforms and variants built in |
| Supabase (native)    | `SupabaseStorage`  | Project Settings → API → service_role   | RLS per request, image transforms |

---

## AWS S3

```ts
import { S3 } from 'uplifty/server';

const storage = new S3({
	accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
	secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
	region: 'us-east-1',
	bucket: 'my-app-uploads',
});
```

Full walkthrough — bucket, IAM policy, CORS, verification — in **[aws-s3-setup.md](aws-s3-setup.md)**.

---

## Cloudflare R2

Zero egress fees, which makes it the obvious choice for anything served back to users often.

```ts
import { R2 } from 'uplifty/server';

const storage = R2({
	accountId: process.env.CF_ACCOUNT_ID!,
	accessKeyId: process.env.R2_ACCESS_KEY_ID!,
	secretAccessKey: process.env.R2_SECRET_ACCESS_KEY!,
	bucket: 'uploads',
	publicUrl: 'https://cdn.your-app.com', // optional: a custom domain on the bucket
});
```

**Getting credentials:** Cloudflare dashboard → **R2** → **Manage R2 API Tokens** → **Create API token** → Object Read & Write, scoped to one bucket. Your account ID is in the R2 sidebar.

**CORS:** R2 → your bucket → **Settings** → **CORS Policy**:

```json
[
	{
		"AllowedOrigins": ["https://your-app.com", "http://localhost:3000"],
		"AllowedMethods": ["PUT", "GET"],
		"AllowedHeaders": ["content-type"],
		"ExposeHeaders": ["ETag"],
		"MaxAgeSeconds": 3000
	}
]
```

**Notes**

- Region is always `auto` — the preset sets it; do not override it.
- R2 requires path-style addressing. The preset handles this.
- Buckets are private by default. For public reads, attach a custom domain in bucket settings and pass it as `publicUrl`; without one, tickets carry no `publicUrl`, because the API endpoint never serves the public. The `*.r2.dev` development URL is rate-limited and not for production.

---

## DigitalOcean Spaces

```ts
import { Spaces } from 'uplifty/server';

const storage = Spaces({
	accessKeyId: process.env.DO_SPACES_KEY!,
	secretAccessKey: process.env.DO_SPACES_SECRET!,
	region: 'nyc3',
	bucket: 'my-space',
});
```

**Credentials:** DigitalOcean → **API** → **Spaces Keys** → **Generate New Key**.

**CORS:** Space → **Settings** → **CORS Configurations**. Add your origin, allow `PUT` and `GET`, and add `content-type` plus `content-length` to allowed headers.

**Notes**

- `region` is the datacentre slug: `nyc3`, `sfo3`, `ams3`, `sgp1`, `fra1`, `syd1`.
- `publicUrl` defaults to `https://<bucket>.<region>.digitaloceanspaces.com`. If you enabled the Spaces CDN, override it with the CDN endpoint or your custom domain.

---

## MinIO and other self-hosted servers

The one you want for local development and integration tests: no cloud account, no credit card, and it runs in a container.

```ts
import { MinIO } from 'uplifty/server';

const storage = MinIO({
	endpoint: 'http://localhost:9000',
	accessKeyId: 'minioadmin',
	secretAccessKey: 'minioadmin',
	bucket: 'uploads',
});
```

**Run one locally:**

```bash
docker run -p 9000:9000 -p 9001:9001 \
  -e MINIO_ROOT_USER=minioadmin \
  -e MINIO_ROOT_PASSWORD=minioadmin \
  minio/minio server /data --console-address ":9001"
```

Console at `http://localhost:9001`. Create a bucket named `uploads`, then set a CORS rule allowing your dev origin.

**Notes**

- Path-style addressing is forced, since self-hosted deployments rarely have wildcard DNS.
- `region` defaults to `us-east-1`; MinIO does not care unless you configured it to.
- Works the same for Ceph RadosGW, Garage, SeaweedFS, and anything else speaking the S3 API.

---

## Backblaze B2

Cheapest storage per gigabyte by a wide margin.

```ts
import { Backblaze } from 'uplifty/server';

const storage = Backblaze({
	accessKeyId: process.env.B2_KEY_ID!,
	secretAccessKey: process.env.B2_APPLICATION_KEY!,
	region: 'us-west-004',
	bucket: 'my-bucket',
});
```

**Credentials:** Backblaze → **App Keys** → **Add a New Application Key**, scoped to one bucket. The `keyID` is your `accessKeyId`; the `applicationKey` is your `secretAccessKey` and is shown once.

**Region:** the number matters — read it off your bucket's S3 endpoint (`s3.us-west-004.backblazeb2.com` → `us-west-004`).

**CORS:** configured per bucket under **Bucket Settings** → **CORS Rules**.

---

## Wasabi

Flat pricing, no egress or request fees.

```ts
import { Wasabi } from 'uplifty/server';

const storage = Wasabi({
	accessKeyId: process.env.WASABI_KEY!,
	secretAccessKey: process.env.WASABI_SECRET!,
	region: 'us-east-1',
	bucket: 'my-bucket',
});
```

**Credentials:** Wasabi console → **Access Keys** → **Create New Access Key**.

**Note:** Wasabi bills a 90-day minimum retention per object. Workflows that upload and delete frequently will be charged for storage you are no longer using.

---

## Tigris (Fly.io)

Globally distributed object storage with automatic edge caching.

```ts
import { Tigris } from 'uplifty/server';

const storage = Tigris({
	accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
	secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
	bucket: 'my-bucket',
});
```

**Credentials:** `fly storage create` provisions a bucket and sets `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, and `BUCKET_NAME` as secrets on your Fly app.

**Note:** region is always `auto`; the preset sets it.

---

## Supabase Storage

Uses Supabase's S3-compatible endpoint, so it works with the same signer as everything else.

```ts
import { Supabase } from 'uplifty/server';

const storage = Supabase({
	projectRef: 'abcdefghijklmnop', // the subdomain of your Supabase URL
	region: 'us-east-1', // your project's region
	accessKeyId: process.env.SUPABASE_S3_ACCESS_KEY_ID!,
	secretAccessKey: process.env.SUPABASE_S3_SECRET_ACCESS_KEY!,
	bucket: 'avatars',
});
```

**Credentials:** Project Settings → **Storage** → **S3 access keys** → **New access key**.

> ⚠️ These are **not** your `anon` key and **not** your `service_role` JWT. Supabase's S3 access keys are a separate credential pair, created specifically for the S3 endpoint. Passing a JWT here produces a signature error that does not explain itself.

**Notes**

- `projectRef` is the subdomain: for `https://abcdefghijklmnop.supabase.co`, it is `abcdefghijklmnop`.
- `region` must match the project's region, visible in Project Settings → General.
- `publicUrl` defaults to the public object URL for the bucket. That only resolves if the bucket is marked public; for private buckets use `createDownloadUrl()` instead.
- Row Level Security policies on `storage.objects` do **not** apply to the S3 endpoint — it authenticates with the access key, not a user JWT. Your ticket endpoint is where per-user authorisation happens. This is the most important difference from the `supabase-js` storage client, and getting it wrong means every authenticated user can request a ticket for any path. Namespace by user with `prefix`.

---

## Non-S3 providers

Everything above signs a request locally with SigV4 and binds `content-type` and `content-length` into the signature. That is the property that makes a ticket safe to hand to a browser: a ticket issued for a 2 MB PNG cannot be redeemed for a 5 GB binary.

The two adapters below cannot do that, because the APIs they talk to have no equivalent. Both still check `maxSize` and `allowedContentTypes` before handing out a URL, but the URL itself does not carry those limits. **Configure the provider's own limits — they become your real enforcement.**

Both also reach the network when minting a ticket, so `createUploadTicket()` can fail for transport reasons, not only validation ones.

> **Verification status differs between the two, so treat them differently.**
>
> `SupabaseStorage` has been run end-to-end against a real `supabase/storage-api` 1.106.1: mint, redeem, byte-for-byte read-back, a signed transform URL, and delete. Three defects were found that way, none of which its stubbed tests could see — see below.
>
> `CloudflareImages` has **not** been run against a live Cloudflare account. It was built from Cloudflare's documented contract and its tests stub `fetch`, which proves the request is *shaped* as intended, not that Cloudflare accepts it. Treat your first integration as a test, and expect the mint-request encoding to be the thing that needs adjusting.
>
> The S3 path is verified against a live server on every CI run.

### Cloudflare Images

A different product from R2. Cloudflare stores, transforms and serves the image; you never manage a bucket.

```ts
import { CloudflareImages } from 'uplifty/server';

const images = new CloudflareImages({
	accountId: process.env.CF_ACCOUNT_ID!,
	apiToken: process.env.CF_IMAGES_TOKEN!,
	accountHash: process.env.CF_ACCOUNT_HASH!, // for delivery URLs
	variant: 'public',
});

const ticket = await images.createUploadTicket({
	fileName: 'avatar.png',
	contentType: 'image/png',
	size: file.size,
	metadata: { userId: 'u_123' }, // never shown to end users
});
// ticket.publicUrl → https://imagedelivery.net/<hash>/<id>/public
```

The browser half is unchanged — `Uplifty` redeems this ticket like any other. It is a `multipart/form-data` POST rather than a PUT, which the client handles from the ticket.

Things that will bite:

- **The upload URL is one-shot.** Any attempt spends it, successful or not. A retry therefore mints a new ticket and lands under a **different image id**, leaving a draft record behind. Clean those up if you care.
- **`accountHash` is not your account id.** Without it, tickets carry no `publicUrl`, because a guessed delivery URL would 404.
- **Ticket lifetime is 2 minutes to 6 hours**, Cloudflare's own bounds, defaulting to 30 minutes. Outside that range `createUploadTicket()` throws rather than silently clamping, because a clamped `expiresAt` would be a lie the client then trusts.
- **Limits are Cloudflare's**: 10 MB per image, 100 megapixels, 1024 bytes of metadata, images only.
- A custom `id` cannot be made private with signed URL tokens.
- The mint request is sent as `multipart/form-data`, matching Cloudflare's primary documented example. Their API reference specifies that encoding; their guide shows `expiry` via `--data` in the same breath as `--form`, which cannot both be one request. **Unverified against the live API.**

### Supabase, native API

Prefer the `Supabase` preset above. Reach for this only for what the S3 endpoint cannot do: row-level security evaluated per request, and image transformations on signed download URLs.

```ts
import { SupabaseStorage } from 'uplifty/server';

const storage = new SupabaseStorage({
	projectRef: 'abcdefghijklmnop',
	serviceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY!, // or an sb_secret_… key
	bucket: 'media',
	prefix: 'uploads',
});

const ticket = await storage.createUploadTicket({
	fileName: 'photo.jpg',
	contentType: 'image/jpeg',
	size: file.size,
});

// Transformations, which the S3 endpoint cannot do:
const url = await storage.createDownloadUrl('uploads/photo.jpg', {
	expiresIn: 300,
	transform: { width: 400, resize: 'cover', quality: 80 },
});
```

Things that will bite:

- **The upload token binds neither type nor size.** Its payload is `{ owner, url, upsert, scope }` and nothing else. This is measured, not inferred: a ticket minted for a 10-byte `image/png` accepted 9000 bytes of `text/html` with a `200`. Set the bucket's file-size limit and allowed MIME types in the Supabase dashboard; those are what actually hold.
- **You do not choose the lifetime.** The signing route ignores a requested duration and uses the storage server's `UPLOAD_SIGNED_URL_EXPIRATION_TIME` (60 seconds by default). `createUploadTicket()` therefore takes no `expiresIn`, and reads the real expiry back out of the issued token. Keep `getTicket` cheap — the client will refetch often.
- **`serviceRoleKey` bypasses RLS entirely.** To have RLS apply, construct a per-request instance with that user's JWT in its place.
- `createDownloadUrl` *does* honour a per-request `expiresIn`. Only uploads do not.
- Supabase's published response schema for the signing route still shows the older `/object/sign/upload/...` path; the server returns `/object/upload/sign/...`. This adapter builds the URL from the token, so neither affects you.
- The signing request sends no `content-type`, because the route has no body and Fastify answers `415` for a media type it has no parser for. The bucket's allowed-MIME-types check therefore happens when the bytes arrive; use this adapter's own `allowedContentTypes` if you want it at mint time.
- **The two kinds of Supabase key travel differently.** Legacy `service_role` and user JWTs go in `Authorization: Bearer`. New `sb_secret_…` keys go in `apikey` only, because Supabase [documents](https://supabase.com/docs/guides/getting-started/api-keys) that they are not JWTs and must not be sent as a bearer token. Legacy keys are verified against self-hosted storage-api; neither kind has been run against a hosted project.
- **Supabase answers `400` for failures that are not bad requests**, putting the real status in the body as a string: `400 {"statusCode":"403",…}` for an auth failure, `400 {"statusCode":"404","code":"NoSuchKey"}` for a missing object. This adapter reads the body, so `err.status` is the status Supabase *meant* — 403 or 404, not 400 — and a bad key raises `code: 'config'` rather than looking like a server fault. A row-level-security refusal is also a 403, so when you pass a user's JWT, `config` with status 403 can mean *this user may not*, not that your setup is wrong.

## Anything else S3-compatible

If a provider speaks the S3 API, use the `S3` class directly:

```ts
import { S3 } from 'uplifty/server';

const storage = new S3({
	accessKeyId: '…',
	secretAccessKey: '…',
	region: 'us-east-1',
	bucket: 'uploads',
	endpoint: 'https://s3.example.com',
	forcePathStyle: true, // most non-AWS providers need this
});
```

`endpoint` preserves any path component, so endpoints served under a sub-path work. If a provider works with the AWS SDK's `forcePathStyle` option, it works here.

## Choosing between them

- **Files served back to users often** → R2 or Wasabi (no egress fees)
- **Already on AWS** → S3, with an IAM role rather than an access key
- **Already on Supabase** → Supabase Storage, one fewer vendor
- **Images needing resize or format conversion on delivery** → Cloudflare Images, or Supabase's native adapter
- **Per-user access rules enforced by the database** → Supabase native, with a user JWT
- **Cheapest cold storage** → Backblaze B2
- **Local development and CI** → MinIO in a container
- **Fly.io app** → Tigris

## Next

- [API reference](api.md) — every option in detail
- [Troubleshooting](troubleshooting.md) — provider-specific failure modes
