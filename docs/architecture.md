# Architecture

Why Uplifty is built the way it is, and what happens on each side of the wire.

## The shape of the problem

Getting a file from a browser into cloud storage has three possible shapes, and two of them are wrong.

```mermaid
flowchart TB
    subgraph one ["① Proxy through your server"]
        A1[Browser] -->|100 MB| A2[Your server] -->|100 MB| A3[(Storage)]
    end
    subgraph two ["② Credentials in the browser"]
        B1["Browser<br/>🔑 holds secret key"] -->|100 MB| B3[(Storage)]
    end
    subgraph three ["③ Presigned direct upload"]
        C1[Browser] -.->|"~200 bytes"| C2["Your server<br/>🔑 holds secret key"]
        C2 -.->|"signed URL"| C1
        C1 -->|100 MB| C3[(Storage)]
    end

    style two fill:#ffe0e0,stroke:#d94a4a
    style three fill:#e0ffe0,stroke:#4ad94a
```

**①** costs double bandwidth, holds the file in your server's memory or disk, and collides with the request-body limits and timeouts of every serverless platform. Vercel caps a serverless function body at a few megabytes; a video upload is not going through it.

**②** is what `uplifty@1.0.0` did, and it is a credential leak. Anything in a browser bundle is public: `view-source` finds it, and so does anyone scraping your JS. This library exists largely because that version shipped.

**③** is the only correct shape. The cost is complexity — SigV4 signing, CORS, expiry, progress, retries — which is what Uplifty packages.

## Two halves that never meet

```mermaid
flowchart TB
    subgraph pkg ["npm: uplifty"]
        direction TB
        subgraph b ["Browser-safe"]
            I["<b>uplifty</b><br/>client/index.ts<br/>client/redeem.ts"]
            R["<b>uplifty/react</b><br/>useUpload"]
            R --> I
        end
        subgraph s ["Server-only"]
            SV["<b>uplifty/server</b><br/>server/s3.ts + presets<br/>server/cloudflare-images.ts<br/>server/supabase-storage.ts<br/>server/sigv4.ts, keys.ts, validate.ts"]
        end
        T["<b>types.ts</b> — the UploadTicket contract<br/><i>imports nothing</i>"]
        I -.-> T
        SV -.-> T
    end

    style b fill:#e8f4ff,stroke:#4a90d9
    style s fill:#fff4e6,stroke:#d99b4a
    style T fill:#f0e8ff,stroke:#8a4ad9
```

`uplifty` and `uplifty/server` never import each other. They share only `types.ts`, `errors.ts` and `mime.ts`. `types.ts` is pure type declarations and compiles away to nothing; the other two are small runtime modules — the `UpliftyError` class, and the content-type allowlist check — that are duplicated into each bundle rather than linking the two halves together.

This is not a convention that reviewers must remember. It is enforced:

```bash
# scripts/smoke-test.sh, for every browser artifact: index and react, .js and .cjs
grep -qE 'aws4_request|secretAccessKey|serviceRoleKey|apiToken|…' "$artifact" && fail "$artifact contains server code"
```

A refactor that accidentally imports `../server` from client code inlines the signer into the browser bundle, and the build fails. The property the architecture depends on is checked mechanically, on every pull request.

The inverse is checked too — that `dist/server/index.js` *does* contain the signer — because otherwise deleting the signer entirely would make the first check pass.

## The `UploadTicket` contract

Everything hinges on one interface:

```ts
interface UploadTicket {
	method: 'PUT' | 'POST'; // POST sends multipart/form-data
	url: string;
	headers?: Record<string, string>;
	fields?: Record<string, string>; // POST only
	fileField?: string; // POST only
	key: string;
	publicUrl?: string;
	expiresAt: number;
	singleUse?: boolean; // any attempt spends it, so a retry mints another
}
```

Note what is absent: no provider name, no region, no bucket, no credentials. The browser receives a URL, a method, and some headers. It sends bytes there. It cannot tell S3 from R2 from MinIO, and it does not need to.

Three consequences follow:

1. **Swapping providers requires no client change.** Change the server constructor; the browser bundle is unaffected.
2. **New providers need no client work.** Azure Blob and GCS produce a different signature over a different URL — but still a URL, a method, and headers. That is why the roadmap can add them without a breaking change.
3. **The ticket is auditable.** It is JSON crossing your own API. You can log it, test against a fixture, or hand-craft one.

## What makes a ticket safe

