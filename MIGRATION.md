# Migrating from Uplifty 1.x to 2.0

## Read this first

**Uplifty 1.x asked you to put your AWS access key and secret key into browser code.**

```ts
// 1.x — this shipped your credentials to every visitor
const uplifty = new Uplifty({
	type: StorageType.S3,
	s3: { accessKeyId: 'AKIA…', secretAccessKey: '…', region, bucket },
});
```

Anything passed to a constructor that runs in the browser ends up in the JavaScript bundle, which is public. If you shipped a 1.x integration to production, treat those credentials as compromised:

1. **Rotate the IAM access key now.** AWS Console → IAM → Users → Security credentials → deactivate, then delete the old key.
2. **Review CloudTrail** for `PutObject`, `DeleteObject` and `ListBucket` calls you cannot account for.
3. **Check the bucket** for unexpected objects, and your bill for unexpected transfer.
4. Then migrate using this guide.

If your 1.x usage was only ever server-side, you were not exposed — but 2.0 is still a better fit, because the whole design is now built around not needing that.

## What changed

2.0 is a redesign, not a refactor. There is no compatibility layer, because a compatibility layer would have to keep the unsafe path working.

| 1.x                                                | 2.0                                                                                    |
| -------------------------------------------------- | -------------------------------------------------------------------------------------- |
| One class, used in the browser, holding secrets    | Two halves: `uplifty/server` holds secrets, `uplifty` runs in the browser holding none |
| Bytes uploaded through the AWS SDK in the browser  | Bytes go directly to storage via a presigned URL                                       |
| `@aws-sdk/*` dependencies (~2 MB)                  | Zero dependencies (4.8 kB gzipped in the browser)                                      |
| `StorageType` enum, `S3StorageConfig`              | Provider classes and presets: `S3`, `R2`, `Spaces`, `Supabase`, …                      |
| AWS S3 only                                        | 8 S3-compatible providers                                                              |
| No cancel, no retry, unused `maxConcurrentUploads` | `AbortSignal`, retry with backoff, working concurrency limit                           |
| `getPresignedUrl()` declared but never implemented | Presigned URLs are the entire mechanism                                                |
| Same filename overwrote existing objects           | Every generated key carries a UUID                                                     |
| Node only, ESM only                                | Node 20+, Bun, Deno, Workers, Edge; ESM **and** CJS                                    |

## Step-by-step

### 1. Upgrade

```bash
npm install uplifty@^2
```

You can also drop the AWS SDK if nothing else uses it:

```bash
npm uninstall @aws-sdk/client-s3 @aws-sdk/lib-storage @aws-sdk/s3-request-presigner
```

### 2. Move your credentials to the server

Create a ticket endpoint. This is the piece 1.x did not have.

```ts
// app/api/upload/route.ts
import { S3, isUpliftyError } from 'uplifty/server';

const storage = new S3({
	accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
	secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
	region: 'us-east-1',
	bucket: 'my-bucket',
	maxSize: 10 * 1024 * 1024,
	allowedContentTypes: ['image/png', 'image/jpeg', 'image/webp'],
});

export async function POST(request: Request) {
	const session = await auth();
	if (!session) return new Response('Unauthorized', { status: 401 });

	// Name the fields. Spreading the body would let a client send its own `key`,
	// `expiresIn` or `metadata`, all of which the server trusts.
	const { fileName, contentType, size } = await request.json();

	try {
		return Response.json(
			await storage.createUploadTicket({ fileName, contentType, size, prefix: `users/${session.userId}/` }),
		);
	} catch (error) {
		if (!isUpliftyError(error) || error.code !== 'validation') throw error;
		return Response.json({ error: error.message }, { status: 400 });
	}
}
```

Make sure the credentials are in a server-only environment variable. In Next.js that means **not** prefixed with `NEXT_PUBLIC_`; in Vite, **not** prefixed with `VITE_`.

### 3. Update the browser code

