---
paths:
  - "**/*.sql"
  - "**/*.prisma"
  - "**/migrations/**"
  - "**/db/**"
  - "**/*repository*"
  - "**/*Repository*"
  - "**/*.entity.ts"
  - "**/*Mapper.xml"
---
# MySQL (8.0 / 8.4 LTS, InnoDB)

> Extends `backend/data-access.md`. Depth: `mysql` skill (indexes, locking, online DDL), `database-migrations`. Reviewer: `database-reviewer` agent.

## Schema
- InnoDB only; `utf8mb4` + `utf8mb4_0900_ai_ci` (or project collation) set explicitly on DB/tables. Collation decides case-insensitive uniqueness — know it.
- Primary key: `BIGINT UNSIGNED AUTO_INCREMENT` or ordered binary UUID (`BINARY(16)` with `UUID_TO_BIN(uuid, 1)` / UUIDv7) — never random UUID strings as clustered PK (page splits, bloat).
- Right-sized types: `DECIMAL(p,s)` for money, `DATETIME(6)` stored in UTC (or `TIMESTAMP` aware of 2038/session tz), `TINYINT(1)`/`BOOLEAN`, `JSON` only for flexible attributes (index via generated columns / functional indexes).
- `NOT NULL` by default, FKs where integrity matters (note FK + online schema tools limits), unique indexes for business keys.
- Strict SQL mode (`STRICT_TRANS_TABLES`, `ONLY_FULL_GROUP_BY` — defaults in 8.0); don't rely on silent truncation/implicit conversion.

## Indexes & queries
- InnoDB clusters by PK; secondary indexes carry the PK → keep PK small. Composite indexes follow the leftmost-prefix rule: equality columns first, then range/sort; covering indexes for hot reads.
- Avoid implicit conversions that kill indexes (`WHERE varchar_col = 123`, mismatched collations in joins, functions on indexed columns).
- `EXPLAIN` / `EXPLAIN ANALYZE` (8.0.18+) for new queries on large tables; watch `type=ALL`, `Using filesort`, `Using temporary`.
- No large `OFFSET` → keyset pagination. No `SELECT *`. `LIMIT` on everything user-driven.
- Upsert: `INSERT … ON DUPLICATE KEY UPDATE` with row alias (`AS new … col = new.col`, 8.0.19+; `VALUES()` is deprecated — MariaDB still uses it).

## Transactions & locks
- Default REPEATABLE READ: locking reads (`SELECT … FOR UPDATE`) take **next-key/gap locks** on ranges — keep them on indexed equality lookups, short, and in consistent order; unindexed `FOR UPDATE`/`UPDATE … WHERE` locks far more rows.
- Retry deadlocks (error 1213) and lock wait timeouts (1205) a bounded number of times for idempotent transactions.
- `FOR UPDATE SKIP LOCKED` (8.0+) for queue-like claiming.

## Migrations (online DDL)
- Before ALTER: check for long-running transactions (metadata lock pile-up blocks every query on the table); set a low `lock_wait_timeout` for the DDL session.
- Explicit algorithm: try `ALGORITHM=INSTANT` (add/drop column 8.0.29+, limited row versions per table) → else `ALGORITHM=INPLACE, LOCK=NONE` → large tables that need COPY: gh-ost / pt-online-schema-change (gh-ost has FK limitations).
- Backfills in PK-range batches; replication lag aware.

## Connections
- Pool sized per instance; `maxLifetime` shorter than server `wait_timeout`. JDBC: `rewriteBatchedStatements=true` for batch inserts (IDENTITY ids disable Hibernate insert batching).
