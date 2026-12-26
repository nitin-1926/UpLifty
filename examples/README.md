# Examples

Each example is self-contained and shows the same two-part flow: a server route that mints tickets, and a client that redeems them.

| Example                 | What it shows                                                                                                                      |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| [`vanilla/`](./vanilla) | No framework, no build step. Node's built-in HTTP server and a plain HTML page. Start here to see the whole flow in one file each. |
| [`express/`](./express) | Express route handler, with per-user key prefixes and auth placement.                                                              |
| [`nextjs/`](./nextjs)   | App Router route handler plus a client component using the React hook.                                                             |

## Before running any of them

1. Create a bucket.
2. Add a CORS rule allowing your origin:

```json
[
	{
		"AllowedOrigins": ["http://localhost:3000"],
		"AllowedMethods": ["PUT", "GET"],
		"AllowedHeaders": ["content-type"],
		"ExposeHeaders": ["ETag"],
		"MaxAgeSeconds": 3000
	}
]
```

3. Export credentials:

```bash
export AWS_ACCESS_KEY_ID=...
export AWS_SECRET_ACCESS_KEY=...
export S3_BUCKET=my-bucket
export S3_REGION=us-east-1
```

Use an IAM user scoped to `s3:PutObject` on that one bucket, plus `s3:GetObject` for the Express example's download route. Do not use a root key.
