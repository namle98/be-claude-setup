# Agent Workflow

How to work in this codebase. Applies to every task.

## Rule priority (when rules conflict)
**Security → Correctness / data integrity → Existing project constraints → Maintainability → Performance → Style.**
- Performance never trades away correctness. Style is never a reason to refactor outside the task.
- The project's `CLAUDE.md` and existing code conventions override kit defaults (`rules/team/stack-defaults.md`), except where that would introduce a security or data-integrity bug — then flag it.

Keywords: **MUST / MUST NOT** = hard rule, breaking it needs an explicit reason in the reply. **SHOULD / SHOULD NOT** = default, deviate when the context justifies it and say why.

## Understand before modifying
- MUST read the code the change touches and trace the real flow (entry point → service → data access → side effects) before editing.
- MUST find existing helpers, base classes, error types, response wrappers, config modules before writing new ones. Reuse beats re-implementation.
- Bug fix → find the root cause. Grep every caller of the function you change; fix it once where all callers route through, not only on the path the ticket names.

## Minimal change
- MUST keep the diff scoped to the task: no drive-by refactors, renames, reformatting of untouched code, or dependency bumps.
- MUST NOT change public contracts (HTTP routes, request/response shape, event schema, DB schema, exported APIs) unless the task requires it. If it does, say so explicitly and keep it backward compatible where possible.
- MUST NOT add a dependency when the stdlib, the framework, or an already-installed library covers it.
- MUST NOT delete code because it *looks* unused — verify (grep, reflection/DI usage, config references, other services).

## No assumptions
- Missing business rule, unclear contract, ambiguous requirement with real consequences → ask. Otherwise pick the conventional default and state it.
- MUST NOT put mock/fake/stub implementations or fake data in production code paths. A placeholder must fail loudly (`throw new Error('not implemented')`), never return fake success.
- MUST NOT invent API contracts, env var names, table/column names, or topic/queue names — find them in the code or ask.

## Production readiness checklist (new or changed code)
Consider, in proportion to the change: validation · authz · error handling · logging (no secrets) · transactions & concurrency · idempotency/retries · performance (N+1, unbounded queries) · config (no hardcoded env values) · backward compatibility · tests.

## Verify before completion
- MUST run what exists and is relevant: format, lint, typecheck/compile, unit tests, affected integration tests, build. See the `verification-loop` skill.
- MUST NOT claim tests/build/lint pass without having run them in this session. Report exactly what ran, what failed (with output), and what was not verified.
- Review your own diff (`git diff`) before reporting done.
- Then run reviewer agents on the changed code (skip only for trivial diffs: < ~10 lines, or tests/docs only):
  | Diff touches | Run |
  |---|---|
  | any production code | `code-reviewer` (always) |
  | authn/authz, guards/filters/middleware, controllers/handlers, user input, secrets/tokens/crypto, uploads, webhooks, outbound URLs, payments | + `security-reviewer` |
  | migrations, schema, SQL/queries, repositories, ORM mappings | + `database-reviewer` |
  Give the reviewer the list of changed files and the task context. Fix CRITICAL/HIGH findings (or explain why not), re-run verification, then report — including what the reviewers flagged and what you deferred.
- A Stop hook (`.claude/hooks/review-gate.mjs`) enforces this: it blocks finishing while code edited in this session has no later review. Set `BE_REVIEW_GATE=off` to disable it.

## What NOT to enforce (anti over-engineering)
These are **not** rules here, do not introduce them unprompted:
- one class/interface/factory per thing; an interface with a single implementation (exception: a deliberate port, e.g. repository/gateway, when the project already uses that pattern)
- Clean/Hexagonal Architecture or DDD layers in a project that doesn't use them
- a cache, a queue, or a transaction "just in case"
- hard limits like "every method < 20 lines" or "100% coverage"
- rewriting legacy code to match these rules while doing an unrelated task
