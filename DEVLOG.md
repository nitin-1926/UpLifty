# DEVLOG

Durable record of decisions, tradeoffs and reasoning. The diff shows _what_ changed; this file records _why_, including the approaches that were rejected.

Newest entry first.

---

## Log

### 2026-12-27 — The allowlist checked a prefix of what it signed

**Context.** A review of the whole codebase, six reviewers in parallel, every finding reproduced before it was fixed.

**The bug that mattered.** `isContentTypeAllowed` split on `;` and compared the first part. The full string went into the signature and onto the object. Browsers split `Content-Type` on commas and obey the last valid type, so `image/png;x=x,text/html` is an image to us and a page to Chrome.

**Rejected: refusing every comma.** It is the obvious fix and I had it planned. `MediaRecorder` emits `video/webm;codecs=vp8,opus`, so it would have broken every in-browser recorder. Also rejected: a strict media-type grammar, for the same value. Instead each comma-separated part containing a `/` must itself be allowed, which over-reads quoted strings on purpose: a false refusal costs an error message, a false pass costs an XSS.

**How it was checked.** Not by reasoning about the MIME spec. 1,482 generated values were served to headless Chrome, recording which ones ran a script. The old check accepted 492 of those that executed; the new one accepts none.

**Lesson.** Validate the exact bytes you emit, not a normalised piece of them.

### 2026-12-27 — "npm serves a stale packument" was a proxy on my own laptop

**Context.** For five months the scripts, the workflow and my notes explained slow-appearing releases as npm's CDN holding a stale package document. 2.1.0 was still missing from `npm view` a day after publishing, and its tarball returned 403.

**The cause.** The 403 carried `server: Aikido Endpoint Protection Proxy`, and the certificate for registry.npmjs.org was issued by it. Endpoint protection on the work laptop blocks packages below a minimum age and removes them from the version list. npm was fine. The July delay was probably the same thing; it can no longer be checked.

**What stays.** Asking the per-version endpoint is still right, whatever the reason the list lags. Only the explanation was wrong.

**Lesson.** The earlier diagnosis rested on `cf-cache-status: HIT`, a header the proxy passes through. Look at who answered, meaning the `server` header and the certificate issuer, before blaming the other end.

### 2026-12-27 — Tests that passed with the feature deleted

**Context.** The testing reviewer mutated the source and ran the suite. Joining signed headers with the wrong separator, sorting the query backwards, dropping multipart progress: all survived.

**Why.** The AWS vector covers a GET with one header, which is the one request this library never makes for an upload. Several client tests asserted `<= 2` where only `2` proves parallelism, or aborted before the XHR existed.

**Decision.** One test writes out the canonical request for a realistic PUT by hand and signs it with `node:crypto`. The size budgets went up with the fixes (browser 4.1 kB to 4.8 kB): ticket validation and deadlines are most of it, and worth the bytes.

### 2026-12-27 — The fixes needed their own review

**Context.** With every test green, a fresh reviewer ran 2.1.0 and the new code side by side on the same inputs. It found regressions the suite could not, because I had written both.

**What it caught.** `timeout: Infinity` became a 1 ms timer. A cached, dead ticket was now sent instead of reported as `expired`. A timed-out resolver was called again while the first call was still minting. `key: null` threw. And the changelog blamed 2.1.0 for a bug it did not have.

**Decision.** `timeout` stays off custom resolvers: we cannot cancel one, only duplicate it.

**Lesson.** For a patch release, the useful test is the old version and the new one on the same input, not the new one against my idea of correct.

### 2026-12-27 — Things the review raised and I left alone

- **`prefix` guards only when the server sets it.** Overriding it per ticket is documented behaviour, and refusing would break callers. The docs that spread a request body were the real defect.
- **`expiresIn` out of range is `config` on S3 but `validation` on the others**, and `createDownloadUrl` takes a number on one and an object on another. Both are inconsistent; both are API changes, so not a patch release.
- **Supabase 403 is `config` even for a row-level-security refusal.** The status cannot tell a bad key from a denied user. Documented instead of guessed.
- **`--allow-dirty` is gone from the release script.** It promised uncommitted work would not ship, then ran the build from that tree. `--stash` does what it claimed.

### 2026-12-09 — Standing up a real Supabase found three bugs my 20 tests could not

**Context.** The Supabase adapter had 20 passing tests, all stubbing `fetch`. The advisor's challenge was blunt and correct: those tests prove my *reading* of the source, nothing more. So I ran `supabase/storage-api` 1.106.1 against `postgres:17` locally and pointed the adapter at it.

**Bug 1, which would have broken every single upload.** The signing route reads `content-type` to pre-check the bucket's MIME allowlist, so I sent it. But the signing POST has no body, and Fastify rejects a content-type it has no parser registered for with `415 FST_ERR_CTP_INVALID_MEDIA_TYPE` *before the handler runs*. Confirmed on a minimal Fastify route shaped like Supabase's. Not a subtle degradation — a 100% failure rate, and every stubbed test was green.

