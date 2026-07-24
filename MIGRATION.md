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
| `@aws-sdk/*` dependencies (~2 MB)                  | Zero dependencies (3.9 kB gzipped in the browser)                                      |
| `StorageType` enum, `S3StorageConfig`              | Provider classes and presets: `S3`, `R2`, `Spaces`, `Supabase`, …                      |
| AWS S3 only                                        | 8 S3-compatible providers                                                              |
| No cancel, no retry, unused `maxConcurrentUploads` | `AbortSignal`, retry with backoff, working concurrency limit                           |
| `getPresignedUrl()` declared but never implemented | Presigned URLs are the entire mechanism                                                |
| Same filename overwrote existing objects           | Every generated key carries a UUID                                                     |
| Node only, ESM only                                | Node 18+, Bun, Deno, Workers, Edge; ESM **and** CJS                                    |
