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
