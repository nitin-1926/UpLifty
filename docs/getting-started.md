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

Your server is the **only** place that decides anything: whether this user may upload, how big a file is allowed, what type it may be, and what key it lands under. Once those decisions are baked into a signature, the ticket is safe to hand to a browser — it authorises writing one object key with exactly those parameters until it expires, and nothing else. (The two [non-S3 adapters](providers.md#non-s3-providers) cannot bind size or type; everything else can.)

## Step 1 — A ticket endpoint

Pick your framework. All three do the same thing.

### Next.js (App Router)

```ts
// app/api/upload/route.ts
import { S3, isUpliftyError } from 'uplifty/server';
import { auth } from '@/lib/auth';

const storage = new S3({
	accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
	secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
	region: process.env.AWS_REGION!,
	bucket: process.env.S3_BUCKET!,
	maxSize: 10 * 1024 * 1024,
	allowedContentTypes: ['image/png', 'image/jpeg', 'image/webp'], // `image/*` would admit SVG, which can carry script
});

export async function POST(request: Request) {
	const session = await auth();
	if (!session) return new Response('Unauthorized', { status: 401 });

	const { fileName, contentType, size } = await request.json();

	try {
		const ticket = await storage.createUploadTicket({
			fileName,
			contentType,
			size,
			prefix: `users/${session.user.id}/`,
		});
		return Response.json(ticket);
	} catch (error) {
		// A file your limits refuse is the client's mistake; anything else is a real 500.
		if (!isUpliftyError(error) || error.code !== 'validation') throw error;
		return Response.json({ error: error.message }, { status: 400 });
	}
}
```

### Express

```ts
import express from 'express';
import { S3, isUpliftyError } from 'uplifty/server';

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
		if (isUpliftyError(error) && error.code === 'validation') {
			return res.status(400).json({ error: error.message });
		}
		// Not the message: it can describe your bucket layout.
		res.status(500).json({ error: 'Could not create upload' });
	}
});
```

### Cloudflare Workers / Hono

```ts
import { Hono } from 'hono';
import { R2 } from 'uplifty/server';

const app = new Hono<{ Bindings: Env }>();

app.post('/api/upload', async c => {
	const user = await getUser(c); // ← your auth. Without it, this is an open upload endpoint.
	if (!user) return c.json({ error: 'Unauthorized' }, 401);

	const storage = R2({
		accountId: c.env.CF_ACCOUNT_ID,
		accessKeyId: c.env.R2_ACCESS_KEY_ID,
		secretAccessKey: c.env.R2_SECRET_ACCESS_KEY,
		bucket: 'uploads',
		maxSize: 10 * 1024 * 1024,
		allowedContentTypes: ['image/png', 'image/jpeg', 'image/webp'],
	});

	const body = await c.req.json();
	// Listed explicitly, never spread: a spread body would let a client pass
	// its own `key` and overwrite someone else's object.
	return c.json(
		await storage.createUploadTicket({
			fileName: body.fileName,
			contentType: body.contentType,
			size: body.size,
			prefix: `users/${user.id}/`,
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
	allowedContentTypes: ['image/png', 'image/jpeg', 'image/webp'],
	retries: 2,
	concurrency: 3,
});

const input = document.querySelector<HTMLInputElement>('input[type=file]')!;
const bar = document.querySelector('progress')!;

input.addEventListener('change', async () => {
	const file = input.files?.[0];
	if (!file) return;

	try {
		const result = await uplifty.upload(file, {
			onProgress: ({ percent }) => {
				bar.value = percent;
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
					try {
						onDone((await upload(file)).key);
					} catch {
						// `error` below already has it.
					}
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

That request comes from a browser, so `/api/photos` must check the key belongs to this user before saving it. Otherwise anyone can claim someone else's object:

```ts
if (!key.startsWith(`users/${session.user.id}/`)) return new Response('Forbidden', { status: 403 });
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

Aggregate progress is weighted by byte count, so a 40 MB video does not advance the bar at the same rate as a 40 kB thumbnail. On the first failure the pool stops dispatching new uploads and the call rejects; uploads already in flight are allowed to finish first, and every completed file was reported through `onFileComplete`, so you can clean up.

## Where to go next

- **[Connect an S3 bucket](aws-s3-setup.md)** — the AWS side, step by step
- **[Providers](providers.md)** — R2, Supabase, MinIO, and the rest
- **[Recipes](recipes.md)** — drag-and-drop, private files, image pipelines
- **[Troubleshooting](troubleshooting.md)** — when the first upload 403s
