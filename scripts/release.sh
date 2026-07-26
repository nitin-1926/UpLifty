#!/usr/bin/env bash
# Uplifty release script — version bump, verify, tag, and watch CI publish.
#
# Usage:
#   scripts/release.sh <patch|minor|major|X.Y.Z> [flags]
#
# Examples:
#   scripts/release.sh patch             # 2.0.0 -> 2.0.1
#   scripts/release.sh minor             # 2.0.0 -> 2.1.0
#   scripts/release.sh 3.0.0             # explicit version
#   scripts/release.sh patch --dry-run   # show what would happen, change nothing
#   scripts/release.sh patch -y          # skip the confirmation prompt
#
# What this does (in order):
#   1. Preflight: git/node/npm/gh installed; clean tree; on main; in sync with
#      origin; gh authenticated; target tag unused; CHANGELOG has the version.
#   2. Bumps package.json (and package-lock.json).
#   3. Verifies: typecheck, lint, tests, then the packaged-artifact smoke test.
#   4. Commits "chore: release vX.Y.Z", tags, pushes both.
#   5. Watches the GitHub "Release" workflow, which STAGES the package.
#   6. Walks you through approving the staged version with your 2FA.
#
# THIS SCRIPT DOES NOT PUBLISH, and that is deliberate. The tag push triggers
# release.yml, which runs `npm stage publish` via trusted publishing (OIDC); you
# approve with 2FA from your own machine. Do not "fix" a CI failure by running
# `npm publish` here: provenance needs an OIDC token only a cloud runner can get,
# so a local publish silently ships an unverifiable tarball.
# Full reasoning, and the --local-publish escape hatch: DEVLOG.md.
#
# Any failure aborts. After the tag is pushed, the script tells you where to
# resume from.

set -euo pipefail

readonly REPO_SLUG="nitin-1926/UpLifty"
readonly NPM_PACKAGE="uplifty"
readonly DEFAULT_BRANCH="main"
readonly RELEASE_WORKFLOW="release.yml"
readonly RELEASE_WAIT_TIMEOUT=900  # seconds

# ─────────────────────────────────────────────────────────────────────────────
# UI helpers
# ─────────────────────────────────────────────────────────────────────────────

if [[ -t 1 ]]; then
  C_RED="$(printf '\033[31m')"
  C_GREEN="$(printf '\033[32m')"
  C_YELLOW="$(printf '\033[33m')"
  C_BLUE="$(printf '\033[34m')"
  C_CYAN="$(printf '\033[36m')"
  C_BOLD="$(printf '\033[1m')"
  C_RESET="$(printf '\033[0m')"
else
  C_RED="" C_GREEN="" C_YELLOW="" C_BLUE="" C_CYAN="" C_BOLD="" C_RESET=""
fi

step()  { printf '\n%s▸%s %s%s%s\n' "$C_BLUE" "$C_RESET" "$C_BOLD" "$1" "$C_RESET"; }
info()  { printf '  %s\n' "$1"; }
ok()    { printf '  %s✓%s %s\n' "$C_GREEN" "$C_RESET" "$1"; }
warn()  { printf '  %s!%s %s\n' "$C_YELLOW" "$C_RESET" "$1"; }
fatal() { printf '\n%s✗ %s%s\n' "$C_RED" "$1" "$C_RESET" >&2; exit 1; }
confirm() {
  if [[ "$ASSUME_YES" == "1" ]]; then return 0; fi
  printf '  %s?%s %s [y/N] ' "$C_CYAN" "$C_RESET" "$1"
  local ans; read -r ans
  [[ "$ans" =~ ^[Yy]$ ]]
}

# ─────────────────────────────────────────────────────────────────────────────
# Arg parsing
# ─────────────────────────────────────────────────────────────────────────────

usage() {
  cat <<EOF
Usage: $(basename "$0") <patch|minor|major|X.Y.Z> [flags]

Flags:
  --dry-run       Print planned actions. Does not modify files, commit, tag, or push.
  --local-publish Publish directly from this machine with an interactive 2FA
                  prompt, instead of letting CI stage it. Needed only for the
                  FIRST ever publish of a package. Loses provenance.
  --skip-tests    Skip verification (typecheck / lint / tests / packaged smoke test).
  --stash         Auto-stash uncommitted changes for the release and pop them back
                  when done (even on failure). Releases only the committed subset.
  --allow-dirty   Release with a dirty tree as-is (NOT recommended — uncommitted
                  changes will NOT be in the tag or the published tarball).
  -y, --yes       Skip the confirmation prompt before committing and pushing.
  -h, --help      Show this help.
EOF
}

