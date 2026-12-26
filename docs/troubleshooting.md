# Troubleshooting

Almost every first-integration failure is one of three things: CORS, IAM, or a mismatch between what was signed and what was sent.

## Start here: which side is broken?

```mermaid
flowchart TB
    A["Upload fails"] --> B{"Does the verify script<br/>in aws-s3-setup.md work?"}
    B -->|"No — 403"| C["Credentials or IAM policy<br/>→ jump to 403 section"]
    B -->|"No — other"| D["Endpoint or region wrong<br/>→ check the constructor"]
    B -->|"Yes"| E{"Does the browser fail<br/>with a network error?"}
    E -->|Yes| F["CORS<br/>→ jump to CORS section"]
    E -->|"No — 403"| G["Something changed after signing<br/>→ jump to SignatureDoesNotMatch"]
```

That verify script is not subject to CORS, which is exactly what makes it a useful bisection: it isolates "are my credentials right?" from "is my bucket configured for browsers?".

---

## Network error in the browser, no useful message

**This is CORS, roughly nine times out of ten.** The browser blocks the request before it leaves, and deliberately withholds detail from JavaScript. Uplifty says as much:

```
Network error during upload. If this is reproducible, check the CORS configuration on your bucket.
```

Open DevTools → Network → the failed request. A CORS failure shows as `(failed)` or `CORS error`, often with an `OPTIONS` preflight that returned non-2xx.

Check, in order:

1. **Is there a CORS rule at all?** A new bucket has none.
2. **Is your exact origin listed?** `http://localhost:3000` and `https://your-app.com` are different origins. So are `http://localhost:3000` and `http://127.0.0.1:3000`. Ports and schemes count.
3. **Is `PUT` in `AllowedMethods`?**
4. **Is `content-type` in `AllowedHeaders`?** Uplifty signs it, so the browser must be permitted to send it. (`content-length` is signed as well, but the browser sets it itself and never lists it in a preflight — adding it here is inert.)
5. **If you pass `metadata`, is every key listed** as `x-amz-meta-<key>`? This one catches people because the server code looks fine.

The working rule:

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

CORS changes can take a minute to propagate, and browsers cache preflights for `MaxAgeSeconds`. Hard-reload before concluding the fix did not work.

---

## `403 SignatureDoesNotMatch`

The request reached the provider, which recomputed the signature over what it actually received and got a different answer. **Something differed between signing and sending.**

| Cause                                                                                                            | Fix                                                                                        |
| ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| The `contentType` sent to your endpoint differs from what the browser put on the wire                            | Let Uplifty derive it from the `File`; do not hardcode a different value server-side        |
| Wrong `secretAccessKey` — a truncated paste, or a trailing newline from a `.env` file                            | Re-copy it. Secrets are shown once; regenerate if unsure                                    |
| Wrong `region` for the bucket                                                                                    | The region is part of the signature's scope. It must match the bucket exactly               |
| Supabase: a JWT was passed instead of an S3 access key                                                           | Use Project Settings → Storage → **S3 access keys**, not `anon` or `service_role`           |
| A proxy or service worker rewrote headers in flight                                                              | Test with the proxy bypassed                                                                |

If your server sets `contentType` itself, it must be byte-identical to what the browser sends. `image/jpeg` and `image/jpg` are different strings and produce different signatures.

## `403 AccessDenied`

Different error, different cause: the signature was **valid**, the credentials simply are not allowed to do this.

- Does the IAM policy include `s3:PutObject`?
- Does the resource ARN end in `/*`? `arn:aws:s3:::bucket` grants bucket-level operations; `arn:aws:s3:::bucket/*` grants object-level ones. You need the second.
- If the policy is scoped to a prefix, does your `prefix` actually match it?
- R2/Supabase: is the token scoped to this specific bucket?

## `403` only on uploads that took a while

The ticket expired mid-flight. Default lifetime is 15 minutes, and the clock starts when the ticket is minted, not when the upload starts.

```ts
const ticket = await storage.createUploadTicket({
	fileName,
	contentType,
	size,
	expiresIn: 3600, // an hour, for large files on slow connections
});
```

Uplifty already refreshes a ticket that is within 5 seconds of expiry before a retry, and refuses to start with an already-dead one (throwing `expired` rather than letting the provider return an opaque 403). What it cannot do is extend a ticket that expires while bytes are still moving.

## Everything 403s after about an hour

Temporary credentials from an IAM role expired. Construct the `S3` instance per request rather than once at module load:

```ts
const getStorage = async () => {
	const credentials = await fromNodeProviderChain()();
	return new S3({ ...credentials, region, bucket });
};
```

---

## Network error only when `metadata` is set

Every key you pass becomes an `x-amz-meta-<key>` header that the browser must send, so each one needs a matching entry in the bucket's CORS `AllowedHeaders`. Without it the preflight fails, and a failed preflight reaches JavaScript as a network error with no status.

