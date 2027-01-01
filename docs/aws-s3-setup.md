# Connecting an AWS S3 bucket

Everything you need to take Uplifty from `npm install` to a file landing in your own bucket. Budget about ten minutes.

## What you need

Four values, which become the `S3` constructor arguments:

| Value                   | Example                                    | Where it comes from                       |
| ----------------------- | ------------------------------------------ | ----------------------------------------- |
| `region`                | `us-east-1`                                | Chosen when you create the bucket         |
| `bucket`                | `my-app-uploads`                           | Chosen when you create the bucket         |
| `accessKeyId`           | `AKIA…`                                    | An IAM user's access key                  |
| `secretAccessKey`       | `wJalrXUt…`                                | Shown **once**, when the key is created   |

And two pieces of bucket configuration:

- A **CORS rule**, so the browser is allowed to PUT to the bucket at all.
- An **IAM policy**, so the access key is allowed to write — and nothing else.

The four steps below produce exactly those.

```mermaid
flowchart LR
    A["1. Create<br/>the bucket"] --> B["2. Apply<br/>CORS"] --> C["3. Create an IAM<br/>user + policy"] --> D["4. Wire up<br/>the env vars"] --> E["✅ Upload"]
```

---

## Step 1 — Create the bucket

Console → **S3** → **Create bucket**.