[[ $# -eq 0 ]] && { usage; exit 1; }

BUMP=""
DRY_RUN=0
SKIP_TESTS=0
ALLOW_DIRTY=0
AUTO_STASH=0
ASSUME_YES=0
LOCAL_PUBLISH=0
APPROVAL_PENDING=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --dry-run) DRY_RUN=1 ;;
    --local-publish) LOCAL_PUBLISH=1 ;;
    --skip-tests) SKIP_TESTS=1 ;;
    --stash) AUTO_STASH=1 ;;
    --allow-dirty) ALLOW_DIRTY=1 ;;
    -y|--yes) ASSUME_YES=1 ;;
    patch|minor|major) [[ -z "$BUMP" ]] || fatal "version given twice: $BUMP and $1"; BUMP="$1" ;;
    v[0-9]*) fatal "drop the leading v: use ${1#v}, not $1" ;;
    [0-9]*)
      # The case pattern is a glob, so it also matches 1.2.3-beta and 1abc.2.3.
      # Reject them here with a message that names the problem.
      [[ "$1" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fatal "not a plain semver version: $1 (prereleases are not supported)"
      [[ -z "$BUMP" ]] || fatal "version given twice: $BUMP and $1"
      BUMP="$1" ;;
    *) fatal "unknown argument: $1" ;;
  esac
  shift
done

[[ -n "$BUMP" ]] || { usage; exit 1; }

if [[ "$AUTO_STASH" == "1" ]] && [[ "$ALLOW_DIRTY" == "1" ]]; then
  fatal "--stash and --allow-dirty are mutually exclusive"
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

readonly STASH_LABEL="uplifty-release-autostash-$$"

# ─────────────────────────────────────────────────────────────────────────────
# Auto-stash (only when --stash is passed)
# ─────────────────────────────────────────────────────────────────────────────

STASH_PUSHED=0

pop_stash_on_exit() {
  local exit_code=$?
  [[ "$STASH_PUSHED" == "1" ]] || exit "$exit_code"
  echo
  step "Restoring stashed changes"
  local stash_ref
  stash_ref="$(git stash list --format='%gd %s' | awk -v label="$STASH_LABEL" '$0 ~ label {print $1; exit}')"
  if [[ -z "$stash_ref" ]]; then
    warn "could not find the auto-stash ($STASH_LABEL) — did you pop it manually?"
    exit "$exit_code"
  fi
  if git stash pop --index "$stash_ref" 2>&1; then
    ok "restored working tree from $stash_ref"
  else
    warn "stash pop was refused — your work is safe in $stash_ref"
    warn "restore with: git checkout -- package.json package-lock.json && git stash pop --index $stash_ref"
  fi
  exit "$exit_code"
}

# ─────────────────────────────────────────────────────────────────────────────
# Version helpers
# ─────────────────────────────────────────────────────────────────────────────

current_version() {
  node -p "require('./package.json').version"
}

bump_semver() {
  local cur="$1" level="$2"
  if [[ "$level" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    printf '%s' "$level"
    return
  fi
  local major minor patch
  IFS='.' read -r major minor patch <<<"$cur"
  case "$level" in
    patch) patch=$((patch + 1)) ;;
    minor) minor=$((minor + 1)); patch=0 ;;
    major) major=$((major + 1)); minor=0; patch=0 ;;
    *) fatal "invalid bump level: $level" ;;
  esac
  printf '%d.%d.%d' "$major" "$minor" "$patch"
}

write_version() {
  # `npm version` without git side effects. Updates package.json AND
  # package-lock.json, which a hand-rolled sed would leave stale.
  npm version "$1" --no-git-tag-version --allow-same-version >/dev/null
}

# ─────────────────────────────────────────────────────────────────────────────
# Preflight
# ─────────────────────────────────────────────────────────────────────────────

