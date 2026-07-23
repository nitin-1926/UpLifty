# What does this change?

<!-- One or two sentences. Link the issue it closes: "Closes #12". -->

## Why?

<!-- The problem this solves. If it is a bug fix, what was the root cause? -->

## How was it verified?

<!-- Which tests cover it. If it is a behaviour change, say what would fail without the fix. -->

## Checklist

- [ ] `npm run check` passes (typecheck, lint, tests)
- [ ] Tests added or updated for the changed behaviour
- [ ] `CHANGELOG.md` updated under `## [Unreleased]`
- [ ] Public API changes have TSDoc, and the README reflects them
- [ ] Nothing in `src/client/` or `src/react/` imports from `src/server/`
- [ ] No new runtime dependencies

## Breaking change?

<!-- If yes, describe the migration. If no, delete this section. -->