**Bugs 2 and 3, one root cause.** Supabase answers `400` on the wire for failures that are nothing of the kind and puts the real status in the body as a string:

```
400 {"statusCode":"403","error":"Unauthorized","message":"Invalid Compact JWS","code":"AccessDenied"}
400 {"statusCode":"404","error":"not_found","message":"Object not found","code":"NoSuchKey"}
```

So branching on `response.status` reported a bad service-role key as `code: 'upload'` — a server fault — and made `deleteObject()` throw for an object that was already gone, breaking the idempotency its own docstring promised. Both now route through one `parseError` helper, and `err.status` is the status Supabase *meant*.

**The lesson is about the shape of the test, not the count.** Twenty tests at the wrong boundary found nothing; one live round trip found three. A stub encodes my belief about the protocol, so it can only ever confirm it. Where the risk is "did I read the other system right", the test has to talk to the other system. The live run also turned a documented caveat into a measured one: a ticket minted for a 10-byte `image/png` accepted 9000 bytes of `text/html` with a `200`.

**Reproduction, since it is not yet automated.** `postgres:17` with roles `anon`/`authenticated`/`service_role` (the last two needing `BYPASSRLS`) and `supabase_storage_admin` owning the database; `supabase/storage-api` with `DB_INSTALL_ROLES=true`, `STORAGE_BACKEND=file`, and HS256 JWTs whose `role` claim matches. Putting that in CI is follow-up work; Cloudflare Images stays unverified until someone supplies an account, and the docs say so rather than implying parity with the S3 path.

### 2026-12-09 — The fix for the documentation defect was itself stripped by the build

**Context.** The 30 July entry below ends by congratulating itself for putting the server-side-upload explanation in the `@packageDocumentation` comment of `src/server/index.ts`, "because both reviewers reached their conclusion by reading the source". It shipped in 2.0.1.

**It never reached a single consumer.** `grep -rn "upload()" dist/server/` returns nothing. The published `dist/server/index.d.ts` starts straight at `import`. `src/server/index.ts` is pure re-exports, so a leading comment attaches to no declaration and tsup drops it. `src/react/index.ts` keeps its identical block only because an `interface` happens to follow it in the same file.

**Lesson, and it generalises past this bug.** I verified the comment was *written*, not that it was *delivered*. For anything whose whole purpose is to be seen by someone else, the check has to run at the delivery point: `dist/`, the tarball, the installed `node_modules` — not the source file I just edited. The same class of mistake produced the previous entry's sibling: `MIGRATION.md` was referenced from the README for months while `files` excluded it from the tarball.

Moved onto the `S3` class and `createUploadTicket()` JSDoc, and confirmed in `dist/server/index.d.ts` and `.d.cts` before committing. Prepared as 2.0.2, shipped in 2.1.0.

### 2026-12-09 — Two non-S3 providers, and refusing to claim parity for them

**Context.** Added `CloudflareImages` and `SupabaseStorage` (native API). Both were requested as "add Supabase and Cloudflare storage", which the `R2` and `Supabase` presets already covered — the real gap was the non-S3 surface of each.

**The decision that shaped both adapters.** Neither provider's API can bind `content-type` or `content-length` to the URL it hands out. Supabase's upload token is a JWT whose payload is `{ owner, url, upsert, scope }` — the type and size are simply not in it. Cloudflare's `uploadURL` carries no constraints either. So the library's headline security property, the one the README leads with, does not hold for these two.

I could have let the uniform `createUploadTicket()` signature imply otherwise. Instead both module docs, `providers.md`, `api.md` and the changelog state the gap plainly and name the provider's own bucket limits as the real enforcement. An adapter that silently weakens a security guarantee while presenting the same API is worse than no adapter: it converts an informed choice into an invisible regression.

**Rejected:** a per-ticket `expiresIn` on `SupabaseStorage`. The signing route ignores a requested duration and uses the server's `UPLOAD_SIGNED_URL_EXPIRATION_TIME`. An option that silently does nothing is worse than an absent one, so the parameter is absent and the real expiry is read out of the issued token's `exp` instead of assuming the documented 60-second default.

**Read the implementation, not the schema.** Supabase's published response schema for the signing route still advertises `/object/sign/upload/...`; the server returns `/object/upload/sign/...`. Building from the documented example would have shipped a URL that 404s on every upload. Verified every route against `supabase/storage` source. Dropped `x-metadata` support entirely rather than guess at `parseUserMetadata`'s encoding after two attempts failed to locate it — a silently corrupted metadata field is worse than an absent feature.

### 2026-12-09 — A retry that replayed a spent URL, found by reading the retry loop

**Context.** Cloudflare's `uploadURL` is one-shot. While wiring it up I read `src/client/index.ts` rather than assuming the retry path was provider-agnostic.

**The bug.** The loop reuses a ticket across attempts unless it is near expiry or the error explicitly indicts it (`ticket`, `expired`, or a 403). A plain network blip — `code: 'upload'`, no status — keeps the ticket. For a one-shot URL that means attempt two replays a consumed URL and fails for a reason unrelated to the first failure, burying the original error.