preflight() {
  step "Preflight checks"

  for tool in git node npm gh; do
    command -v "$tool" >/dev/null 2>&1 || fatal "$tool is not installed or not on PATH"
  done
  ok "git, node, npm, gh are installed"

  [[ -d .git ]] || fatal "not a git repo"
  ok "inside a git repo ($REPO_ROOT)"

  local node_major
  node_major="$(node -p "process.versions.node.split('.')[0]")"
  (( node_major >= 18 )) || fatal "node >= 18 required, found $(node --version)"
  ok "node $(node --version)"

  local branch
  branch="$(git rev-parse --abbrev-ref HEAD)"
  [[ "$branch" == "$DEFAULT_BRANCH" ]] \
    || fatal "currently on '$branch'; release must be cut from '$DEFAULT_BRANCH'"
  ok "on branch $DEFAULT_BRANCH"

  if [[ -n "$(git status --porcelain)" ]]; then
    if [[ "$AUTO_STASH" == "1" ]]; then
      info "working tree is dirty; stashing for the release (will pop on exit)..."
      git stash push --include-untracked --message "$STASH_LABEL" >/dev/null \
        || fatal "git stash push failed; aborting"
      STASH_PUSHED=1
      trap pop_stash_on_exit EXIT
      ok "stashed uncommitted changes as \"$STASH_LABEL\""
      [[ -z "$(git status --porcelain)" ]] \
        || fatal "working tree still dirty after stash — refusing to proceed"
    elif [[ "$ALLOW_DIRTY" == "1" ]]; then
      warn "working tree is dirty; --allow-dirty set (uncommitted changes will NOT ship)"
    else
      git status --short >&2
      fatal "working tree is not clean — commit what you want to release, then re-run with --stash to set the rest aside"
    fi
  else
    ok "working tree is clean"
  fi

  info "fetching origin..."
  git fetch origin --tags --quiet
  local local_sha remote_sha
  local_sha="$(git rev-parse HEAD)"
  remote_sha="$(git rev-parse "origin/$DEFAULT_BRANCH")"
  [[ "$local_sha" == "$remote_sha" ]] \
    || fatal "local $DEFAULT_BRANCH is not in sync with origin/$DEFAULT_BRANCH; pull/push first"
  ok "in sync with origin/$DEFAULT_BRANCH"

  gh auth status >/dev/null 2>&1 || fatal "gh CLI is not authenticated — run 'gh auth login'"
  ok "gh CLI is authenticated as $(gh api user --jq '.login' 2>/dev/null || echo '?')"

  # `npm stage` arrived in npm 11. Without it there is no way to approve what
  # CI stages, so the release would complete and then strand the version.
  if npm stage --help >/dev/null 2>&1; then
    ok "npm $(npm --version) supports 'npm stage'"
  else
    fatal "this npm ($(npm --version)) has no 'npm stage' subcommand — upgrade with 'npm i -g npm@latest'"
  fi

  # Approving a staged version, and publishing locally, both need an
  # interactive npm session. CI needs no token at all: it authenticates with a
  # short-lived OIDC token via trusted publishing.
  local npm_user
  if npm_user="$(npm whoami 2>/dev/null)"; then
    ok "npm logged in as $npm_user"
  elif [[ "$LOCAL_PUBLISH" == "1" ]]; then
    fatal "not logged in to npm — run 'npm login' (--local-publish publishes from here)"
  else
    warn "not logged in to npm — you will need 'npm login' to approve the staged version"
  fi

  [[ -f package.json ]] || fatal "missing package.json"
  ok "package.json present"
}

check_changelog() {
  local new="$1"
  if [[ ! -f CHANGELOG.md ]]; then
    warn "no CHANGELOG.md"
    return
  fi
  if grep -qE "^#+ +\[?v?${new//./\\.}\]?" CHANGELOG.md; then
    ok "CHANGELOG.md has a section for $new"
  else
    warn "CHANGELOG.md has no section for $new — the GitHub release notes will point at a stale changelog"
    confirm "continue anyway?" || fatal "aborted; add the changelog entry first"
  fi
}

check_tag_unused() {
  local tag="$1"
  git rev-parse "$tag" >/dev/null 2>&1 && fatal "tag $tag already exists locally"
  git ls-remote --exit-code --tags origin "$tag" >/dev/null 2>&1 && fatal "tag $tag already exists on origin"
  gh release view "$tag" --repo "$REPO_SLUG" >/dev/null 2>&1 && fatal "GitHub release $tag already exists"
  ok "tag $tag is unused locally, on origin, and on GitHub releases"
}

check_version_unpublished() {
  local new="$1"
  local published
  published="$(npm view "$NPM_PACKAGE@$new" version 2>/dev/null || true)"
  if [[ -n "$published" ]]; then
    fatal "$NPM_PACKAGE@$new is already on the npm registry — npm versions are immutable, pick a new one"
  fi
  ok "$NPM_PACKAGE@$new is not yet on npm"
}

# ─────────────────────────────────────────────────────────────────────────────
# Verification
# ─────────────────────────────────────────────────────────────────────────────

# Undo the version bump. Verification failing is the likeliest failure in the
# whole script, and by then package.json and the lockfile are already mutated -
# which made `git stash pop --index` refuse outright, restoring nothing.
restore_version() {
  git checkout -- package.json package-lock.json 2>/dev/null || true
}

run_verification() {
  if [[ "$SKIP_TESTS" == "1" ]]; then
    warn "skipping verification (--skip-tests)"
    return
  fi

  step "Verification"
  trap 'restore_version' ERR

  info "npm run typecheck"
  npm run typecheck --silent
  ok "typecheck green"

  info "npm run lint"
  npm run lint --silent
  ok "lint green"

  info "npm test"
  npm test --silent
  ok "tests green"
  trap - ERR

  # The packaged-artifact gate: builds, packs, installs the tarball into a
  # throwaway consumer, and asserts the entry points, types, bundle boundary,
  # size budgets, and signing all survived the build. Catches the class of bug
  # unit tests structurally cannot — a broken `exports` map ships green.
  info "scripts/smoke-test.sh"
  local smoke_log
  smoke_log="$(mktemp)"
  if bash "$SCRIPT_DIR/smoke-test.sh" >"$smoke_log" 2>&1; then
    ok "packaged smoke test green ($(grep -oE '[0-9]+ passed' "$smoke_log" | head -1))"
    rm -f "$smoke_log"
  else
    printf '%s\n' "----- smoke test output -----" >&2
    cat "$smoke_log" >&2
    rm -f "$smoke_log"
    restore_version
    fatal "packaged smoke test FAILED — aborting. Debug with: scripts/smoke-test.sh"
  fi
}
