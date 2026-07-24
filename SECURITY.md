# Security Policy

## Supported versions

| Version | Supported                 |
| ------- | ------------------------- |
| 2.x     | ✅                        |
| 0.1.x   | ❌ Unsupported — see below |
| 1.x     | ❌ Unsupported — see below |

## 1.x is unsafe by design

Uplifty 1.x required AWS credentials to be passed to a class constructed in browser code, which placed them in the public JavaScript bundle. There is no patch for this; the design was wrong. 1.x will be deprecated on npm when 2.0.0 publishes.

**If you shipped a 1.x integration:**

1. Rotate the IAM access key immediately.
2. Review CloudTrail for `PutObject`, `DeleteObject` and `ListBucket` activity you cannot account for.
3. Audit the bucket for unexpected objects and your bill for unexpected transfer.
4. Upgrade following [MIGRATION.md](./MIGRATION.md).
