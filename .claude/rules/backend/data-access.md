---
paths:
  - "**/*.ts"
  - "**/*.js"
  - "**/*.java"
  - "**/*.kt"
  - "**/*.go"
  - "**/*.sql"
  - "**/*.prisma"
---
# Data Access (all databases)

> Engine-specific rules: `postgres/`, `mysql/`, `mongodb/`. Migration how-to: `database-migrations` skill.

## Queries
- Fetch only what you need: explicit columns/projection (no `SELECT *` / full documents in hot paths), only the relations you use.
- Every query on a list/collection MUST be bounded (`LIMIT`, pagination, batch size). No "load all rows then filter in code".
- **No N+1.** Never query inside a loop over results. Use a join/`IN (...)` batch/`$in`, the ORM's eager-fetch for *that* query (fetch join, `include`, `Preload`, `@EntityGraph`), or a DataLoader.
  ```ts
  // BAD: 1 + N queries
  for (const u of users) u.orders = await orderRepo.findByUserId(u.id)
  // GOOD: 2 queries
  const orders = await orderRepo.findByUserIds(users.map(u => u.id))
  ```
- Raw SQL is allowed when the ORM gets in the way — but always parameterized, never string-built from input. Dynamic identifiers (sort column, table) come from a whitelist map.
- Index for the query patterns that exist (filter + sort columns, FKs, unique business keys). Don't add indexes speculatively; every index costs writes. Check the plan (`EXPLAIN`) for queries on large tables.

## Integrity lives in the database
- Uniqueness, FKs, NOT NULL, CHECK, enum/state constraints MUST be enforced by the DB (unique index / schema validator), not only by an application "check then insert" — that check races.
- Handle the constraint violation and map it to a domain error (e.g. unique violation → 409 `EMAIL_ALREADY_USED`).

## Transactions
- Boundary = one business operation, opened in the **service** layer (not controller, not per repository call).
- Use a transaction when ≥2 writes must succeed or fail together, or a read decides a write that must stay valid. Single-statement writes don't need an explicit one.
- Keep transactions short. MUST NOT call external HTTP APIs, publish to a broker, send email, or wait on user input inside a DB transaction → do it after commit, or write an **outbox** row in the same transaction (see `messaging/` rules).
- Know the isolation level you're relying on (PG/MySQL default: Read Committed / Repeatable Read). Retry serialization failures/deadlocks a bounded number of times with backoff — only if the whole transaction is safe to re-run.

## Concurrency (read-check-write is a bug)
Two concurrent requests can both pass the check. Use, in order of preference:
1. **Atomic conditional statement:** `UPDATE accounts SET balance = balance - $1 WHERE id = $2 AND balance >= $1` → check affected rows. Mongo: `updateOne({_id, stock: {$gte: 1}}, {$inc: {stock: -1}})`.
2. **Unique constraint** for "only once" semantics (one active subscription, idempotency key, processed message id).
3. **Optimistic locking** (`version` column / `@Version`) for edit-heavy entities; on conflict → 409 or bounded retry.
4. **Pessimistic lock** (`SELECT … FOR UPDATE`) for short, contended critical sections; lock rows in a consistent order to avoid deadlocks.
5. Distributed lock (Redis) only when none of the above fits — see `redis/` rules.

Consider: double submit, retries from clients/brokers, lost updates on concurrent edits, counters/stock/balances.

## Schema changes
- Only via versioned migrations (Prisma Migrate, TypeORM migrations, Flyway/Liquibase, golang-migrate/goose/Atlas) committed with the code. Never ORM auto-sync (`synchronize: true`, `ddl-auto=update`, GORM `AutoMigrate`) against shared/prod databases.
- Never edit an applied migration; add a new one.
- Zero-downtime by default — **expand → migrate data → contract**: add nullable column/new table → deploy code writing both → backfill in batches → switch reads → drop old in a later release. No rename/drop of a column the running version still uses.
- Large backfills in batches, outside the schema migration transaction; consider lock impact (see engine rules).
- Destructive data changes (DELETE/UPDATE without narrow WHERE, DROP) need explicit user confirmation and a backup/rollback note.

## Deletion & data lifecycle
- Hard vs soft delete is a domain decision. Soft delete → every query and unique index must account for `deleted_at`. Don't add soft delete "just in case".
- Never delete business-critical data (orders, payments, audit) without an explicit requirement.

## Mapping
- Don't expose persistence models (entities/documents) outside the service boundary; map to DTOs.
- Money: integer minor units or `DECIMAL/NUMERIC` — never float/double. Time: store UTC (`timestamptz` / `DATETIME(6)` in UTC / BSON Date).
- Connection pools sized deliberately (not unlimited), with acquire timeout; close/return connections (Go `rows.Close()`, Java try-with-resources).
