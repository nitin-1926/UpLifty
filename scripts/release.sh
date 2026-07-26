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
