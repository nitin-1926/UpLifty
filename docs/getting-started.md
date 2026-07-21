# Getting started

A complete integration from nothing to a file in your bucket.

## Install

```bash
npm install uplifty
```

No runtime dependencies to audit. React is an optional peer dependency — only needed if you import `uplifty/react`.

## The mental model

Uploading has two halves that must never mix:

```mermaid
flowchart LR
    subgraph trusted ["Trusted — your server"]
        S["uplifty/server<br/>holds credentials<br/>signs tickets"]
    end
    subgraph untrusted ["Untrusted — the browser"]
        C["uplifty<br/>holds nothing<br/>redeems tickets"]
    end
    C -->|"① ask: name, type, size"| S
    S -->|"② UploadTicket"| C
    C -->|"③ PUT bytes"| T[("Storage")]
```

Your server is the **only** place that decides anything: whether this user may upload, how big a file is allowed, what type it may be, and what key it lands under. Once those decisions are baked into a signature, the ticket is safe to hand to a browser — it authorises exactly one upload matching exactly those parameters, and nothing else.

## Step 1 — A ticket endpoint

Pick your framework. All three do the same thing.

### Next.js (App Router)

```ts
// app/api/upload/route.ts
import { S3 } from 'uplifty/server';
import { auth } from '@/lib/auth';

const storage = new S3({
	accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
	secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
	region: process.env.AWS_REGION!,
	bucket: process.env.S3_BUCKET!,
	maxSize: 10 * 1024 * 1024,
	allowedContentTypes: ['image/*'],
});

export async function POST(request: Request) {
	const session = await auth();
	if (!session) return new Response('Unauthorized', { status: 401 });

	const { fileName, contentType, size } = await request.json();

	const ticket = await storage.createUploadTicket({
		fileName,
		contentType,
		size,
		prefix: `users/${session.user.id}/`,
	});

	return Response.json(ticket);
}
```

### Express

```ts
import express from 'express';
import { S3 } from 'uplifty/server';

const app = express();
app.use(express.json());

const storage = new S3({
	/* … as above … */
});

app.post('/api/upload', requireAuth, async (req, res) => {
	try {
		const ticket = await storage.createUploadTicket({
			fileName: req.body.fileName,
			contentType: req.body.contentType,
			size: req.body.size,
			prefix: `users/${req.user.id}/`,
		});
		res.json(ticket);
	} catch (error) {
		res.status(400).json({ error: (error as Error).message });
	}
});
```

### Cloudflare Workers / Hono

```ts
import { Hono } from 'hono';
import { R2 } from 'uplifty/server';

const app = new Hono<{ Bindings: Env }>();

app.post('/api/upload', async c => {
	const storage = R2({
		accountId: c.env.CF_ACCOUNT_ID,
		accessKeyId: c.env.R2_ACCESS_KEY_ID,
		secretAccessKey: c.env.R2_SECRET_ACCESS_KEY,
		bucket: 'uploads',
	});

	const body = await c.req.json();
	// Listed explicitly, never spread: a spread body would let a client pass
	// its own `key` and overwrite someone else's object.
	return c.json(
		await storage.createUploadTicket({
			fileName: body.fileName,
			contentType: body.contentType,
			size: body.size,
		}),
	);
});
```

The signer uses WebCrypto and nothing else, so it runs unmodified on Workers, Deno Deploy, and Vercel Edge.

## Step 2 — Upload from the browser

```ts
import { Uplifty, isUpliftyError } from 'uplifty';

const uplifty = new Uplifty({
	getTicket: '/api/upload',
	maxSize: 10 * 1024 * 1024, // UX convenience — the server is the real limit
	allowedContentTypes: ['image/*'],
	retries: 2,
	concurrency: 3,
});

const input = document.querySelector('input[type=file]');

input.addEventListener('change', async () => {
	const file = input.files[0];
	if (!file) return;

	try {
		const result = await uplifty.upload(file, {
			onProgress: ({ percent }) => {
				document.querySelector('progress').value = percent;
			},
		});
		console.log('stored at', result.key);
	} catch (error) {
		if (isUpliftyError(error) && error.code === 'aborted') return;
		console.error(error);
	}
});
```

### Sending auth with the ticket request

`getTicket` requests are same-origin `fetch` calls, so cookies ride along automatically. For bearer tokens, use a function so a short-lived token is read fresh each time rather than captured once:

```ts
const uplifty = new Uplifty({
	getTicket: '/api/upload',
	headers: async () => ({ Authorization: `Bearer ${await getAccessToken()}` }),
});
```

### Not using a REST endpoint?

`getTicket` also accepts a function, which suits tRPC, server actions, or GraphQL:

```ts
const uplifty = new Uplifty({
	getTicket: request => trpc.uploads.createTicket.mutate(request),
});
```

## Step 3 — React

```tsx
import { useUpload } from 'uplifty/react';

export function AvatarUpload({ onDone }: { onDone: (key: string) => void }) {
	const { upload, progress, isUploading, error, abort, reset } = useUpload({
		getTicket: '/api/upload',
		allowedContentTypes: ['image/png', 'image/jpeg'],
	});

	return (
		<div>
			<input
				type="file"
				accept="image/png,image/jpeg"
				disabled={isUploading}
				onChange={async e => {
					const file = e.target.files?.[0];
					if (!file) return;
					const result = await upload(file);
					onDone(result.key);
				}}
			/>

			{isUploading && (
				<>
					<progress value={progress} max={100} />
					<span>{progress}%</span>
					<button onClick={abort}>Cancel</button>
				</>
			)}

			{error && (
				<p role="alert">
					{error.message} <button onClick={reset}>Dismiss</button>
				</p>
			)}
		</div>
	);
}
```

The options object is read fresh on every call, so passing an inline literal is fine — there is nothing to memoize and no stale-closure trap. In-flight uploads are aborted automatically when the component unmounts.

## Step 4 — Persist the key

Uplifty stores the file; recording that fact is your application's job.

```ts
const result = await uplifty.upload(file);

await fetch('/api/photos', {
	method: 'POST',
	headers: { 'Content-Type': 'application/json' },
	body: JSON.stringify({
		key: result.key, // ← the durable handle. Store this.
		fileName: result.fileName,
		size: result.size,
		contentType: result.contentType,
	}),
});
```

Store `result.key`, not `result.url`. The key is stable; URLs are derived from it and will change the day you put a CDN in front of the bucket.

> **Worth knowing:** a client can mint a ticket and then never upload, or upload and never tell you. If an orphaned object matters to you, either upload to a `tmp/` prefix with a one-day lifecycle rule and promote on confirmation, or reconcile against S3 event notifications. See [recipes](recipes.md#confirming-uploads-server-side).

## Uploading several files

```ts
const results = await uplifty.uploadAll(files, {
	concurrency: 3,
	onProgress: ({ percent }) => setOverall(percent), // byte-weighted across all files
	onFileProgress: (index, file, { percent }) => setPerFile(index, percent),
	onFileComplete: (index, result) => appendToGallery(result),
});
```

Aggregate progress is weighted by byte count, so a 40 MB video does not advance the bar at the same rate as a 40 kB thumbnail. On the first failure the pool stops dispatching new uploads and the call rejects; files that already finished were reported through `onFileComplete` first, so you can clean up.

## Where to go next

- **[Connect an S3 bucket](aws-s3-setup.md)** — the AWS side, step by step
- **[Providers](providers.md)** — R2, Supabase, MinIO, and the rest
- **[Recipes](recipes.md)** — drag-and-drop, private files, image pipelines
- **[Troubleshooting](troubleshooting.md)** — when the first upload 403s