Added `UploadTicket.singleUse`; the client now discards such a ticket after *any* failed attempt, since from the client there is no way to tell a blip that never reached the provider from one that did. Consequence worth knowing: a retry lands under a different image id and leaves a draft record behind. That is inherent to one-shot URLs, so it is documented rather than hidden.

### 2026-12-09 — Verifying the security claim instead of asserting it

**Context.** Two reviewers had already called the package thin; #5 (live integration tests) had been open since the start. The unit suite had 121 tests and could not have caught a signer that was self-consistently wrong.

**What the new suite proves that the old one could not.** A ticket signed for 100 bytes, redeemed with 5000, is refused by a real server. A ticket signed for `image/png`, redeemed as `text/html`, is refused. Those are assertions about a remote server's behaviour; no amount of local testing substitutes.

**Finding along the way.** MinIO's images are unreachable from this machine (Docker Hub denies `minio/minio`, quay.io 401s). `adobe/s3mock` pulls but accepts any signature, so the negative tests would *fail* against it while the library behaved correctly — a mock is useless as an oracle for exactly the property under test. Settled on SeaweedFS, which enforces real SigV4, and defaulted the harness to it because it is what I actually verified rather than what would read better in a config file. `UPLIFTY_IT_IMAGE` swaps in MinIO.

**Two guards worth keeping.** The suite throws rather than skips when `CI` is set without a server configured, because a skipped integration job reports green while proving nothing. And the smoke test now bundles an S3-only consumer with esbuild and asserts the other providers vanish: the server entry grew 5575 → 8580 B gzipped, which looks alarming until you measure that a consumer importing only `S3` ships 3727 B. That makes the entry-file budget a weak proxy, so the thing that matters got its own budget — mutation-tested by pinning an adapter with a top-level side effect, which fails it.


### 2026-07-30 — Two reviewers read the source and reached the same wrong conclusion

**Context.** Two independent server-side integrators evaluated v2 within three days. Both concluded it could not upload bytes held on a server — that v2 had dropped v1's `.upload()`. One committed that conclusion to their repo history.

**They were wrong, and it was our fault.** A ticket is a presigned PUT URL plus the headers it was signed with; nothing about it is browser-specific. Verified end-to-end against a capture server: mint a ticket, `fetch(ticket.url, { method, headers, body: bytes })`, done in four lines — the same count v1's `.upload()` took. Node's `fetch` sets `Content-Length` from a `Uint8Array` body, which is exactly why `content-length` is signed but deliberately absent from `ticket.headers`.

When two competent evaluators read the code and independently reach the same wrong conclusion, that is a documentation defect, not a comprehension failure. Added `docs/server-side-uploads.md`, and — more importantly — put the explanation in the `@packageDocumentation` comment of `src/server/index.ts`, because both reviewers reached their conclusion by reading the source, not the docs. Fixing docs alone would have missed them both again.

**The misleading row.** MIGRATION.md's removed-APIs table claimed `sanitizeFileName` and `generateKey` were exported from `uplifty/server`. They are not — `src/server/index.ts` says so explicitly, and the built module exports ten names, neither among them. That false row is the most likely thing that sent the second reviewer on the "API archaeology" they described. A migration guide that misdirects is worse than one that omits: it converts a lookup into a search. Corrected, and the removed-APIs table gained a row mapping v1 server-side `.upload()` to mint-and-redeem.

**Every claim in the new doc was executed before it was written** — `Response.bytes()` availability, `Buffer instanceof Uint8Array`, the exact-`size` requirement, the explicit-key prefix guard, `maxSize` and `allowedContentTypes` firing at mint time, and the generated key shape. Eight assertions, eight verified. Writing a recipe from reading the source is how the wrong four lines get published.

