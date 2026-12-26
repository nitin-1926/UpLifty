#!/usr/bin/env bash
#
# Uplifty packaged-artifact smoke test
# ====================================
# Everything here tests the TARBALL, not the source tree. `npm test` already
# covers the source; this covers the thing consumers actually install — which is
# where `exports` maps, `files` globs, and bundler output go wrong silently.
#
# Checks:
#   1. All three entry points resolve in ESM and in CJS.
#   2. Types resolve for each subpath (a broken `exports.types` is invisible at
#      runtime and breaks every consumer's editor).
#   3. No credential-handling code is reachable from the browser entry point.
#   4. The server entry point does contain the signer (guards against the
#      inverse bug: a boundary check that passes because nothing was built).
#   5. Zero runtime dependencies.
#   6. Gzipped bundle sizes are under budget.
#   7. A real ticket mints with the right algorithm, scope and signed headers.
#      (The signature is verified against AWS's published vector in the unit
#      suite, which can pin the clock; here we check shape, not bytes.)
#
# Usage:
#   scripts/smoke-test.sh [--skip-build]
#
# Exit code 0 = all checks passed. Runs every check before reporting, so one
# failure does not hide the others.

set -uo pipefail   # NOT -e: we want the full report, not the first failure.

SKIP_BUILD=0
for arg in "$@"; do
  case "$arg" in
    --skip-build) SKIP_BUILD=1 ;;
    -h|--help) grep '^#' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown flag: $arg (try --help)"; exit 2 ;;
  esac
done

# Gzipped byte ceilings, not targets: a stray dependency or a bundler config
# regression should fail the build rather than quietly triple what every visitor
# downloads. Roughly 15% headroom over the measured sizes. Raise deliberately,
# in a commit that says why.
#
# BUDGET_SERVER covers the whole server entry, which carries every provider -
# so it overstates what any one consumer pays, and it grows with each provider
# added. BUDGET_SHAKEN below is the number that actually matters: what an app
# ships after its bundler drops the providers it never imported.
readonly BUDGET_BROWSER=5400
readonly BUDGET_SERVER=11200
readonly BUDGET_REACT=6300
readonly BUDGET_SHAKEN=4800

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(dirname "$SCRIPT_DIR")"
cd "$REPO"

if [[ -t 1 ]]; then
  C_RED="$(printf '\033[31m')"; C_GREEN="$(printf '\033[32m')"
  C_BOLD="$(printf '\033[1m')"; C_RESET="$(printf '\033[0m')"
else
  C_RED="" C_GREEN="" C_BOLD="" C_RESET=""
fi

PASSED=0
FAILED=0
pass() { PASSED=$((PASSED + 1)); printf '  %s✓%s %s\n' "$C_GREEN" "$C_RESET" "$1"; }
fail() { FAILED=$((FAILED + 1)); printf '  %s✗%s %s\n' "$C_RED" "$C_RESET" "$1"; }
step() { printf '\n%s%s%s\n' "$C_BOLD" "$1" "$C_RESET"; }

SANDBOX=""
cleanup() { [[ -n "$SANDBOX" ]] && rm -rf "$SANDBOX"; }
# A handler for INT/TERM must exit itself. Without the explicit `exit`, bash runs
# cleanup and then RESUMES at the next statement, so Ctrl-C deleted the sandbox
# and then produced a cascade of bogus failures against the deleted directory.
trap cleanup EXIT
trap 'cleanup; exit 130' INT TERM

# ---------------------------------------------------------------------------
# Build
# ---------------------------------------------------------------------------
if [[ "$SKIP_BUILD" == "0" ]]; then
  step "Building"
  if npm run build >/dev/null 2>&1; then
    pass "npm run build"
  else
    fail "npm run build — aborting, nothing to smoke test"
    exit 1
  fi
else
  echo "Skipping build (--skip-build); using existing dist/"
fi

[[ -f dist/index.js ]] || { echo "FATAL: dist/index.js missing — run without --skip-build"; exit 2; }

# ---------------------------------------------------------------------------
# Static checks on the built bundles
# ---------------------------------------------------------------------------
step "Bundle boundary"

# The security property the whole library rests on. If client code ever imports
# from server/, the signer gets inlined into the browser bundle and every
# visitor downloads code that handles secret keys.
#
# Every browser-reachable artifact is checked, not just the ESM one. `exports`
# also ships a .cjs for each entry point, so grepping only dist/index.js left
# three of the four ways a consumer can load this code entirely unguarded.
for artifact in dist/index.js dist/index.cjs dist/react/index.js dist/react/index.cjs; do
  if [[ ! -f "$artifact" ]]; then
    fail "browser artifact $artifact does not exist"
  elif grep -qE 'aws4_request|secretAccessKey|serviceRoleKey|apiToken|api\.cloudflare\.com|object/upload/sign' "$artifact"; then
    fail "$artifact contains server code"
  else
    pass "$artifact has no server code"
  fi
