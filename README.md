<div align="center">

# Uplifty

**Direct-to-storage file uploads from the browser.**
Your server mints a signed ticket. The browser sends the bytes straight to storage. Your credentials never leave your server, and the files never touch it.

[![CI](https://github.com/nitin-1926/UpLifty/actions/workflows/ci.yml/badge.svg)](https://github.com/nitin-1926/UpLifty/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/uplifty.svg)](https://www.npmjs.com/package/uplifty)
[![bundle size](https://img.shields.io/bundlephobia/minzip/uplifty?label=browser%20gzipped)](https://bundlephobia.com/package/uplifty)
[![zero dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)](package.json)
[![types](https://img.shields.io/badge/types-included-blue)](https://www.typescriptlang.org/)
[![license](https://img.shields.io/npm/l/uplifty.svg)](LICENSE)

[Quick start](#quick-start) · [Documentation](docs/) · [Connect an S3 bucket](docs/aws-s3-setup.md) · [Architecture](docs/architecture.md) · [API](docs/api.md)

</div>

---

## The problem

Uploading a file to cloud storage from a web app has exactly one safe shape, and every team rebuilds it from scratch:

```mermaid
flowchart LR
    subgraph bad ["❌ Proxying through your server"]
        direction LR
        B1[Browser] -->|100 MB| S1[Your server]
        S1 -->|100 MB again| T1[(Storage)]
    end

    subgraph good ["✅ Direct to storage"]
        direction LR
        B2[Browser] -.->|"a few bytes<br/>(ask for a ticket)"| S2[Your server]
        B2 -->|100 MB, once| T2[(Storage)]
    end
```

Proxying burns your bandwidth, your memory, and your request timeout on bytes you only forward. Direct upload avoids all three — but doing it safely means presigned URLs, SigV4 signing, CORS, progress tracking, retries, and cancellation. That is a week of work per project, and the failure mode of getting it wrong is leaked credentials.

Uplifty is that week, packaged.

## How it works

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser<br/>(uplifty)
    participant S as Your server<br/>(uplifty/server)
    participant T as Storage<br/>(S3, R2, Supabase…)

    B->>S: POST /api/upload<br/>{ fileName, contentType, size }
    Note over S: Authenticate the user.<br/>Enforce size + type limits.<br/>Decide the object key.
    S->>S: Sign a presigned URL<br/>(credentials stay here)
    S-->>B: UploadTicket<br/>{ url, headers, key, expiresAt }
    B->>T: PUT the file bytes ──────────►
    Note over B,T: onProgress fires as bytes leave.<br/>Your server is not in this path.
    T-->>B: 200 OK + ETag
    B-->>S: (your code) save `key` to the database
```

The browser half never learns which provider is on the other end. It receives a URL, some headers, and a method — it PUTs the bytes and reports progress. That is the whole contract, and it is why swapping S3 for R2 is a server-side config change with no client rebuild.

## Why the split matters

The package ships as three separate entry points, and that boundary is enforced in CI:

```mermaid
flowchart TB
    subgraph browser ["🌐 Browser bundle"]
        C["<b>uplifty</b><br/>Uplifty client<br/><i>3.9 kB gzipped</i>"]
        R["<b>uplifty/react</b><br/>useUpload hook<br/><i>4.7 kB gzipped</i>"]
        R --> C
    end

    subgraph server ["🔒 Server / edge only"]
        SV["<b>uplifty/server</b><br/>S3 + SigV4 signer<br/><i>5.5 kB gzipped</i>"]
        K["🔑 accessKeyId<br/>🔑 secretAccessKey"]
        SV -.holds.-> K
    end

    C -.->|"UploadTicket (JSON over HTTP)<br/>no import, no coupling"| SV

    style browser fill:#e8f4ff,stroke:#4a90d9
    style server fill:#fff4e6,stroke:#d99b4a
    style K fill:#ffe0e0,stroke:#d94a4a
```

`uplifty` and `uplifty/server` never import each other. They communicate only through the `UploadTicket` JSON contract. CI greps the built browser bundle for signing code and fails the build if any appears — so the credential leak that this architecture prevents cannot be reintroduced by an accidental import.

> **Upgrading from 1.x?** Version 1.0.0 accepted your AWS keys in browser code, which exposed them to every visitor. See [MIGRATION.md](MIGRATION.md) — **rotate those credentials first.**