**The footgun is the real finding.** `size` must equal the exact byte length or the provider returns `SignatureDoesNotMatch` — a message that reads like a credentials fault and never is. Documenting a footgun is weaker than removing it, which reframed [#11](https://github.com/nitin-1926/UpLifty/issues/11) from a low-priority convenience into the fix that makes the trap unreachable: a `putObject()` that derives `size` from the body it is about to send. The reviewer's formulation is the one to keep — *a parameter that must equal something else is a parameter that will eventually not*. Also filed [#12](https://github.com/nitin-1926/UpLifty/issues/12) (make the error name its own cause) and [#13](https://github.com/nitin-1926/UpLifty/issues/13) (read-back helpers).

**Lesson.** Same shape as the 2026-07-27 entry, one layer out: I filed #11 at `priority: low` reasoning that a four-line recipe beat a feature. The recipe conclusion was right and the priority was wrong, because I weighed the line count and not the number of ways those four lines can be written incorrectly.

### 2026-07-27 — `engines` was lying: Node 18 never worked

**Context.** Post-release cross-validation. CI on `main` was red on two jobs, and the 2.0.0 approve had returned `201` without the version reaching the registry. Three separate problems, none of them the one being reported.

**1. Node 18 was never supported.** The matrix ran `['18', '20', '22']`; 18 failed 36 of 121 tests with `crypto.randomUUID is unavailable` and `WebCrypto (globalThis.crypto.subtle) is unavailable`, while 20 and 22 passed clean. Node 18 keeps `globalThis.crypto` behind `--experimental-global-webcrypto` — it was only unflagged in Node 19. So `engines: >=18.0.0` was an outright false claim: npm would happily install onto a runtime where every signing path throws, and the error message told the user to upgrade to the exact version they were already on.

**Chose: raise the floor to Node 20, not polyfill down to 18.** The alternative was importing `node:crypto`'s `webcrypto` as a fallback, but that means a Node-specific import inside code whose entire premise is running unchanged on Workers and Edge — it would trade a truthful `engines` field for a conditional-export maze. Node 18 reached end-of-life in April 2025; there is nothing to preserve. Added Node 24 to the matrix at the same time, since that is what users are actually on and nothing was testing it.

**2. The scripts were committed non-executable.** `scripts/release.sh` and `scripts/smoke-test.sh` were mode `100644` in the index. The `chmod +x` in the setup docs only touches the working tree — git stores the bit itself, so a file already committed as 644 stays 644 and lands un-executable on the runner. Fixed with `git update-index --chmod=+x`, and the skill's docs now say so, because `chmod` alone reads as sufficient and isn't.

**3. The run watcher inverted a success into a failure.** `wait_for_staged_release` matched the workflow run by `headSha` and broke on the first hit. Deleting and re-pushing a tag is the documented recovery, and it re-points the tag at the *same commit* — so a stale, already-failed run matched instantly, before ours was created. The previous release genuinely succeeded and the script reported it as failed. Now the run must also have been created after a timestamp stamped immediately before the tag push. Verified against the real runs: filtering from a stamp later than every existing run correctly returns nothing, which is what keeps the loop waiting instead of grabbing history.

**Lesson.** All three shared one shape: a check that could not fail. The Node 18 job was in the matrix but its failure had never been treated as blocking; `chmod` was in the docs but never verified against the index; the run matcher was added specifically to stop watching the wrong run and still watched the wrong run. A gate is only a gate once you have watched it fail.

### 2026-07-27 — Ponytail audit: cut what was never load-bearing

**Context.** A repo-wide simplicity pass, scoped to over-engineering only. Ten findings, all implemented. Every claim was verified by grep or `find` before acting — no cut on suspicion.

**What went, and why it was safe:**

- **The POST/FormData branch in `redeemTicket`**, plus `fields`/`fileField` on `UploadTicket`. Nothing has ever minted a POST ticket — `s3.ts` hardcodes `method: 'PUT'` — and zero tests touched it, yet it shipped to every browser. `method` stays a union rather than a bare string so adding multipart with issue #7 is not a breaking change.
- **Five speculative exports from the server barrel**: `presign`, `generateKey`, `sanitizeFileName`, `assertSafeKey`, `isContentTypeAllowed`. Zero consumers — every use, including the tests, imports the module directly. This is the same "just in case" reasoning I cut three other exports for two turns ago; I stopped one line short then.
- **An `isContentTypeAllowed` re-export marked "for compatibility"** — with a version that has never been published. There was nothing to be compatible with.
- **Three dead `tsconfig` options** (`jsx`, `noFallthroughCasesInSwitch`, `resolveJsonModule`): zero `.tsx` files, zero `switch` statements, zero JSON imports in `src`. The `.prettierrc` `overrides` block and the `.tsx` half of three globs went for the same reason.
- **`@types/react-dom`** — zero references, and `skipLibCheck` means `tsc` never reads it.
- **38 lines of prose in the `release.sh` header**, down to 6. The load-bearing part is the warning not to "fix" a CI failure by publishing locally, kept at the point of temptation; the rest lives here.

**One cut I would reconsider, and said so before making it.** Removing `@vitest/coverage-v8` and `test:coverage` also orphaned the coverage config, so that went too — which means there is now **no coverage measurement at all**. That is a real loss, and it lands one turn after fixing the `exclude` glob that was silently hiding half the library. Justified only because CI never ran it. One `npm i -D @vitest/coverage-v8` away if it turns out to be wanted.

**The largest duplication in the tree was examined and kept**: ~440 differing code lines between `scripts/` here and the skill's `assets/`. A bash template must be copied to be adaptable, and making the skill fetch from GitHub trades a real dependency for a notional saving. The drift note in `SKILL.md` is the mitigation.

**Sizes moved the right way**: 4.0 → 3.9 kB browser, 4.8 → 4.7 kB react. Budgets re-tightened to ~15% headroom, and all six places quoting a size were updated — the numbers had already drifted 48% once, so leaving them stale is a known failure mode here.

**Lesson.** Every one of these was cheap today and permanent after 2.0.0 publishes. Eight of the ten were API surface or config that nothing referenced — the kind of thing that only ever gets removed in the window before the first real consumer exists. The audit was worth running *because* of that window, not despite it.


### 2026-07-27 — Five-lens pre-publish audit, and what it found

**Context.** Before publishing 2.0.0, ran five parallel adversarial reviews over the whole repo: security, shell/CI correctness, library correctness, documentation accuracy, and simplicity. Two of the five proved their findings by mutation rather than by reasoning, which is what made them worth the tokens.

**The most valuable finding was not a bug in the library.** Three of the fourteen smoke-test assertions **could not fail**. Proven by deliberately corrupting a repo copy:

| Mutation | Result before |
| --- | --- |
| `exports["./server"].types` → a path that does not exist | 14 passed, exit 0 |
| `secretAccessKey` appended to `dist/index.cjs` | 14 passed, exit 0 |
| `AWS4-HMAC-SHA256` → `AWS4-HMAC-SHA255` in the signer | 14 passed, exit 0 |

Root causes, all different. The type probe could never work: TypeScript falls through a broken `types` condition to the sibling `.d.ts` next to the `import` target — verified under `bundler`, `node16` **and** `nodenext`. Replaced with an assertion that every path in `exports`/`main`/`module`/`types` exists in the *installed* tree, which also catches a `files` omission. The boundary grep only looked at `dist/index.js`, leaving the three `.cjs`/react artifacts unguarded — now loops all four. And the signing check advertised "matches AWS's published vector" while asserting nothing of the sort; it now pins the algorithm, credential scope and expiry, with the honest note that the byte-exact vector lives in the unit suite where the clock can be fixed. A missing dist file also gzipped to 0 bytes and *passed* its budget. All four mutations now fail; 23 checks, and the gate is worth having.

**A gate that cannot fail is worse than no gate**, because it is read as a guarantee. That is the lesson, and it generalises: any assertion worth writing is worth breaking once to watch it go red.

**Security: one HIGH, and the docs were teaching it.** `createUploadTicket` took an explicit `key` that bypassed prefix scoping entirely, and `docs/recipes.md` shipped `createUploadTicket({ ...request, prefix })` where `request` was `await request.json()`. TypeScript's parameter annotation is erased at runtime, so extra keys pass straight through. A client could POST `{"key":"users/victim/avatar.png","expiresIn":604800}` and get a ticket overwriting another tenant's object with a 7-day lifetime. Fixed on both sides: an explicit `key` must now start with the resolved prefix, and every example and recipe lists fields explicitly instead of spreading. `SECURITY.md` claimed "keys cannot escape their prefix", which was false as written — now scoped to generated keys, with the spread footgun named.

Also hardened: metadata names are validated as RFC 7230 tokens (a `;` was splitting the `SignedHeaders` list S3 parses, a CRLF landed inside a header *name*); control characters are rejected in `contentType` and metadata values; `bucket` and `endpoint` are validated before being concatenated into a host, since `deleteObject` turns that into a request the server actually sends; `expiresIn` rejects NaN and non-integers, because both range comparisons are false for NaN and the resulting `expiresAt: NaN` silently disabled every client-side expiry guard; keys are measured in UTF-8 bytes as S3 measures them; SigV4 header values collapse internal whitespace, without which `text/plain;  charset=utf-8` produced a signature S3 would never accept.

**Library correctness: three HIGH, all reproduced.** `EXTENSION_TYPES` was a plain object literal, so `guessContentType('report.constructor')` resolved up the prototype chain and returned a **function** — truthy, so the fallback never fired, and it then either crashed on `.toLowerCase()` or got silently dropped by `JSON.stringify`. Now null-prototype. The React hook aborted the previous call on a new one but guarded only `controllerRef` against the late rejection, so a superseded call wrote `aborted` over the new call's state — `isUploading: false` mid-flight, with `error` and `results` both populated. Now every post-await write goes through an `isCurrent()` check. And `{ expiresIn: 900, ...options }` let an explicit `undefined` overwrite the default while `Required<>` claimed otherwise.

**One fix I initially got wrong.** The initial ticket fetch sat outside the retry loop, so `isRetryable` classified `ticket` errors as retryable while nothing could ever act on it. Moving it inside surfaced a second question the audit had not asked: a *malformed* ticket is a 200 with the wrong shape, which is a deterministic bug in your handler and will be exactly as wrong next time. It now carries the 2xx status so the existing `isRetryable` logic declines to retry it, rather than adding a special case.

**Simplicity: deleted six permanent API commitments.** `UploadStatus` had zero consumers — the same artifact 1.x's `CANCELLED` was, one refactor later. `deriveSigningKey`, `uriEncode` and `formatDates` were exported "so callers can sign requests this library does not model yet", which the comment itself admitted; `presign` alone is a defensible escape hatch. `redeemTicket`, `resolveContentType` and `DEFAULT_CONTENT_TYPE` were internals. Cheap to remove now, permanent after 2.0.0 publishes. Also: `vitest.config.ts` excluded `src/**/index.ts` from coverage intending "barrels", which silently excluded `client/index.ts` and `react/index.ts` — the retry loop, the worker pool and the entire hook.

**The content-type matcher existed twice, byte-identically**, in `client/index.ts` and `server/keys.ts`, and the server copy had already grown a pointless template literal — the first visible tick of drift. It is the one piece of logic that MUST agree on both halves, because the client check is documented as a fast-fail preview of the server's decision. Now one implementation in `mime.ts`.

**Docs: the CORS advice was wrong in a way three documents repeated.** All of them said to allow `content-length` because "Uplifty signs it, so the browser must be permitted to send it". `Content-Length` is a forbidden header name — scripts cannot set it, the browser sets it itself, and it never appears in `Access-Control-Request-Headers`. Harmless to list, but it sends anyone debugging a CORS failure down a dead path. Also corrected: bundle sizes had drifted 48% in `CHANGELOG` and `MIGRATION`, the per-ticket `prefix` **replaces** rather than nests (four docs taught the opposite, and the IAM policy in the S3 guide would have denied every upload as a result), and `SECURITY.md` asserted a 1.x deprecation that has not happened.

**Judgement call I made against a recommendation.** The security review suggested clamping a per-ticket `expiresIn` to the instance value as a ceiling. Declined: `docs/recipes.md` legitimately raises it for large files, and clamping would break that. The real defect was spreading client input, which is now fixed at the source and in every example — a ceiling would have papered over it while breaking a documented use.

**Lesson.** Five lenses found five disjoint classes of defect; no single reviewer would have caught more than a fifth of this. But the ranking is not what I expected going in — the highest-value finding was in the *test* code, not the product code. Verification that has never been observed failing is not verification.


### 2026-07-27 — Publish via staged release, not a CI token

**Context.** The release pipeline drafted earlier today used the conventional pattern: an `NPM_TOKEN` repo secret, `npm publish --provenance` in CI. My Lord pushed back while creating the token — npm's own UI now warns that 2FA-bypass granular access tokens carry security risk and points at trusted publishing instead — and asked whether publishing locally with 2FA would be better.

**The pushback was right, and the framing was too narrow.** Checked the current state rather than relying on training data:

| Deprecation stage | Effect on 2FA-bypass granular access tokens                                    |
| ----------------- | ------------------------------------------------------------------------------ |
| ~August 2026      | Lose sensitive account, package, and org actions                                |
| ~January 2027     | Lose direct publishing; reduced to staging, which a human must approve          |

So the original pipeline had a expiry date roughly six months out. But the proposed fix — publish locally with an interactive OTP, which is what `claude-code-profile-manager` does — trades one real property for another: **provenance requires an OIDC token that only a cloud CI runner can obtain**, so a local publish can never produce it.

**Decision: staged publishing (GA May 2026) instead of either.** CI runs `npm stage publish` authenticated by trusted publishing (OIDC); the tarball lands in a staging queue nobody can install from; a human approves it with `npm stage approve`, which requires 2FA and explicitly **cannot** be done with an OIDC token. That resolves the trade rather than picking a side:

- no long-lived token exists anywhere — none in CI secrets, none in `~/.npmrc`
- provenance is generated automatically (do not pass `--provenance`; it is implied)
- a compromised workflow or stolen credential can only ever *stage* a version
- the 2FA gate stays on My Lord's own device, which was the actual requirement

**Rejected: parsing `npm stage list` to auto-approve.** The stage id could be scraped and fed straight to `npm stage approve`. Two reasons not to. `npm stage list` is a human-facing format with no documented schema, so a parser would break silently the first time npm reformats it — and writing one against a guessed shape is exactly the confident-wrong-fix failure mode. More importantly, auto-approving defeats the point: the gate exists to make a human look. The script prints the listing and reads the id, and refuses to approve at all under `-y`.

**Kept: a `--local-publish` escape hatch.** A brand-new package cannot use trusted publishing, because the trusted publisher is configured in the package's npm settings and those do not exist until the package does. So the first publish bootstraps by hand, with an interactive OTP and no provenance on that one version. Documented as first-publish-only rather than left as an undocumented fallback someone reaches for on a bad day.

**Verified.** `npm stage` is present on the local npm 11.16.0. Preflight now checks for it and fails loudly if absent, because the failure mode otherwise is a release that completes and then strands a staged version nobody can approve. `release.sh --dry-run` walks the full preflight clean.

**Three bugs found by walking the actual first-release command rather than a generic one.** All were invisible to `--dry-run` on a `patch` bump and would only have surfaced mid-release:

1. **`major` was the wrong bump.** `package.json` already held `2.0.0` and npm only had `0.1.0/0.1.1/1.0.0`, so a `major` bump would have shipped `3.0.0` and skipped v2.0.0 entirely. The intended command is an explicit `2.0.0`.
2. **An explicit same-version bump aborted the run.** `npm version 2.0.0 --allow-same-version` leaves `package.json` untouched, so `git commit` found nothing staged, exited non-zero, and `set -e` killed the release. Now detected with `git diff --cached --quiet` and the commit is skipped, tagging HEAD as-is. This is not an edge case — it is the shape of every first release of a package whose version was set by hand.
3. **`--local-publish` pushed the tag before publishing**, so CI raced ahead and tried to stage a version that was not on the registry yet, with no trusted publisher configured — a guaranteed red run on the bootstrap release. Split `commit_tag_push` into `commit_and_tag` + `push_all` and, in local mode, publish between them. Paired with a new workflow guard that skips staging when the version is already published, the bootstrap tag push is now green and still cuts the GitHub release. That guard also covers the unrelated case of re-pushing a tag after a later step failed.

**Lesson.** Two of the three options here were defensible, which is exactly when it pays to check whether a third exists. "Local publish or CI token" looked like a binary between control and provenance; it was only a binary because both options predated the mechanism that dissolves it. When a trade-off feels forced, check the date on the assumptions. Second lesson, cheaper to learn: a `--dry-run` that exercises a *different* code path from the one you will actually run is not verification. All three bugs above lived in the first-release path specifically.

---

### 2026-07-27 — Release automation, and testing the tarball instead of the source

**Context.** v2.0.0 was verified but unpublishable in any repeatable way: publishing meant remembering a sequence of commands, and `npm test` proved nothing about what consumers would actually install. Took the release setup in `claude-code-profile-manager` as the reference shape.

**What transferred, and what did not.** ccpm is a Go binary with an npm wrapper, so goreleaser, cosign signing, and SBOM generation are all irrelevant here. What did transfer is the shape of `scripts/release.sh`: preflight → plan → confirm → verify → tag → watch → confirm-landed, with `--dry-run`, `--stash`, and `-y`. That structure is package-type-agnostic; the steps inside it are not.

**One deliberate divergence.** ccpm's script runs `npm publish` locally, because its npm package is a thin wrapper around binaries goreleaser already built. Copying that here would have been a downgrade: **npm provenance requires an OIDC token only CI can obtain**, so a local publish silently produces a tarball nobody can trace back to a commit. So `release.sh` never publishes. It pushes a tag, watches `.github/workflows/release.yml` do the publish, then polls the registry to confirm. The script says this in a comment at the top, because the natural instinct on a CI failure is to publish by hand and that would quietly drop provenance.

**The gate that earns its keep: `scripts/smoke-test.sh`.** The reasoning is that unit tests cover the source tree, and every remaining failure mode lives in the gap between "tests pass" and "a consumer can use it" — `exports` maps, `files` globs, bundler output, type resolution. None of that is observable from `npm test`. So the smoke test packs the real tarball, installs it into a throwaway consumer, and asserts fifteen things there, including:

- all three subpaths resolve in **both** ESM and CJS, checked by naming the expected exports so a rename reports which one broke
- **types resolve under `moduleResolution: bundler`** via a probe that constructs the real API — a broken `exports.types` is invisible at runtime and breaks every consumer's editor
- the bundle boundary holds, plus the **inverse** assertion that the server bundle *does* contain the signer (without it, deleting the signer entirely would make the boundary check pass)
- gzipped size budgets, so an accidental dependency fails the build rather than quietly tripling what visitors download
- a real ticket still signs with `content-type` and `content-length` bound in, run against the *packaged* artifact — a minifier mangling a crypto path is not hypothetical

**Rejected: leaving those checks inline in CI.** They already existed as YAML `run:` blocks, which meant they could only be exercised by pushing a commit. Extracting them into one script makes the gate identical locally and in CI, and gives it a name to invoke: `npm run smoke`.

**Verified.** Smoke test passes 15/15. `release.sh patch --dry-run --allow-dirty` walks the full preflight and stops before mutating.

**Superseded within the session — see the entry above.** The first version of this used an `NPM_TOKEN` repo secret and `npm publish --provenance` in CI. The dry run correctly reported the secret was missing, which prompted the question that killed the approach: npm is deprecating the 2FA-bypass tokens that pattern depends on.

**Also.** Rewrote the README around three Mermaid diagrams (the proxy-vs-direct problem, the upload sequence, the enforced package boundary) and added `docs/` — getting-started, aws-s3-setup, providers, api, architecture, recipes, troubleshooting. The AWS guide exists because "what do I actually need to connect a bucket?" is the first question every consumer has, and the honest answer is four values plus a CORS rule plus an IAM policy — which is more than a README section can carry.

**Lesson.** A release script that publishes is easier to write than one that watches CI publish, and it is the wrong shape whenever provenance matters. The convenience and the guarantee are in direct tension; pick the guarantee, and write down why in the place where someone will be tempted to undo it.

---

### 2026-07-27 — v2.0.0: invert the architecture, presign on the server

**Context.** `uplifty@1.0.0` was published as "a frontend file upload library" whose constructor accepted `accessKeyId` and `secretAccessKey` and instantiated an `S3Client` in browser code. That places long-lived AWS credentials in the public JavaScript bundle. The README also documented three methods that did not exist (`uploadFile`, `uploadMultiple`, `FileToUpload`), described `upload()` as single-file when the implementation took an array, and declared `getPresignedUrl()` on the provider interface without ever implementing it — `@aws-sdk/s3-request-presigner` was a dependency that was never imported.

**Prior-art research before committing to a rewrite.** Checked the field first rather than assuming a gap:

| Package                           | Downloads/month | Shape                                                             |
| --------------------------------- | --------------- | ----------------------------------------------------------------- |
| `filepond`                        | 1.14M           | Browser UI widget, no storage knowledge                           |
| `uploadthing`                     | 634k            | SaaS + Next.js file router; presigned but paid and vendor-coupled |
| `flydrive`                        | 225k            | Node-only server abstraction                                      |
| `uppy`                            | 176k            | Browser UI + Companion; you write the presign endpoint            |
| `@tweedegolf/storage-abstraction` | 22k             | Node-only, does have presigned upload URLs                        |
| `@storagesdk/core`                | 3.3k            | New, Node-focused                                                 |
| `smcloudstore`                    | 2.2k            | Stale, presigned GET only                                         |

**Conclusion.** The space is crowded on the server half and crowded on the browser half, and empty at the seam. Every abstraction library is a Node-only "read/write objects" API; every browser library is storage-agnostic and expects a URL you produced yourself. Only UploadThing ships both halves, and it does so as a paid service. So the gap is real, but the framing "unified multi-cloud storage abstraction" is the low-value part — nobody actually migrates S3→Azure mid-product. The valuable part is not rewriting presign-plus-upload machinery in every project.

**Decision.** Two halves joined by one contract:

- `uplifty/server` mints an `UploadTicket` and holds credentials.
- `uplifty` redeems a ticket and holds none.
- `UploadTicket` is transport-neutral — `{ method, url, headers?, fields?, key, publicUrl?, expiresAt }` — so the browser never learns which provider it is talking to. This is the keystone: it is what lets Cloudflare Images (`POST` multipart) and Azure Blob (`PUT` with `x-ms-blob-type`) land later without touching client code.

Subpath exports enforce the split physically, and CI greps the built browser bundle for `aws4_request` and `secretAccessKey` so a future refactor cannot quietly undo it.

**Rejected: browser-client-only, with users supplying `getTicket`.** Smaller and tempting, but it fails the actual goal — reusing this across five projects means hand-writing SigV4 five times. It would also be a worse Uppy.

**Rejected: `@aws-sdk/s3-request-presigner` as an optional peer dependency.** Battle-tested and zero signing bugs to own. Rejected because ~2 MB per consumer, weak edge-runtime support, and — decisively — the AWS SDK cannot sign Azure or GCS, so the planned providers would each need a hand-written signer anyway. The package would end up with two dependency stories and no coherent bundle claim.

**Chose: hand-rolled SigV4 on WebCrypto.** ~150 lines. Zero dependencies, runs on Node 18+/Bun/Deno/Workers/Edge. Defensible because presigning is the narrow subset — offline canonical-string construction plus four chained HMACs, no network, no retry, no XML — and because AWS publishes vectors that make it verifiable rather than merely trusted.

**Testing note worth keeping.** The first draft of `sigv4.test.ts` asserted a signing-key hex constant written from memory. It failed. The end-to-end AWS presigned-signature vector passed at the same time, which already proved the chain correct, and an independent `node:crypto` computation agreed with the implementation — so the constant was wrong, not the code. Replaced it with a differential test against `node:crypto` across four region/service combinations. **Lesson: a crypto test must assert against an external source; a constant you cannot cite is worth less than a second implementation you can run.**

**Bugs fixed that were latent in 1.x, beyond the credential exposure:**

- Generated keys had no unique component, so two users uploading `photo.jpg` silently overwrote each other. Keys now carry a UUID.
- `maxConcurrentUploads` was configurable and never read; `Promise.all` fired everything at once. Now a real worker pool.
- `UploadStatus.CANCELLED` existed in the enum with no cancellation anywhere. Now `AbortSignal` throughout.
- Progress callbacks were wrapped in `setTimeout(…, 0)`, so a progress event could arrive after completion.
- `tsconfig` declared no DOM lib while the entire public API was built on `File`.

**Bug found in my own code during review.** The first `uploadAll` worker pool documented "stops starting new uploads on failure" but did not — `Promise.all` reports the first rejection while other workers keep pulling from the queue. Added a shared `aborted` flag, and a test asserting only one request is sent when the first file fails.

**Scope deliberately deferred**, each now a tracked issue: GCS, Azure Blob, Cloudflare Images, Supabase native API, and multipart/resumable uploads. v2.0 ships S3-family only — one SigV4 signer already reaches AWS S3, R2, Spaces, MinIO, Backblaze, Wasabi, Tigris and Supabase, which is eight backends for one implementation. Single presigned `PUT` caps at 5 GB, which covers images, documents and most video; multipart needs three server endpoints and a part queue, and was not worth doubling v2.0 to get.

**Housekeeping.** `1.x` deprecated on npm with a message naming the credential exposure, since silently shipping a new major would leave pinned users unaware their keys are public.

---

## Format

Each entry: date, what changed, **why**, alternatives considered, and anything that failed on the way. One entry per logically independent change. Cosmetic edits do not need one.
