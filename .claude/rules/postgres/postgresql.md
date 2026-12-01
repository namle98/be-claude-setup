---
paths:
  - "**/*.sql"
  - "**/*.prisma"
  - "**/migrations/**"
  - "**/db/**"
  - "**/*repository*"
  - "**/*Repository*"
  - "**/*.entity.ts"
  - "**/query*.sql"
---
# PostgreSQL

> Extends `backend/data-access.md`. Depth: `postgres-best-practices` (queries, indexes, locking, connections), `postgresql-table-design` (types, constraints, partitioning), `database-migrations`. Reviewer: `database-reviewer` agent.

## Schema
- Types: `bigint`/`uuid` ids (UUIDv7 — `uuidv7()` on PG18+, else app-generated — for distributed/sortable ids), `text` (+ CHECK for length) over `varchar(n)`, `timestamptz` always (never `timestamp` without tz), `numeric(p,s)` for money, `jsonb` (not `json`), `boolean`, enums via CHECK or lookup table (PG `enum` is hard to evolve).
- Every table has a primary key; FKs declared with explicit `ON DELETE` behavior; `NOT NULL` by default; uniqueness via unique index (case-insensitive: unique index on `lower(email)` or `citext`).
- `jsonb` only for genuinely flexible attributes; relational data with stable structure gets columns/tables. Index queried jsonb paths (GIN or expression index).
- snake_case, unquoted identifiers; avoid reserved words (`user`, `order`) as table names.

## Indexes & queries
- B-tree on filter/sort/join columns per real query; composite: equality columns first, then range/sort (`(user_id, created_at DESC)`). Partial indexes for hot subsets (`WHERE status = 'PENDING'`). Index FKs used for joins/cascading deletes.
- Verify with `EXPLAIN (ANALYZE, BUFFERS)` on realistic data for new queries on large tables.
- Keyset pagination for large/unbounded lists: `WHERE (created_at, id) < ($1, $2) ORDER BY created_at DESC, id DESC LIMIT $3`.
- Upsert: `INSERT … ON CONFLICT (key) DO UPDATE/NOTHING`; `RETURNING` instead of re-select.
- Queue-like work claiming: `SELECT … FOR UPDATE SKIP LOCKED LIMIT n`.

## Transactions & locks
- Default Read Committed. Use `SELECT … FOR UPDATE` (or `FOR NO KEY UPDATE`) on rows you'll modify based on their read; lock in a consistent order. `SERIALIZABLE` only with retry on `40001`; retry deadlocks `40P01` (bounded).
- Set per-role/app `statement_timeout` and `idle_in_transaction_session_timeout` (not globally — migrations/CIC need longer).
- Advisory locks (`pg_try_advisory_xact_lock`) for app-level mutual exclusion instead of Redis when PG is already the source of truth.

## Migrations (zero-downtime)
- `SET lock_timeout = '3s'` in DDL migrations, retry on failure — avoids queueing behind long transactions and blocking all traffic.
- `CREATE INDEX CONCURRENTLY` / `DROP INDEX CONCURRENTLY` on existing tables — outside a transaction (Flyway auto-detects it — keep it alone in the script, or `executeInTransaction=false` in `V…sql.conf`; goose `-- +goose NO TRANSACTION`, golang-migrate one statement per file, TypeORM `transaction = false`, Prisma alone in its migration file). Drop the INVALID index if it fails.
- New FK/CHECK on big tables: `ADD CONSTRAINT … NOT VALID` then `VALIDATE CONSTRAINT` in a separate step. `SET NOT NULL`: add `CHECK (col IS NOT NULL) NOT VALID` → validate → `SET NOT NULL` → drop check.
- Adding a column with a constant default is instant (PG11+); volatile defaults/type changes rewrite the table — expand/contract instead.
- Backfills in keyset-batched chunks, each its own transaction.

## Connections
- Pool per instance sized to `(max_connections − reserve) / instances`; use PgBouncer (transaction mode) for many instances — then no session state (`SET`, advisory session locks, prepared statements unless PgBouncer ≥ 1.21 `max_prepared_statements` / driver configured).
