---
paths:
  - "**/*.entity.ts"
  - "**/*.ts"
---
# TypeORM

> TypeORM 1.x (0.3 on older projects — check `package.json`). Nest integration & verified recipes: `nestjs-data` skill.

- `synchronize: false` everywhere except throwaway local DBs; schema via migrations (`typeorm migration:generate` → review the SQL → commit). `migrationsRun` at startup only for single-instance apps — prefer a release step.
- Repositories/`DataSource` injected into services or custom repository providers, never controllers.
- Don't load-then-`save()` to update: `save()` re-inserts a concurrently deleted row and overwrites concurrent changes. Use `update({ id, ownerId }, changes)` / query builder and check `affected`.
- Scope by owner/tenant in the `where`, not after loading.
- Relations: no `eager: true` on collections; load per query (`relations`, `leftJoinAndSelect`) and only what's used. Watch N+1 from lazy relations in loops.
- Lists: `take`/`skip` with `order` (deterministic), or keyset via query builder for large tables. `select` needed columns on hot paths.
- Transactions: `dataSource.transaction(async (manager) => …)` — use **that** `manager` for every query inside; short, no external calls. Pessimistic lock: `.setLock('pessimistic_write')`; optimistic: `@VersionColumn` + check.
- Unique violations → catch driver error (`23505` PG / `ER_DUP_ENTRY` 1062 MySQL) → 409.
- Query builder parameters always bound (`.where('u.email = :email', { email })`) — never template-string input into `where`/`orderBy`; whitelist sort columns.
- `bigint`/`decimal` columns come back as strings — keep them as strings or convert deliberately (transformer).
- Entities ≠ API DTOs; never return entities with hidden columns (`select: false` is not a security boundary).