```ts
await storage.createUploadTicket({ /* … */, metadata: { albumId: '42' } });
```

```json
"AllowedHeaders": ["content-type", "x-amz-meta-albumid"]
```

Metadata keys are lowercased when written. `AlbumId` becomes `x-amz-meta-albumid`.

## `501 Not Implemented` or a signature error on a non-AWS provider

Addressing style. Most non-AWS providers require path-style:

```ts
new S3({ /* … */, endpoint: 'https://s3.example.com', forcePathStyle: true });
```

The `R2`, `MinIO`, and `Supabase` presets set this already. If you configured `S3` by hand, you probably need it.

---

## Upload succeeds but `result.etag` is `undefined`

`ExposeHeaders: ["ETag"]` is missing from the CORS rule. The browser hides response headers from JavaScript unless they are explicitly exposed. The upload itself worked — only the ETag is unavailable.

## Upload succeeds but `result.url` returns 403

`publicUrl` (or the default object URL) points at a private bucket. Expected: buckets should be private. For private files, mint a read URL on demand:

```ts
const url = await storage.createDownloadUrl(key, 300);
```

For genuinely public assets, see [making files publicly readable](aws-s3-setup.md#making-files-publicly-readable) — CloudFront in front of a private bucket beats a public bucket.

## Progress jumps straight to 100%

The file is small enough to fit in one network buffer, so there was nothing to report in between. Uplifty always emits a final 100% tick on success because some browsers skip it. Nothing is wrong.

## Progress stalls at 100% before completing

Normal. `xhr.upload.onprogress` reports bytes handed to the OS socket, not bytes acknowledged by the server. The gap is the provider processing the request. For large files this can be several seconds — show a "finishing" state rather than a stuck bar.

---

## `UpliftyError: code 'ticket'`

Your endpoint, not the storage provider. Check `error.status` and `error.response`:

| `status`    | Meaning                                                                     |
| ----------- | --------------------------------------------------------------------------- |
| `401`/`403` | Your auth rejected the request — cookies not sent, or the token expired      |
| `404`       | Wrong `getTicket` path                                                      |
| `500`       | Your handler threw — check server logs                                      |
| `undefined` | The request never landed: wrong origin, dev server down, or a network blip   |

"Ticket endpoint returned a malformed ticket" means the response was not JSON with `url` and `method`. A common cause is a framework wrapping the response, e.g. `{ data: ticket }` — return the ticket at the top level.

## `UpliftyError: code 'config'`

A setup bug. Thrown at construction when `getTicket` is missing on the client, or when `accessKeyId`/`secretAccessKey`/`region`/`bucket` is missing or malformed on the server (an invalid bucket name or endpoint URL) — usually an environment variable that is undefined here. `maxSize is NaN` is the same thing: `Number(process.env.MAX_SIZE)` with the variable unset. Also thrown at signing time for an `expiresIn` outside 1–604800 seconds, a runtime without WebCrypto, or credentials that Cloudflare Images or Supabase's native API refused. Never swallow this one.

## `crypto.randomUUID is not a function` / `crypto.subtle is undefined`

The server module needs WebCrypto as a global, which requires **Node 20+**. Node 18 keeps `globalThis.crypto` behind `--experimental-global-webcrypto`; it was only unflagged in Node 19, so Uplifty's signing paths throw there. Node 18 is also end-of-life — upgrade. In a browser this appears when a non-secure origin is used — WebCrypto requires HTTPS or `localhost`. If you see it in the browser at all, something is importing `uplifty/server` into client code, which is a much bigger problem: **your credentials are in the browser bundle.** Find the import and rotate the keys.

---

## Debugging checklist

When something is wrong and you want to bisect quickly:

```ts
// 1. Does a ticket mint at all? (server-side, no browser involved)
const ticket = await storage.createUploadTicket({
	fileName: 'test.txt',
	contentType: 'text/plain',
	size: 5,
});
console.log(ticket);

// 2. Is the signature well-formed?
const url = new URL(ticket.url);
console.log({
	host: url.host,
	path: url.pathname,
	signedHeaders: url.searchParams.get('X-Amz-SignedHeaders'),
	expires: url.searchParams.get('X-Amz-Expires'),
	credential: url.searchParams.get('X-Amz-Credential'), // check the region here
});

// 3. Does it work outside a browser? (isolates CORS)
const res = await fetch(ticket.url, {
	method: 'PUT',
	headers: { ...ticket.headers, 'content-length': '5' },
	body: 'hello',
});
console.log(res.status, await res.text());
```

Step 3 succeeding while the browser fails means CORS, definitively. Step 3 failing means credentials, IAM, region, or endpoint — and the response body usually names which.

## Still stuck

Open an issue with:

- Provider and region
- The output of the three debugging steps above (**redact the signature and credential query parameters**)
- Your CORS rule
- `error.code`, `error.status`, and `error.response`

[github.com/nitin-1926/UpLifty/issues](https://github.com/nitin-1926/UpLifty/issues)
