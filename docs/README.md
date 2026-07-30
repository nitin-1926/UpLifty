# Uplifty documentation

Direct-to-storage uploads: your server signs, the browser sends, the bytes never pass through you.

## Start here

| Guide                                    | Read it when                                                        |
| ---------------------------------------- | ------------------------------------------------------------------- |
| **[Getting started](getting-started.md)** | You want a working upload in the next fifteen minutes.              |
| **[Connect an S3 bucket](aws-s3-setup.md)** | You have an AWS account and need the bucket, IAM policy, and CORS. |
| **[Providers](providers.md)**            | You use R2, Supabase, MinIO, Backblaze, Wasabi, Tigris, or Spaces.  |

## Reference

| Guide                                 | Contents                                                             |
| ------------------------------------- | -------------------------------------------------------------------- |
| **[API reference](api.md)**           | Every class, option, method, type, and error code.                   |
| **[Architecture](architecture.md)**   | Why the package is split in two, and how SigV4 signing works here.   |
| **[Recipes](recipes.md)**             | Multi-file, drag-and-drop, private files, image galleries, webhooks. |
| **[Server-side uploads](server-side-uploads.md)** | Uploading bytes you already hold on the server — no browser involved. |
| **[Troubleshooting](troubleshooting.md)** | Every error, and what actually causes it.                        |

## Elsewhere in the repo

- [Security model and threat model](../SECURITY.md)
- [Migrating from 1.x](../MIGRATION.md) — **read this before upgrading; it involves rotating credentials**
- [Changelog](../CHANGELOG.md)
- [Contributing](../.github/CONTRIBUTING.md)
- [Runnable examples](../examples/) — vanilla JS, Express, Next.js

## The 60-second version

```mermaid
sequenceDiagram
    participant B as Browser
    participant S as Your server
    participant T as Storage
    B->>S: "I want to upload photo.jpg, 2 MB, image/jpeg"
    S->>S: Check auth, check limits, sign a URL
    S-->>B: UploadTicket
    B->>T: PUT the bytes
    T-->>B: 200 OK
```

```ts
// server
import { S3 } from 'uplifty/server';
const storage = new S3({ accessKeyId, secretAccessKey, region, bucket });
const ticket = await storage.createUploadTicket({ fileName, contentType, size });

// browser
import { Uplifty } from 'uplifty';
const result = await new Uplifty({ getTicket: '/api/upload' }).upload(file);
```