- **Bucket name**: globally unique across all of AWS. `my-app-uploads` is likely taken; `acme-prod-uploads-8f21` is not.
- **Region**: pick the one closest to your users. Note the slug (`us-east-1`, `eu-west-2`, `ap-south-1`) — you need it verbatim.
- **Block Public Access**: **leave all four boxes checked.** Uplifty does not need public access to write, and you should not open a bucket to the world by default. If you later want files publicly readable, see [Making files publicly readable](#making-files-publicly-readable) — there is a better way than unblocking.

Or with the AWS CLI:

```bash
aws s3api create-bucket \
  --bucket acme-prod-uploads-8f21 \
  --region us-east-1
```

> Outside `us-east-1` you must also pass `--create-bucket-configuration LocationConstraint=<region>`. This is a long-standing AWS quirk, not a mistake in the command.

## Step 2 — Apply a CORS rule

Without this every upload fails with a network error and no useful message, because the browser blocks the request before it leaves. This is the single most common reason a first integration does not work.

Console → your bucket → **Permissions** → **Cross-origin resource sharing (CORS)** → **Edit**:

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

Or via the CLI:

```bash
aws s3api put-bucket-cors --bucket acme-prod-uploads-8f21 --cors-configuration '{
  "CORSRules": [{
    "AllowedOrigins": ["https://your-app.com", "http://localhost:3000"],
    "AllowedMethods": ["PUT", "GET"],
    "AllowedHeaders": ["content-type"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3000
  }]
}'
```

Line by line:

- **`AllowedOrigins`** — every origin your app is served from. Include `http://localhost:3000` for local development; it is a separate origin from production and needs listing explicitly. Do not use `"*"` in production: it lets any website on the internet redeem a ticket your server minted.
- **`AllowedMethods`** — `PUT` for uploads. `GET` only if you read objects back from the browser.
- **`AllowedHeaders`** — Uplifty signs `content-type`, so the browser must be permitted to send it. `content-length` is signed too, but it is a forbidden header name that the browser sets itself and never lists in a preflight, so it does not belong here. **If you pass `metadata` to `createUploadTicket`, every key must also be listed here** as `x-amz-meta-<key>`, or the upload is blocked. This trips people up because the server-side code looks correct.
- **`ExposeHeaders: ["ETag"]`** — without it the upload still succeeds, but `result.etag` comes back `undefined`. The browser hides response headers unless they are explicitly exposed.

### Optional object headers

Choose object headers on your server, not from an untrusted request body. For example, to serve a PDF as a private download:

```ts
const ticket = await storage.createUploadTicket({
	fileName: 'report.pdf',
	contentType: 'application/pdf',
	size: 1024,
	headers: { cacheControl: 'private, no-store', contentDisposition: 'attachment' },
});
```

Replace `AllowedHeaders` in the rule above with `["content-type", "cache-control", "content-disposition"]`. Include any headers set via `defaultHeaders` and any metadata too. Otherwise the browser can block the PUT at preflight. The client sends `ticket.headers` as signed; do not drop or change them.

These are [named options](api.md#s3-object-headers), not a general header passthrough. There is no `acl` option: a canned ACL such as `public-read` could expose an object intended to be private. Manage access through bucket policy instead.

## Step 3 — Create an IAM user with a least-privilege policy

Uplifty needs credentials that can write objects to one bucket. Not read your other buckets, not delete your infrastructure. Scope them tightly — a leaked key that can only write to `uploads/` inside one bucket is an incident you can recover from.

**Console → IAM → Policies → Create policy → JSON:**

```json
{
	"Version": "2012-10-17",
	"Statement": [
		{
			"Sid": "UpliftyDirectUploads",
			"Effect": "Allow",
			"Action": ["s3:PutObject", "s3:GetObject", "s3:DeleteObject"],
			"Resource": "arn:aws:s3:::acme-prod-uploads-8f21/*"
		}
	]
}
```

Trim it to what you actually call:

| Action           | Needed for                                                              | Drop it if…                                    |
| ---------------- | ----------------------------------------------------------------------- | ---------------------------------------------- |
| `s3:PutObject`   | `createUploadTicket` — the upload itself                                | never (this is the whole point)                |
| `s3:GetObject`   | `createDownloadUrl` — presigned reads from a private bucket             | your files are public or you never read them   |
| `s3:DeleteObject`| `deleteObject`                                                          | you never delete from application code         |

Note the `/*` on the resource ARN: it grants access to **objects inside** the bucket, not to the bucket itself. You can tighten further to a prefix — `arn:aws:s3:::acme-prod-uploads-8f21/users/*` — if all your keys share one. Match it to the prefix you actually pass: a per-ticket `prefix` replaces the instance one rather than nesting under it.

**Then create the user:** IAM → **Users** → **Create user** → attach the policy above → **Security credentials** → **Create access key** → choose **Application running outside AWS**.

You get an **Access key ID** and a **Secret access key**. The secret is shown exactly once. Copy it now.

> **If your app already runs on AWS** (EC2, ECS, Lambda, App Runner), prefer an IAM **role** over a user. Uplifty accepts `sessionToken` for temporary role credentials, so you can feed it whatever the SDK's credential provider resolves and never store a long-lived secret at all. See [Using IAM roles](#using-iam-roles-instead-of-access-keys) below.

## Step 4 — Wire it up

Put the credentials in environment variables. Never in source, never in anything prefixed `NEXT_PUBLIC_`, `VITE_`, or `REACT_APP_` — those are compiled into the browser bundle, which is precisely the failure this library exists to prevent.

```bash
# .env.local  — and make sure .env* is in .gitignore
AWS_ACCESS_KEY_ID=AKIA...
AWS_SECRET_ACCESS_KEY=wJalrXUt...
AWS_REGION=us-east-1
S3_BUCKET=acme-prod-uploads-8f21
```

```ts
// app/api/upload/route.ts
import { S3 } from 'uplifty/server';

const storage = new S3({
	accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
	secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
	region: process.env.AWS_REGION!,
	bucket: process.env.S3_BUCKET!,

	maxSize: 10 * 1024 * 1024,
	// `image/*` also admits image/svg+xml, which can carry script. On a
	// publicly readable bucket, enumerate raster types instead.
	allowedContentTypes: ['image/png', 'image/jpeg', 'image/webp', 'application/pdf'],
	expiresIn: 900,
});

export async function POST(request: Request) {
	const session = await auth();
	if (!session) return new Response('Unauthorized', { status: 401 });

	const { fileName, contentType, size } = await request.json();

	const ticket = await storage.createUploadTicket({
		fileName,
		contentType,
		size,
		// Namespacing by user turns "can this user upload?" into a key-layout
		// question, and makes per-user cleanup a prefix delete.
		prefix: `users/${session.userId}/`,
	});

	return Response.json(ticket);
}
```

```ts
// anywhere in the browser
import { Uplifty } from 'uplifty';

const uplifty = new Uplifty({ getTicket: '/api/upload' });
const result = await uplifty.upload(file, {
	onProgress: ({ percent }) => console.log(`${percent}%`),
});
// result.key   → "users/42/a1b2c3d4-photo.png"
// result.url   → the object URL
// result.etag  → S3's content hash
```

Store `result.key` in your database. It is the durable handle; URLs are derived from it and may change if you move to a CDN later.

---

## Verify it works

Before wiring up UI, confirm the credentials and CORS are right with a five-line script:

```ts
// scripts/verify-s3.mts  —  run with: npx tsx scripts/verify-s3.mts
import { S3 } from 'uplifty/server';

const storage = new S3({
	accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
	secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
	region: process.env.AWS_REGION!,
	bucket: process.env.S3_BUCKET!,
});

const body = 'hello from uplifty';
const ticket = await storage.createUploadTicket({
	fileName: 'verify.txt',
	contentType: 'text/plain',
	size: body.length,
});

const response = await fetch(ticket.url, {
	method: 'PUT',
	headers: { ...ticket.headers, 'content-length': String(body.length) },
	body,
});

console.log(response.ok ? `✅ uploaded ${ticket.key}` : `❌ ${response.status}`);
if (!response.ok) console.log(await response.text());
else await storage.deleteObject(ticket.key); // needs s3:DeleteObject
```

A `403` here means the IAM policy is wrong (the request reached S3 and was refused). A network error from the *browser* but success from this script means CORS is wrong — this script is not subject to CORS, which is exactly what makes it a useful bisection.

---

## Making files publicly readable

Two options, and the second is better.

**Option A — a public bucket policy.** Fine for genuinely public assets. Requires unchecking "Block all public access", then:

```json
{
	"Version": "2012-10-17",
	"Statement": [
		{
			"Effect": "Allow",
			"Principal": "*",
			"Action": "s3:GetObject",
			"Resource": "arn:aws:s3:::acme-prod-uploads-8f21/public/*"
		}
	]
}
```

Note the `public/*` prefix — publish one prefix, not the whole bucket, so a mis-scoped key cannot accidentally expose private files.

**Option B — CloudFront in front of a private bucket.** Keeps every public-access block on, serves from edge locations, and lets you swap the origin later without changing a single stored URL. Point `publicUrl` at the distribution:

```ts
const storage = new S3({
	/* … */
	publicUrl: 'https://cdn.your-app.com',
});
// result.url → https://cdn.your-app.com/users/42/a1b2c3d4-photo.png
```

**For private files, do neither.** Keep the bucket closed and mint short-lived read URLs on demand:

```ts
const url = await storage.createDownloadUrl(key, 300); // valid 5 minutes
```

## Using IAM roles instead of access keys

If your server already runs on AWS, long-lived keys are avoidable. Resolve temporary credentials however your platform provides them and pass all three values:

```ts
import { fromNodeProviderChain } from '@aws-sdk/credential-providers';
import { S3 } from 'uplifty/server';

