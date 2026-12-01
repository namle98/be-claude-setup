# Git & Review

> Adapted from ECC `rules/common/{git-workflow,code-review}.md` (MIT).

## Commits
- Conventional Commits: `<type>(<scope>): <description>` — types `feat fix refactor perf test docs chore ci build`. Match the repo's existing history if it differs.
- One logical change per commit; focused, reviewable diffs.
- Never commit: secrets, `.env`, build output (`dist/ target/ build/ bin/`), logs, local IDE files, generated code the project regenerates in CI.
- Commit/push/open PRs only when the user asks. Never force-push shared branches, never rewrite published history.

## Schema & contract changes
- DB schema changes only through a new migration file. Never edit a migration that has been applied/merged — add a new one.
- Breaking API/event changes need a versioning or expand→migrate→contract plan in the PR description.

## Review (self-review before reporting done, and for PRs)
| Severity | Meaning | Action |
|---|---|---|
| CRITICAL | security hole, data loss/corruption, broken auth, money error | block — fix now |
| HIGH | bug, race condition, missing error handling, N+1 on hot path, missing migration | fix before merge |
| MEDIUM | maintainability, missing test for important path | fix or justify |
| LOW | style, naming | optional |

Checklist: correctness of business logic · authz on every resource access · input validation · transaction/concurrency safety · error handling & logging · queries (N+1, index, unbounded) · backward compatibility · tests for changed behavior.

Agents: `code-reviewer` (general), `security-reviewer` (auth, input, secrets), `database-reviewer` (SQL, schema, migrations), language reviewer (`typescript-reviewer` / `java-reviewer` / `go-reviewer`), `silent-failure-hunter` (swallowed errors, bad fallbacks).
