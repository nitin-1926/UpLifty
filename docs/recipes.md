# Recipes

Worked patterns for things people actually build.

## Contents

- [Drag and drop](#drag-and-drop)
- [Image gallery with previews](#image-gallery-with-previews)
- [Private files](#private-files)
- [Confirming uploads server-side](#confirming-uploads-server-side)
- [Post-upload processing](#post-upload-processing)
- [Per-user quotas](#per-user-quotas)
- [Replacing an existing file](#replacing-an-existing-file)
- [Resumable-ish uploads for large files](#resumable-ish-uploads-for-large-files)
- [Testing against MinIO](#testing-against-minio)
- [Sharing one config across projects](#sharing-one-config-across-projects)

---

## Drag and drop

No extra library needed — the browser already does this.

```tsx
import { useState } from 'react';
import { useUpload } from 'uplifty/react';

export function Dropzone() {
	const [isOver, setIsOver] = useState(false);
	const { uploadAll, progress, isUploading, results } = useUpload({
		getTicket: '/api/upload',
		concurrency: 3,
	});

	return (
		<div
			onDragOver={e => {
				e.preventDefault();
				setIsOver(true);
			}}
			onDragLeave={() => setIsOver(false)}
			onDrop={e => {
				e.preventDefault();
				setIsOver(false);
				const files = Array.from(e.dataTransfer.files);
				if (files.length) uploadAll(files).catch(() => {}); // the hook's `error` has it
			}}
			style={{
				border: `2px dashed ${isOver ? '#4a90d9' : '#ccc'}`,
				padding: '3rem',
				textAlign: 'center',
			}}
		>
			{isUploading ? `Uploading… ${progress}%` : 'Drop files here'}
			<ul>
				{results.map(r => (
					<li key={r.key}>{r.fileName}</li>
				))}
			</ul>
		</div>
	);
}
```

`e.preventDefault()` on `onDragOver` is what makes the element a valid drop target. Without it the browser navigates to the file instead.

## Image gallery with previews

Show a local preview immediately, swap to the stored URL when the upload lands.

```tsx
import { useState } from 'react';
import { useUpload } from 'uplifty/react';

type Item = { id: string; preview: string; key?: string; percent: number };

export function Gallery() {
	const [items, setItems] = useState<Item[]>([]);
	const { uploadAll } = useUpload({
		getTicket: '/api/upload',
		allowedContentTypes: ['image/png', 'image/jpeg', 'image/webp'],
	});

	const add = async (files: File[]) => {
		const staged = files.map(file => ({
			id: crypto.randomUUID(),
			preview: URL.createObjectURL(file), // instant feedback, no network
			percent: 0,
		}));
		setItems(prev => [...prev, ...staged]);

		await uploadAll(files, {
			onFileProgress: (index, _file, { percent }) =>
				setItems(prev => prev.map(i => (i.id === staged[index].id ? { ...i, percent } : i))),
			onFileComplete: (index, result) =>
				setItems(prev => prev.map(i => (i.id === staged[index].id ? { ...i, key: result.key, percent: 100 } : i))),
		}).catch(() => {}); // the hook's `error` has it; finished items keep their key
	};

	return (
		<>
			<input type="file" multiple accept="image/png,image/jpeg,image/webp" onChange={e => add(Array.from(e.target.files ?? []))} />
			<div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, 120px)', gap: 8 }}>
				{items.map(item => (
					<figure key={item.id} style={{ opacity: item.key ? 1 : 0.6 }}>
						<img src={item.preview} width={120} alt="" />
						{!item.key && <progress value={item.percent} max={100} />}
					</figure>
				))}
			</div>
		</>
	);
}
```

`URL.createObjectURL` gives a preview with no network round trip. Call `URL.revokeObjectURL` when an item unmounts if the gallery is long-lived.

## Private files

Keep the bucket closed and mint a short-lived read URL when someone is authorised to see the file.

```ts
// app/api/files/[id]/route.ts
import { S3 } from 'uplifty/server';

const storage = new S3({
	/* … */
});

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
	const session = await auth();
	if (!session) return new Response('Unauthorized', { status: 401 });

	const { id } = await params;
	const file = await db.file.findUnique({ where: { id } });
	if (!file || file.ownerId !== session.user.id) {
		// 404 rather than 403 — a 403 confirms the file exists.
		return new Response('Not found', { status: 404 });
	}

	const url = await storage.createDownloadUrl(file.key, 300);
	return Response.redirect(url, 302);
}
```

```tsx
<img src={`/api/files/${file.id}`} alt="" />
```

The browser follows the redirect to storage and caches the image; your server handled one tiny request. Keep the window short — anyone with the resulting URL can read the object until it expires.

This check is only as good as `file.key`. If the browser told you that key after uploading, verify it starts with that user's prefix before saving the row; otherwise a user can save someone else's key under their own name and read it here.

## Confirming uploads server-side

A client can mint a ticket and never upload, or upload and never tell you. If orphans matter, do not trust the client's word.

**Option A — upload to a staging prefix, promote on confirmation.**

```ts
// ticket endpoint
const ticket = await storage.createUploadTicket({
	fileName,
	contentType,
	size,
	prefix: `tmp/${session.user.id}/`,
});
```

Add a lifecycle rule expiring `tmp/` after one day. Abandoned uploads clean themselves up. On confirmation, verify the object exists, copy it to its permanent key, and record that.

Pin what you verified. A ticket works until it expires, so the client can replace the staged object after your check. Pass the ETag you inspected as `CopySourceIfMatch` on the copy, and the copy fails if the bytes changed.

**Option B — react to storage events.** S3 event notifications → SQS/Lambda, or R2 event notifications → a Worker. The provider tells you what actually landed, so the client is never the source of truth. More setup, but exact.

```mermaid
flowchart LR
    B[Browser] -->|PUT| S[(Storage)]
    S -->|ObjectCreated event| Q[Queue / Worker]
    Q -->|verified| D[(Your database)]
```

## Post-upload processing

Bytes never reach your server, so resizing or virus scanning happens after the fact, triggered by an event.

```ts
// A Cloudflare Worker consuming R2 event notifications
export default {
	async queue(batch: MessageBatch, env: Env) {
		for (const message of batch.messages) {
			const { object } = message.body;
			if (!object.key.startsWith('uploads/')) continue;

			const original = await env.BUCKET.get(object.key);
			const thumbnail = await resize(await original.arrayBuffer(), 400);

			await env.BUCKET.put(object.key.replace('uploads/', 'thumbs/'), thumbnail);
			await env.DB.prepare('UPDATE files SET thumbnail_ready = 1 WHERE key = ?').bind(object.key).run();
		}
	},
};
```

For images specifically, an on-the-fly transformation service (Cloudflare Images, imgproxy, Thumbor) is usually less machinery than a pipeline that writes derivatives.

## Per-user quotas

Enforce in the ticket endpoint — it is the chokepoint every upload passes through.

```ts
export async function POST(request: Request) {
	const session = await auth();
	if (!session) return new Response('Unauthorized', { status: 401 });

	const { fileName, contentType, size } = await request.json();

	const quota = 1024 * 1024 * 1024; // 1 GB

	const ticket = await storage.createUploadTicket({
		fileName,
		contentType,
		size,
		prefix: `users/${session.user.id}/`,
	});

	// Count the ticket now, not when the upload is confirmed. Otherwise a user can
	// collect any number of tickets first, each of which fits on its own.
	const reserved = await db.$transaction(
		async tx => {
			const used = await tx.file.aggregate({
				where: { ownerId: session.user.id },
				_sum: { size: true },
			});
			if ((used._sum.size ?? 0) + size > quota) return false;
			await tx.file.create({
				data: { key: ticket.key, ownerId: session.user.id, size, status: 'pending' },
			});
			return true;
		},
		{ isolationLevel: 'Serializable' }, // two requests must not both see the old total
	);

	if (!reserved) return Response.json({ error: 'Storage quota exceeded' }, { status: 413 });
	return Response.json(ticket);
}
```

Mark the row complete when the upload is confirmed, and delete pending rows once their ticket has expired and no object exists.

With `S3` and its presets, `size` is bound into the signature, so a client that lies about it cannot then upload more — the provider rejects the mismatch. That is what makes a quota check at ticket time trustworthy rather than advisory. The non-S3 adapters have no such binding; use the provider's own limits there.

## Replacing an existing file

Pass an explicit `key` to overwrite in place:

```ts
const ticket = await storage.createUploadTicket({
	fileName,
	contentType,
	size,
	key: `users/${userId}/avatar.png`, // stable key, overwritten each time
});
```

Two caveats. Overwrites are your responsibility — Uplifty's generated keys are collision-free precisely to avoid this, and an explicit key opts out. And CDNs will serve the old file until the cache expires, so either purge on write or add a cache-busting query parameter when rendering.

## Resumable-ish uploads for large files

Multipart is not implemented yet ([tracked as an open issue](https://github.com/nitin-1926/UpLifty/issues)). Until then, two mitigations for large files:

**Raise the ticket lifetime**, so a slow connection does not expire mid-upload:

```ts
// Clamped to the 7-day ceiling; anything above it throws `config`.
const expiresIn = Math.min(604_800, Math.max(900, Math.ceil(size / 50_000))); // assume ≥50 kB/s
const ticket = await storage.createUploadTicket({ fileName, contentType, size, expiresIn });
```

**Raise retries and backoff**, since a failure means starting over:

```ts
const uplifty = new Uplifty({
	getTicket: '/api/upload',
	retries: 4,
	retryDelay: 2000,
});
```

For genuinely huge files — multi-gigabyte video — a single PUT with no resume is the wrong tool. Wait for multipart, or use a dedicated tool for that path.

## Testing against MinIO

Real integration tests, no cloud account. Uplifty does not create buckets, so make one after starting the server:

```bash
docker compose -f docker-compose.test.yml exec minio sh -c \
  'mc alias set local http://localhost:9000 minioadmin minioadmin && mc mb local/test'
```

```yaml
# docker-compose.test.yml
services:
    minio:
        image: minio/minio
        command: server /data
        environment:
            MINIO_ROOT_USER: minioadmin
            MINIO_ROOT_PASSWORD: minioadmin
        ports: ['9000:9000']
```

```ts
import { MinIO } from 'uplifty/server';
import { beforeAll, expect, it } from 'vitest';

const storage = MinIO({
	endpoint: 'http://localhost:9000',
	accessKeyId: 'minioadmin',
	secretAccessKey: 'minioadmin',
	bucket: 'test',
});

it('round-trips a file', async () => {
	const body = 'hello';
	const ticket = await storage.createUploadTicket({
		fileName: 'test.txt',
		contentType: 'text/plain',
		size: body.length,
	});

	const put = await fetch(ticket.url, {
		method: 'PUT',
		headers: { ...ticket.headers, 'content-length': String(body.length) },
		body,
	});
	expect(put.ok).toBe(true);

	const readUrl = await storage.createDownloadUrl(ticket.key);
	expect(await (await fetch(readUrl)).text()).toBe(body);

	await storage.deleteObject(ticket.key);
});
```

This exercises the real wire format, which unit tests against a mocked signer cannot.

## Sharing one config across projects

If several apps upload to the same storage, put the configured instance in one place rather than repeating options.

```ts
// packages/storage/src/index.ts
import { R2 } from 'uplifty/server';

export const storage = R2({
	accountId: process.env.CF_ACCOUNT_ID!,
	accessKeyId: process.env.R2_ACCESS_KEY_ID!,
	secretAccessKey: process.env.R2_SECRET_ACCESS_KEY!,
	bucket: process.env.R2_BUCKET!,
	publicUrl: process.env.CDN_URL,
	maxSize: 25 * 1024 * 1024,
	allowedContentTypes: ['image/png', 'image/jpeg', 'image/webp', 'application/pdf'],
});

/** Every app gets the same limits and the same key layout. */
export const ticketFor = (userId: string, request: { fileName: string; contentType: string; size: number }) =>
	// Fields are listed explicitly, never spread. A spread of a request body
	// would let a client pass its own `key` and overwrite another user's object.
	storage.createUploadTicket({
		fileName: request.fileName,
		contentType: request.contentType,
		size: request.size,
		prefix: `users/${userId}/`,
	});
```

```ts
// any app
import { ticketFor } from '@acme/storage';

export async function POST(request: Request) {
	const session = await auth();
	if (!session) return new Response('Unauthorized', { status: 401 });
	return Response.json(await ticketFor(session.user.id, await request.json()));
}
```

The client side needs no shared package — `new Uplifty({ getTicket: '/api/upload' })` is already the whole integration.

---

## See also

- [API reference](api.md)
- [Troubleshooting](troubleshooting.md)
- [Runnable examples](../examples/)