done

# The inverse guard: without this, deleting the signer entirely would make every
# check above pass.
for artifact in dist/server/index.js dist/server/index.cjs; do
  if [[ -f "$artifact" ]] && grep -q 'aws4_request' "$artifact"; then
    pass "$artifact contains the signer"
  else
    fail "$artifact is missing the signer"
  fi
done

step "Dependencies"
dep_count="$(node -p "Object.keys(require('./package.json').dependencies || {}).length")"
if [[ "$dep_count" == "0" ]]; then
  pass "zero runtime dependencies"
else
  fail "expected 0 runtime dependencies, found $dep_count"
fi

step "Bundle size budgets"
check_size() {
  local file="$1" budget="$2" label="$3" size
  # Without this guard a MISSING file gzips to 0 bytes and passes the budget,
  # so deleting a dist file was reported as a green check.
  if [[ ! -f "$file" ]]; then
    fail "$label: $file does not exist"
    return
  fi
  size="$(gzip -9 -c "$file" | wc -c | tr -d ' ')"
  if (( size <= budget )); then
    pass "$label: ${size}B gzipped (budget ${budget}B)"
  else
    fail "$label: ${size}B gzipped EXCEEDS budget ${budget}B"
  fi
}
check_size dist/index.js         "$BUDGET_BROWSER" "browser esm"
check_size dist/index.cjs        "$BUDGET_BROWSER" "browser cjs"
check_size dist/server/index.js  "$BUDGET_SERVER"  "server esm"
check_size dist/server/index.cjs "$BUDGET_SERVER"  "server cjs"
check_size dist/react/index.js   "$BUDGET_REACT"   "react esm"
check_size dist/react/index.cjs  "$BUDGET_REACT"   "react cjs"

# ---------------------------------------------------------------------------
# Install the real tarball into a throwaway consumer
# ---------------------------------------------------------------------------
step "Packaged install"
SANDBOX="$(mktemp -d)"
if ! npm pack --pack-destination "$SANDBOX" >/dev/null 2>&1; then
  fail "npm pack"
  echo; echo "$FAILED failed, $PASSED passed"; exit 1
fi
TARBALL="$(find "$SANDBOX" -name 'uplifty-*.tgz' | head -1)"
pass "packed $(basename "$TARBALL")"

CONSUMER="$SANDBOX/consumer"
REACT_VERSION="$(node -p "require('react/package.json').version")"
TS_VERSION="$(node -p "require('typescript/package.json').version")"
mkdir -p "$CONSUMER"
(
  cd "$CONSUMER"
  npm init -y >/dev/null 2>&1
  # React is an optional peer; install it so the ./react subpath can be loaded.
  # Pinned to what the lockfile resolved, with no install scripts: the release
  # workflow runs this in a job that can mint an npm publish token.
  npm install --ignore-scripts "$TARBALL" "react@$REACT_VERSION" "typescript@$TS_VERSION" >/dev/null 2>&1
) || { fail "npm install of the tarball"; echo; echo "$FAILED failed, $PASSED passed"; exit 1; }
pass "installed into a clean consumer project"

# The installed tree must not carry sources or tests — `files` should have
# trimmed it to dist plus a few markdown files. A bloated tarball is a slow
# install for everyone.
if [[ -d "$CONSUMER/node_modules/uplifty/src" ]]; then
  fail "the published package shipped src/ (check the \"files\" field)"
else
  pass "the published package ships no source"
fi

