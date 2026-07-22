# Providers

Eight S3-compatible backends, one signer. Every preset returns a plain `S3` instance — there is no per-vendor behaviour, only per-vendor configuration, so anything documented for `S3` works for all of them.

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
- Buckets are private by default. For public reads, attach a custom domain in bucket settings and pass it as `publicUrl`. The `*.r2.dev` development URL is rate-limited and not for production.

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