A ticket is a **capability**: it authorises writing one object and nothing more. It is not single-use — until it expires it can be redeemed again, always to the same key.

This section describes `S3` and its presets. `CloudflareImages` and `SupabaseStorage` cannot bind type or length, because their APIs have nowhere to put them; see [providers](providers.md#non-s3-providers).

```mermaid
flowchart LR
    subgraph ticket ["One ticket authorises exactly:"]
        A["<b>one object key</b><br/>chosen by your server"]
        B["<b>one content type</b><br/>bound into the signature"]
        C["<b>one byte length</b><br/>bound into the signature"]
        D["<b>one short window</b><br/>default 15 minutes"]
    end
```

The binding is the important part. `createUploadTicket` signs these headers:

```ts
const signedHeaders = {
	'content-type': contentType,
	'content-length': String(size),
	// plus any configured object headers and x-amz-meta-* metadata
};
```

Because they are in the signature's `SignedHeaders` list, the storage provider recomputes the signature over the headers it actually received. A client that declares a 1 MB PNG and then sends a 4 GB executable produces a mismatch, and **S3 rejects the request** — your server is not involved and does not need to be.

This is what separates real enforcement from a check you hope the client respects. The `maxSize` and `allowedContentTypes` options on the *browser* client are UX conveniences: they fail fast with a good message, and anyone can bypass them by calling the endpoint directly. The identically named options on the *server* are the enforcement, because they gate what gets signed.

One caveat worth stating plainly: binding `content-length` fixes the declared size, but a client can always declare a small size and simply upload that much. What it cannot do is exceed what your server approved.

### Headers the browser controls

```ts
const BROWSER_CONTROLLED_HEADERS = new Set(['host', 'content-length']);
```

`content-length` is signed but deliberately **excluded from `ticket.headers`**. XHR throws if a script tries to set it — browsers reserve it — and computes it from the body automatically. So it is bound into the signature (enforcement) but not handed back for the client to set (which would throw). Same for `host`.

This asymmetry is the kind of detail that costs an afternoon when you build this yourself.

## Signing, without an SDK

The signer is roughly 150 lines implementing AWS Signature Version 4 query-string authentication on WebCrypto.

```mermaid
flowchart TB
    A["Canonical request<br/>method + path + query + headers + UNSIGNED-PAYLOAD"] --> B["SHA-256"]
    B --> C["String to sign<br/>AWS4-HMAC-SHA256 + timestamp + scope + hash"]
    D["secretAccessKey"] --> E["HMAC(date)"] --> F["HMAC(region)"] --> G["HMAC(service)"] --> H["HMAC('aws4_request')<br/>= signing key"]
    C --> I["HMAC(stringToSign, signingKey)"]
    H --> I
    I --> J["X-Amz-Signature"]
```

**Why not `@aws-sdk/s3-request-presigner`?** Three reasons, in order of weight:

1. **Size.** The SDK plus its presigner is hundreds of kilobytes and dozens of transitive dependencies. The whole point of Uplifty is a small server module and a 4.8 kB browser module.
2. **Runtime reach.** The SDK assumes Node built-ins in places. WebCrypto runs unmodified on Cloudflare Workers, Deno, Bun, and Vercel Edge.
3. **Zero dependencies.** Nothing to audit, nothing to update, no transitive supply-chain surface.

**The obvious objection is that hand-rolled crypto is a bad idea**, and that is usually right. Two things make it defensible here. First, SigV4 is a *construction over* HMAC-SHA256, not new cryptography — the primitive is `crypto.subtle`, and the code arranges strings around it. Second, the arrangement is verified against external sources rather than against itself:

- **AWS's own published test vector** for a presigned GET, asserting the exact expected signature `aeeed9bb…`.
- **A differential test against `node:crypto`**, deriving the signing key through an independent HMAC chain across four region/service combinations.
- **A hand-written canonical request** for the case AWS publishes no vector for and this library always produces: a PUT with signed content headers, an awkward key and a session token.
- **A live round trip in CI** against a real S3-compatible server, including the negative cases: a body of the wrong length or type is refused.

That second test exists because of a mistake made while building this. A test initially asserted a signing-key constant that turned out to be wrong; the implementation was correct. The lesson recorded in [DEVLOG.md](../DEVLOG.md): *a crypto test must assert against an external source; a constant you cannot cite is worth less than a second implementation you can run.*

> **Honest caveat:** the live server in CI is SeaweedFS, not AWS. Signature correctness and wire correctness are different claims, and only the first is checked against AWS's own numbers.

## Why XHR, not fetch

`redeemTicket` uses `XMLHttpRequest`. This looks dated, and it is deliberate: **`fetch` cannot report upload progress** in any shipping browser. Request streaming is Chromium-only, HTTP/2-only, and requires half-duplex opt-in. Since a progress bar is the main reason anyone wants an upload library, XHR is the boring option that works everywhere.

Everything else — the ticket request itself — uses `fetch`.

## Retries and expiry

```mermaid
flowchart TB
    A["upload(file)"] --> B["request ticket"]
    B --> C["PUT bytes"]
    C -->|"2xx"| D["✅ UploadResult"]
    C -->|"aborted / validation"| E["❌ throw immediately"]
    C -->|"408, 429, 5xx, network"| F{"attempts left?"}
    F -->|no| G["❌ throw last error"]
    F -->|yes| H["backoff: 500ms × 2ⁿ"]
    H --> I{"ticket expiring within 5s,<br/>spent, or refused with 403?"}
    I -->|yes| B
    I -->|no| C
```

Two decisions worth naming:

**A missing status means retry.** If `xhr.onerror` fires there is no status code — the request never landed. That is a network blip, which is exactly what retries are for. A `403` is a decision the provider made deliberately, so retrying it is pointless — unless the ticket expired during the upload, in which case the `403` is just that expiry and a fresh ticket fixes it.

**An expiring ticket is refreshed, not reused.** Before a retry the client checks `Date.now() >= ticket.expiresAt - 5_000` and fetches a fresh ticket if so. Without this, a retry after a long backoff redeems a dead ticket and gets an opaque `403`. `redeemTicket` also refuses to start with an already-expired ticket, throwing the `expired` code rather than letting the provider return something unhelpful. That check compares your server's clock with the user's, so when a freshly minted ticket already looks expired the client assumes the *device* clock is wrong, and lets the provider decide.

## Concurrency

`uploadAll` runs a fixed worker pool over a shared cursor:

```ts
let cursor = 0;
let failure: { error: unknown } | undefined;

const worker = async () => {
	while (cursor < files.length && !failure) {
		const index = cursor++;
		try {
			/* upload files[index] */
		} catch (error) {
			failure ??= { error };
		}
	}
};

await Promise.all(Array.from({ length: Math.min(limit, files.length) }, worker));
if (failure) throw failure.error;
```

Workers record the failure instead of throwing it. `Promise.all` rejects on the first failure but does **not** stop the other promises, so a throwing worker would let the call reject while its siblings were still uploading, and `onFileComplete` would fire after the caller had already cleaned up. Instead, nothing new starts after a failure, uploads in flight finish, and the call rejects with the failure that stopped it.

Aggregate progress is byte-weighted, so a 40 MB video and a 40 kB thumbnail do not contribute equally to the bar.

## Bundle size

| Entry point       | Gzipped  | Contents                              |
| ----------------- | -------- | ------------------------------------- |
| `uplifty`         | ~4.8 kB  | Client, XHR redeemer, errors, MIME    |
| `uplifty/server`  | ~10.3 kB | Every provider. An app that imports only `S3` ships ~4.6 kB |
| `uplifty/react`   | ~5.6 kB  | `useUpload` + the client it wraps     |

Zero runtime dependencies. `sideEffects: false` and separate entry points mean a browser bundle importing only `uplifty` never sees a byte of the server code. Budgets are asserted in CI, so a regression fails the build instead of quietly tripling what visitors download.

## Trade-offs, stated plainly

**What this design costs:**

- **No server-side transformation.** Bytes never reach you, so you cannot resize an image or strip EXIF in the upload path. Do it afterwards, triggered by an S3 event — see [recipes](recipes.md#post-upload-processing).
- **You must handle orphans.** A client can mint a ticket and vanish, or upload without telling you. Lifecycle rules on a `tmp/` prefix, or reconciliation against storage events, are the answer.
- **CORS is now your problem.** It is the single most common first-integration failure, which is why [troubleshooting](troubleshooting.md) leads with it.
- **Single-shot PUT.** No multipart yet, so genuinely huge files (multi-gigabyte) have no resume. Tracked as an open issue.

**What it buys:** your server never touches file bytes, so upload throughput is independent of your infrastructure, and a serverless function with a 4 MB body limit can accept 5 GB files.

## Further reading

- [SECURITY.md](../SECURITY.md) — threat model and reporting
- [API reference](api.md)
- [DEVLOG.md](../DEVLOG.md) — decisions and the reasoning behind them