step "Entry points"
if (cd "$CONSUMER" && node --input-type=module -e "
  import { Uplifty, UpliftyError, isUpliftyError } from 'uplifty';
  import { S3, R2, Supabase, MinIO } from 'uplifty/server';
  const missing = Object.entries({ Uplifty, UpliftyError, isUpliftyError, S3, R2, Supabase, MinIO })
    .filter(([, v]) => typeof v !== 'function')
    .map(([k]) => k);
  if (missing.length) { console.error('not exported:', missing.join(', ')); process.exit(1); }
" 2>&1); then
  pass "ESM: uplifty + uplifty/server"
else
  fail "ESM entry points"
fi

if (cd "$CONSUMER" && node --input-type=commonjs -e "
  const { Uplifty } = require('uplifty');
  const { S3, R2 } = require('uplifty/server');
  const { useUpload } = require('uplifty/react');
  if ([Uplifty, S3, R2, useUpload].some(f => typeof f !== 'function')) process.exit(1);
" 2>&1); then
  pass "CJS: uplifty + uplifty/server + uplifty/react"
else
  fail "CJS entry points"
fi

# ./react imports React, so it can only be loaded where React resolves.
if (cd "$CONSUMER" && node --input-type=module -e "
  import { useUpload } from 'uplifty/react';
  if (typeof useUpload !== 'function') process.exit(1);
" 2>&1); then
  pass "ESM: uplifty/react"
else
  fail "uplifty/react entry point"
fi

step "Exports map integrity"
# TypeScript falls through a broken `types` condition to the sibling .d.ts next
# to the `import` target, so a wrong types path passed under bundler, node16 AND
# nodenext. The only reliable check is that every file `exports` points at
# actually exists in the INSTALLED tree — which also catches a `files` omission.
if (cd "$CONSUMER" && node -e '
  const fs = require("fs"), path = require("path");
  const root = "node_modules/uplifty";
  const pkg = require("./" + root + "/package.json");
  const missing = [];
  const walk = (value, trail) => {
    if (typeof value === "string") {
      if (value.startsWith("./") && !fs.existsSync(path.join(root, value))) missing.push(trail + " -> " + value);
    } else if (value && typeof value === "object") {
      for (const key of Object.keys(value)) walk(value[key], trail + "." + key);
    }
  };
  walk(pkg.exports, "exports");
  for (const field of ["main", "module", "types"]) {
    if (pkg[field] && !fs.existsSync(path.join(root, pkg[field]))) missing.push(field + " -> " + pkg[field]);
  }
  if (missing.length) { console.error(missing.join("\n")); process.exit(1); }
' 2>&1); then
  pass "every exports/main/module/types target exists in the installed package"
else
  fail "exports map points at files that are not in the tarball"
fi

step "Type resolution"
# A broken exports.types map is invisible at runtime but breaks every
# consumer's editor and `tsc`. Resolve it the way a bundler-mode consumer does.
(
  cd "$CONSUMER"
  cat > tsconfig.json <<'JSON'
{
  "compilerOptions": {
    "module": "esnext",
    "moduleResolution": "bundler",
    "target": "es2022",
    "lib": ["es2022", "dom"],
    "strict": true,
    "noEmit": true,
    "jsx": "react-jsx",
    "skipLibCheck": true
  },
  "include": ["probe.ts"]
}
JSON
  cat > probe.ts <<'TS'
import { Uplifty, type UploadTicket, type UploadResult } from 'uplifty';
import { S3, R2 } from 'uplifty/server';
import { useUpload } from 'uplifty/react';

const client: Uplifty = new Uplifty({ getTicket: '/api/upload' });
const store = new S3({ accessKeyId: 'a', secretAccessKey: 'b', region: 'us-east-1', bucket: 'c' });
const edge = R2({ accountId: 'a', accessKeyId: 'b', secretAccessKey: 'c', bucket: 'd' });

export const check = async (file: File): Promise<UploadResult> => {
  const ticket: UploadTicket = await store.createUploadTicket({
    fileName: file.name,
    contentType: file.type,
    size: file.size,
  });
  void ticket.expiresAt;
  void edge;
  void useUpload;
  return client.upload(file);
};
TS
) >/dev/null 2>&1
if (cd "$CONSUMER" && npx --no-install tsc -p tsconfig.json 2>&1); then
  pass "types resolve for all three subpaths under moduleResolution: bundler"
else
  fail "type resolution (run tsc in the sandbox to see the errors)"
fi

# A CommonJS project on node16 resolution is the strict case: with one `types`
# path for both conditions, TypeScript read the ESM declarations and refused the
# import outright (TS1479), while bundler mode above passed.
mkdir -p "$CONSUMER/cjs"
printf '{"type":"commonjs"}' > "$CONSUMER/cjs/package.json"
cp "$CONSUMER/probe.ts" "$CONSUMER/cjs/probe.ts"
if (cd "$CONSUMER" && npx --no-install tsc --noEmit --strict --skipLibCheck --target es2022 \
      --lib es2022,dom --module node16 --moduleResolution node16 cjs/probe.ts 2>&1); then
  pass "types resolve for a CommonJS consumer under moduleResolution: node16"
else
  fail "type resolution for a CommonJS consumer under node16"
fi

step "Signing"
# The packaged artifact must still sign correctly after bundling and minifying.
# The exact signature bytes are pinned in the unit suite (which can inject a
# fixed clock); what matters here is that the build did not mangle the algorithm
# name, the credential scope, or the bound headers — all of which a minifier
# touching a string table could plausibly break.
SIGN_OUT="$(cd "$CONSUMER" && node --input-type=module -e "
  import { S3 } from 'uplifty/server';
  const s3 = new S3({
    accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    region: 'us-east-1',
    bucket: 'demo',
  });
  const t = await s3.createUploadTicket({ fileName: 'a b.png', contentType: 'image/png', size: 12 });
  const url = new URL(t.url);
  const signed = url.searchParams.get('X-Amz-SignedHeaders') ?? '';
  const problems = [];
  if (t.method !== 'PUT') problems.push('method is ' + t.method);
  if (url.searchParams.get('X-Amz-Algorithm') !== 'AWS4-HMAC-SHA256') {
    problems.push('algorithm is ' + url.searchParams.get('X-Amz-Algorithm'));
  }
  if (!/^AKIAIOSFODNN7EXAMPLE\/[0-9]{8}\/us-east-1\/s3\/aws4_request$/.test(url.searchParams.get('X-Amz-Credential') ?? '')) {
    problems.push('credential scope is ' + url.searchParams.get('X-Amz-Credential'));
  }
  if (url.searchParams.get('X-Amz-Expires') !== '900') problems.push('expires is ' + url.searchParams.get('X-Amz-Expires'));
  if (!signed.includes('content-type')) problems.push('content-type not signed');
  if (!signed.includes('content-length')) problems.push('content-length not signed');
  // XHR refuses to set these; leaving them in ticket.headers would throw in the browser.
  for (const h of ['host', 'content-length']) {
    if (Object.keys(t.headers ?? {}).some(k => k.toLowerCase() === h)) problems.push(h + ' leaked into ticket.headers');
  }
  if (url.searchParams.get('X-Amz-Signature')?.length !== 64) problems.push('signature is not 64 hex chars');
  if (!t.key.includes('.png')) problems.push('key lost its extension');
  console.log(problems.length ? 'FAIL: ' + problems.join('; ') : 'OK');
" 2>&1)"
if [[ "$SIGN_OUT" == "OK" ]]; then
  pass "ticket mints with content-type + content-length bound into the signature"
else
  fail "ticket shape: $SIGN_OUT"
fi

# ---------------------------------------------------------------------------
# Adding a provider grows the server entry for everyone who reads the file size,
# but not for anyone who bundles: the adapters are independent classes and the
# package sets `sideEffects: false`, so a consumer importing only `S3` should
# ship none of Cloudflare Images or Supabase native. That is a promise worth a
# test, because a single top-level side effect anywhere in the module graph
# silently breaks it and nothing else here would notice.
step "Tree-shaking"
ESBUILD="$REPO/node_modules/.bin/esbuild"
if [[ ! -x "$ESBUILD" ]]; then
  fail "esbuild not found at $ESBUILD (it ships with tsup; run npm ci)"
else
  cat > "$CONSUMER/only-s3.mjs" <<'JS'
import { S3 } from 'uplifty/server';
console.log(typeof S3);
JS
  if (cd "$CONSUMER" && "$ESBUILD" only-s3.mjs --bundle --format=esm \
        --platform=neutral --minify --outfile=shaken.js) >/dev/null 2>&1; then
    LEAKED=""
    for marker in imagedelivery.net api.cloudflare.com 'object/upload/sign'; do
      grep -qF "$marker" "$CONSUMER/shaken.js" && LEAKED="$LEAKED $marker"
    done
    if [[ -n "$LEAKED" ]]; then
      fail "an S3-only bundle still carries:$LEAKED — a side effect is defeating tree-shaking"
    else
      pass "S3-only bundle drops every non-S3 provider"
    fi

    SHAKEN_SIZE="$(gzip -c "$CONSUMER/shaken.js" | wc -c | tr -d ' ')"
    if (( SHAKEN_SIZE <= BUDGET_SHAKEN )); then
      pass "S3-only bundle: ${SHAKEN_SIZE}B gzipped (budget ${BUDGET_SHAKEN}B)"
    else
      fail "S3-only bundle: ${SHAKEN_SIZE}B gzipped EXCEEDS budget ${BUDGET_SHAKEN}B"
    fi
  else
    fail "esbuild could not bundle an S3-only consumer"
  fi
fi

# ---------------------------------------------------------------------------
step "Summary"
if (( FAILED == 0 )); then
  printf '  %s%d passed, 0 failed%s\n\n' "$C_GREEN" "$PASSED" "$C_RESET"
  exit 0
fi
printf '  %s%d failed%s, %d passed\n\n' "$C_RED" "$FAILED" "$C_RESET" "$PASSED"
exit 1