```diff
- import { Uplifty, StorageType } from 'uplifty';
+ import { Uplifty } from 'uplifty';

- const uplifty = new Uplifty({
-   type: StorageType.S3,
-   s3: {
-     accessKeyId: 'AKIA…',
-     secretAccessKey: '…',
-     region: 'us-east-1',
-     bucket: 'my-bucket',
-   },
- });
+ const uplifty = new Uplifty({ getTicket: '/api/upload' });
```

### 4. Update your upload calls

`upload()` took an **array** in 1.x and returned an array, despite the docs claiming otherwise. In 2.0 `upload()` takes one file and `uploadAll()` takes many.

```diff
- const [result] = await uplifty.upload([file], {
-   onProgress: p => setProgress(p.progress),
- });
+ const result = await uplifty.upload(file, {
+   onProgress: p => setProgress(p.percent),
+ });
```

The progress object changed shape:

```diff
- { fileId, fileName, progress, status, error?, url? }
+ { loaded, total, percent }
```

Status and errors are no longer folded into progress events. A failure throws an `UpliftyError`; completion resolves with an `UploadResult`.

The result object changed too:

```diff
- { fileId, fileName, url, size, mimeType, metadata? }
+ { key, url?, fileName, size, contentType, etag? }
```

`fileId` is gone — `key` is the real identifier, and it is what you store in your database. `mimeType` is now `contentType`.

### 5. Configure CORS on your bucket

1.x uploaded through the SDK, which usually meant this was already set or not needed. Direct browser uploads always need it:

```json
[
	{
		"AllowedOrigins": ["https://yourapp.com", "http://localhost:3000"],
		"AllowedMethods": ["PUT", "GET"],
		"AllowedHeaders": ["content-type"],
		"ExposeHeaders": ["ETag"],
		"MaxAgeSeconds": 3000
	}
]
```

A `Network error during upload` with no HTTP status means this step was missed.

### 6. Replace removed APIs

| 1.x                                                                                                 | 2.0                                                                                                                                            |
| --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `StorageType` enum                                                                                  | Gone. Use the provider class or preset directly.                                                                                               |
| `FolderPath` enum, automatic MIME-based folders                                                     | Gone. Files no longer get silently sorted into `images/`, `documents/`, `videos/`. Pass `prefix` yourself.                                     |
| `uploadFile()`, `uploadMultiple()`                                                                  | Never existed in 1.x code despite being documented. Use `upload()` / `uploadAll()`.                                                            |
| `S3StorageProvider`                                                                                 | `S3` from `uplifty/server`.                                                                                                                    |
| `getConfig()`                                                                                       | Gone.                                                                                                                                          |
| `generateUniqueId`, `sanitizeFileName`, `guessMimeType`, `getFileExtension`, `getDestinationFolder` | Gone from the public surface. Key generation is internal — read `ticket.key` instead of predicting it. `guessContentType` is exported from `uplifty`. The folder-routing helper is gone. |
| Server-side `.upload(file)` — you hold the bytes                                                    | Mint a ticket and redeem it with `fetch`. Four lines, and it keeps the key generation and validation. See **[server-side uploads](https://github.com/nitin-1926/UpLifty/blob/main/docs/server-side-uploads.md)**.                                     |

### Note on automatic folders

1.x routed uploads into `images/`, `videos/`, `documents/` or `files/` based on MIME type, with no way to turn it off. 2.0 does not. If you depended on that layout, set it yourself:

```ts
const prefix = contentType.startsWith('image/') ? 'images/' : 'files/';
await storage.createUploadTicket({ fileName, contentType, size, prefix });
```

Existing objects are untouched — only new uploads land differently.

## React

The `uplifty/react` hook promised in the 1.x README now exists:

```tsx
import { useUpload } from 'uplifty/react';

const { upload, progress, isUploading, error, abort } = useUpload({
	getTicket: '/api/upload',
});
```

## Getting help

Open an [issue](https://github.com/nitin-1926/UpLifty/issues) if something here does not cover your case.
