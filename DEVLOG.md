# DEVLOG

Durable record of decisions, tradeoffs and reasoning. The diff shows _what_ changed; this file records _why_, including the approaches that were rejected.

Newest entry first.

---

## Log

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