const credentials = await fromNodeProviderChain()();

const storage = new S3({
	accessKeyId: credentials.accessKeyId,
	secretAccessKey: credentials.secretAccessKey,
	sessionToken: credentials.sessionToken, // ← required for temporary credentials
	region: 'us-east-1',
	bucket: 'acme-prod-uploads-8f21',
});
```

Temporary credentials expire, typically within the hour. Construct the `S3` instance per request, or refresh it on a timer — a module-level instance built once at boot will start returning 403s when the session token lapses.

## Cost and lifecycle

Direct upload means you pay S3 for storage and requests, and nothing for bandwidth into S3 (ingress is free). Two settings worth applying on day one:

**Expire incomplete leftovers and old files** — Console → bucket → **Management** → **Lifecycle rules**:

```json
{
	"Rules": [
		{
			"ID": "expire-temp-uploads",
			"Status": "Enabled",
			"Filter": { "Prefix": "tmp/" },
			"Expiration": { "Days": 1 }
		}
	]
}
```

Uploading to `tmp/` first and copying to a permanent prefix once your server has validated the file means abandoned uploads clean themselves up. Copy with `CopySourceIfMatch` set to the ETag you validated: the ticket works until it expires, so the staged object can change after your check.

**Enable versioning** if overwrites would be destructive. Uplifty generates collision-free keys by default, so accidental overwrites are unlikely — but explicit `key` values are your responsibility.

---

## Common failures

| Symptom                                                        | Cause                                                                                                   |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Network error in the browser, works from a script               | CORS rule missing, or your origin is not in `AllowedOrigins`                                             |
| `403 SignatureDoesNotMatch`                                     | The client changed something after signing — usually a `content-type` differing from the declared one    |
| `403 AccessDenied`                                              | IAM policy lacks `s3:PutObject`, or the resource ARN is missing its `/*`                                 |
| Network error only when `metadata` is set                       | `metadata` keys are not in the CORS `AllowedHeaders` as `x-amz-meta-<key>`                               |
| Upload succeeds, `result.etag` is `undefined`                   | `ExposeHeaders: ["ETag"]` missing from the CORS rule                                                     |
| `403` only for uploads that took a while                        | Ticket expired mid-upload — raise `expiresIn` for large files                                            |
| Everything 403s after roughly an hour                           | Temporary role credentials expired; construct `S3` per request                                           |

More in [troubleshooting.md](troubleshooting.md).

## Next

- [Providers](providers.md) — the same setup for R2, Supabase, MinIO and the rest
- [API reference](api.md) — every option on `S3` and `Uplifty`
- [Recipes](recipes.md) — multi-file, drag-and-drop, private files, post-processing
