# Server-side uploads

Uplifty is built around browser-direct uploads, so `uplifty/server` exposes `createUploadTicket()` rather than an `upload()` method. Reading that surface, it is easy to conclude the library cannot upload bytes you already hold on the server. It can. This page shows how.

If you fetched an image from an API, rendered a PDF, or pulled bytes off a queue, you are in the right place.

## What a ticket actually is

A ticket is a presigned `PUT` URL plus the exact headers that URL was signed with. Nothing about it is browser-specific — the browser is the *intended* redeemer, not the only possible one. Any HTTP client that can send those headers verbatim can redeem a ticket, including `fetch` on your server.

> This page covers `PUT` tickets, which is what every S3-compatible provider issues — `S3` and all eight presets. [Cloudflare Images](providers.md#cloudflare-images) issues `method: 'POST'` tickets instead, whose body is `multipart/form-data` built from `ticket.fields` plus the file under `ticket.fileField`; the four-line recipe below does not apply to those. Check `ticket.method` if your code handles both.

```ts
{
  method: 'PUT',
  url: 'https://bucket.s3.us-east-1.amazonaws.com/uploads/<uuid>-photo.jpg?X-Amz-Signature=...',
  headers: { 'content-type': 'image/jpeg' },
  key: 'uploads/<uuid>-photo.jpg',
  publicUrl: 'https://cdn.example.com/uploads/<uuid>-photo.jpg',
  expiresAt: 1785173950000,
}
```

## Mint, then redeem

```ts
import { S3 } from 'uplifty/server';

const s3 = new S3({
	accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
	secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
	region: 'us-east-1',
	bucket: 'my-bucket',
});

/** Uploads bytes you already have. Returns the key they landed at. */
async function putBytes(bytes: Uint8Array<ArrayBuffer>, fileName: string, contentType: string) {
	const ticket = await s3.createUploadTicket({
		fileName,
		contentType,
		size: bytes.byteLength, // must be exact - see below
	});

	const response = await fetch(ticket.url, {
		method: ticket.method,
		headers: ticket.headers,
		body: bytes,
	});

	if (!response.ok) {
		throw new Error(`upload failed: ${response.status} ${await response.text()}`);
	}

	return { key: ticket.key, url: ticket.publicUrl, etag: response.headers.get('etag') };
}
```

That is the whole thing. Four lines of real work.

## `size` must be the exact byte length

This is the one way to get it wrong, and the error does not name the cause.

`content-length` is bound into the signature — that is what stops a client redeeming a ticket issued for a 2 MB image with a 5 GB file. Your HTTP client sets `Content-Length` from the body it actually sends, so if the value you declared in `size` disagrees, the signature will not verify:

```
declared=4096  actual=4096  ->  signature matches
declared=9999  actual=4096  ->  SignatureDoesNotMatch
```

S3 reports this as `SignatureDoesNotMatch`, which reads like a credentials problem and is not one. Always derive `size` from the bytes you are about to send, in the same expression if you can — never from a database row, a `Content-Length` header upstream, or a length captured before a transform resized or re-encoded the payload.

`content-length` is deliberately absent from `ticket.headers`, because both browsers and Node set it themselves and refuse to let callers override it. It is still signed. Do not try to add it back.

## Input types

`fetch` accepts `Uint8Array`, `ArrayBuffer`, `Blob` and strings as a body. A Node `Buffer` is a `Uint8Array`, so it works directly:

```ts
const bytes = await fetch(remoteUrl).then(r => r.bytes()); // Uint8Array, Node 22+
await putBytes(bytes, 'creative.jpg', 'image/jpeg');
```

On Node 20, use `new Uint8Array(await response.arrayBuffer())`.

There is no need to construct a `File`. If you have seen that advice, it was for 1.x.

### Streams

Streaming a body whose length you do not know in advance does not work here, because `content-length` has to be signed before the first byte is sent. Buffer the payload and pass its real length, or wait for multipart support ([#6](https://github.com/nitin-1926/UpLifty/issues/6)).

## Choosing the key yourself

By default the key is `<prefix><uuid>-<sanitised file name>`, which is what you want for user uploads — two people uploading `photo.jpg` must not overwrite each other. For a content-addressed store, pass the key explicitly:

```ts
const ticket = await s3.createUploadTicket({
	key: `creatives/${sha256}.jpg`,
	fileName: 'creative.jpg',
	contentType: 'image/jpeg',
	size: bytes.byteLength,
});
```

An explicit key must still start with the configured `prefix` if you set one; Uplifty throws `UpliftyError('validation')` otherwise, rather than silently writing outside it. Keys are validated for path traversal, empty segments, control characters and the 1024-byte S3 limit either way.

Either way, **`ticket.key` is the authoritative answer to "where did this land"**. Read it from the ticket; never reconstruct it by reimplementing the naming rule.

## Validation still applies

`maxSize` and `allowedContentTypes` on the `S3` instance are enforced when the ticket is minted, so they apply to server-side uploads too — the ticket is simply never issued. Unlike the browser case there is no untrusted client to defend against, but the guard is the same code path.

## Should you use presigning at all here?

If your server holds the bytes *and* the credentials, presigning is a round trip you may not need — you are signing a URL only to immediately call it yourself. It is still worth it when:

- you want one code path for both browser and server uploads,
- you want the key generation, validation, size and content-type enforcement that `createUploadTicket()` already does,
- you want to hand the URL to something else — another service, a worker, a CLI — without sharing credentials.

If none of those apply and you are on AWS proper, the AWS SDK's `PutObjectCommand` is the more direct tool. Uplifty exists to avoid shipping that SDK to a browser; on a server it is a perfectly reasonable dependency.

[#11](https://github.com/nitin-1926/UpLifty/issues/11) tracks a `putObject()` helper that would wrap the four lines above and compute `size` for you, removing the one footgun on this page.

## Related

- [API reference](api.md) — every option on `createUploadTicket()`
- [Recipes](recipes.md) — browser-side patterns
- [Troubleshooting](troubleshooting.md) — `SignatureDoesNotMatch` and friends
