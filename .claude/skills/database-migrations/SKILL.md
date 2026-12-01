---
name: database-migrations
description: "Safe database migration patterns: forward-only production changes, expand-contract renames, concurrent indexes, lock timeouts, NOT VALID constraints, keyset backfills, MySQL online DDL, and per-tool workflows for Prisma, TypeORM, Flyway, goose, and golang-migrate. Use when writing a schema or data migration, adding a column or index to a large table, planning a rollback, or preparing a zero-downtime deploy."
metadata:
  origin: ECC
---

# Database Migration Patterns

Safe, reversible database schema changes for production systems.

## When to Activate

- Creating or altering database tables
- Adding/removing columns or indexes
- Running data migrations (backfill, transform)
- Planning zero-downtime schema changes
- Setting up migration tooling for a new project

## Core Principles

1. **Every change is a migration** — never alter production databases manually
2. **Migrations are forward-only in production** — rollbacks use new forward migrations
3. **Schema and data migrations are separate** — never mix DDL and DML in one migration
4. **Test migrations against production-sized data** — a migration that works on 100 rows may lock on 10M
5. **Migrations are immutable once deployed** — never edit a migration that has run in production

## Migration Safety Checklist

Before applying any migration:

- [ ] Migration has both UP and DOWN (or is explicitly marked irreversible)
- [ ] Lock modes and expected hold times reviewed; use concurrent operations where supported
- [ ] On populated tables, new columns are nullable or have defaults compatible with their constraints
- [ ] Indexes created concurrently (not inline with CREATE TABLE for existing tables)
- [ ] DDL runs with a short `lock_timeout` (PG) / `lock_wait_timeout` (MySQL) and a retry
- [ ] Schema is changed only via migrations: no `prisma db push`, TypeORM `synchronize`, GORM `AutoMigrate`, or `ddl-auto=update` in prod
- [ ] Data backfill is a separate migration from schema change
- [ ] Tested against a copy of production data
- [ ] Rollback plan documented

## PostgreSQL Patterns

### Adding a Column Safely

```sql
-- Nullable column: no table rewrite, but takes ACCESS EXCLUSIVE lock
ALTER TABLE users ADD COLUMN avatar_url TEXT;

-- PostgreSQL 11+: a non-volatile default avoids a table rewrite
-- Still takes ACCESS EXCLUSIVE lock and may wait for other transactions
ALTER TABLE users ADD COLUMN is_active BOOLEAN NOT NULL DEFAULT true;

-- BAD on a populated table: existing rows would have NULL in the new column
ALTER TABLE users ADD COLUMN role TEXT NOT NULL;
-- Fails with not_null_violation (SQLSTATE 23502); does not backfill existing rows
```

Avoiding a table rewrite does not mean avoiding locks. These `ADD COLUMN`
operations take an `ACCESS EXCLUSIVE` lock, held until the transaction ends.
Keep the transaction short and use an appropriate `lock_timeout` to bound lock
acquisition waits. A volatile default such as `clock_timestamp()` requires a
table rewrite; the PostgreSQL 11+ fast path applies to non-volatile defaults.
Adding a `NOT NULL` column without a default can succeed on an empty table.

Run the self-checking [reproduction SQL](examples/postgres-add-column.sql) on
PostgreSQL 11+:

```bash
psql -X -v ON_ERROR_STOP=1 -f examples/postgres-add-column.sql
```

It uses a temporary table, rolls back the ALTERs, and drops the fixture, checking
lock acquisition, rewrites, and the expected constraint violation.

Reference: [PostgreSQL ALTER TABLE](https://www.postgresql.org/docs/current/sql-altertable.html).

### Adding an Index Without Downtime

```sql
-- BAD: Blocks writes on large tables
CREATE INDEX idx_users_email ON users (email);

-- GOOD: Non-blocking, allows concurrent writes
CREATE INDEX CONCURRENTLY idx_users_email ON users (email);

-- CONCURRENTLY cannot run inside a transaction block.
-- See "CONCURRENTLY and Migration Tools" below.
```

### Renaming a Column (Zero-Downtime)

For a pure rename (both columns represent the same value), use expand-contract.
Keep `username` authoritative until the read cutover:

```sql
-- Step 1: Expand (migration 001)
ALTER TABLE users ADD COLUMN display_name TEXT;

-- Step 2: Deploy app v2: read username, write BOTH columns atomically.
-- Cover every INSERT/UPDATE path, including jobs, imports, and admin tools.
-- Drain old-only writers and their in-flight transactions before backfilling.

-- Step 3: Backfill in bounded primary-key ranges (separate data migration).
-- Example range; advance bounds to cover every existing id.
BEGIN;
SET TRANSACTION ISOLATION LEVEL READ COMMITTED;
SET LOCAL lock_timeout = '2s';
UPDATE users SET display_name = username
WHERE id > 0 AND id <= 10000
  AND display_name IS DISTINCT FROM username;
COMMIT;

-- Step 4: Validate AFTER all ranges complete, while dual writes continue.
-- Require zero mismatches before switching reads.
SELECT count(*) AS mismatched_rows FROM users
WHERE display_name IS DISTINCT FROM username;

-- Step 5: Deploy app v3: read display_name, still write BOTH columns.
-- Keep dual writes throughout the rollback window.

-- Step 6: After the rollback window, stop backfill/reconciliation workers.
-- Transfer required constraints/indexes/dependencies to the new column.
-- Make old-column constraints compatible with new-only INSERTs/UPDATEs.
-- Drain non-app readers of username and their in-flight transactions first.
-- Then deploy app v4 using ONLY display_name; drain remaining old-column users.

-- Step 7: Contract in a separate migration after checking dependencies.
ALTER TABLE users DROP COLUMN username;
```

Commit each range independently; checkpoint only after commit and retry failed
batch transactions. Choose bounds for the actual key space (including zero or
negative IDs if present). `IS DISTINCT FROM` repairs stale non-NULL values and
handles NULL pairs without repeatedly updating them. Do not fetch `username`
into application memory and later write that stale snapshot: copy the target
row's current value in the same `UPDATE`. At Read Committed, concurrent updates
serialize on the row and PostgreSQL rechecks the predicate after waiting.

Deploying dual writes does not repair earlier drift by itself. Finish draining
old-only writers before backfill, and validate parity before read cutover. Once
new-only writes start, the old column may be stale: do not restart this backfill
or roll back to old readers without a reconciliation plan. The timeline below
represents deployment gates, not guaranteed elapsed time or lock-free DDL.

The [self-checking SQL example](examples/postgres-column-rename.sql) reproduces
the stale-value failure and verifies reconciliation, retries, and NULL handling:

```bash
psql -X -v ON_ERROR_STOP=1 -f examples/postgres-column-rename.sql
```

Reference: [PostgreSQL Read Committed behavior](https://www.postgresql.org/docs/current/transaction-iso.html#XACT-READ-COMMITTED).

### Removing a Column Safely

```sql
-- Step 1: Remove all application references to the column
-- Step 2: Deploy application without the column reference
-- Step 3: Drop column in next migration
ALTER TABLE orders DROP COLUMN legacy_status;
```

ORMs that select all mapped columns (JPA, TypeORM, Prisma) break if the column
disappears before the mapping does. Remove the mapping first.

### Large Data Migrations

```sql
-- BAD: Updates all rows in one transaction (long locks, bloat, replica lag)
UPDATE users SET normalized_email = LOWER(email);

-- BAD: `WHERE normalized_email IS NULL LIMIT n` loops forever when LOWER(email)
-- is NULL (row stays NULL, gets picked again) and re-scans the unindexed
-- predicate every batch.

-- GOOD: keyset over primary-key ranges; each range visited exactly once.
-- Run outside a migration transaction (psql autocommit): COMMIT inside DO
-- needs PG11+ and no outer transaction block.
DO $$
DECLARE
  batch  bigint := 10000;
  cur    bigint;
  max_id bigint;
BEGIN
  SELECT min(id) - 1, max(id) INTO cur, max_id FROM users;
  WHILE cur < max_id LOOP
    UPDATE users
       SET normalized_email = LOWER(email)
     WHERE id > cur AND id <= cur + batch
       AND normalized_email IS DISTINCT FROM LOWER(email);
    cur := cur + batch;
    COMMIT;
    -- PERFORM pg_sleep(0.05);  -- throttle if replicas lag
  END LOOP;
END $$;
```

Rows inserted after `max_id` is read must already be written correctly by the
app (deploy the write path first). For long jobs, run from application code
and persist the last finished `cur` so a restart resumes instead of rescanning.

### Lock Timeouts and Retry

Any `ALTER TABLE` queues for `ACCESS EXCLUSIVE`; while it waits, every new
query on the table queues behind it. Bound the wait and retry instead:

```sql
SET lock_timeout = '3s';        -- fail fast instead of blocking all traffic
SET statement_timeout = '15min'; -- optional ceiling for the DDL itself
ALTER TABLE orders ADD COLUMN note TEXT;
```

On `lock_not_available` (SQLSTATE 55P03), retry with backoff (deploy script or
runner loop). Check for blockers first: long transactions in
`pg_stat_activity` (`state = 'idle in transaction'`, old `xact_start`).

### Constraints Without Long Locks

```sql
-- FK / CHECK: add NOT VALID (brief lock, no scan), validate separately.
-- VALIDATE takes SHARE UPDATE EXCLUSIVE: reads and writes continue.
ALTER TABLE orders ADD CONSTRAINT orders_user_fk
  FOREIGN KEY (user_id) REFERENCES users (id) NOT VALID;
ALTER TABLE orders VALIDATE CONSTRAINT orders_user_fk;

-- SET NOT NULL without a full-table scan under ACCESS EXCLUSIVE (PG12+):
ALTER TABLE users ADD CONSTRAINT users_role_not_null
  CHECK (role IS NOT NULL) NOT VALID;
ALTER TABLE users VALIDATE CONSTRAINT users_role_not_null;
ALTER TABLE users ALTER COLUMN role SET NOT NULL;  -- uses the valid CHECK, no scan
ALTER TABLE users DROP CONSTRAINT users_role_not_null;
```

Put `NOT VALID` and `VALIDATE` in separate migrations (or at least separate
transactions) so the short-lock step commits before the long scan starts.

### Failed Concurrent Index Builds

A failed or cancelled `CREATE INDEX CONCURRENTLY` leaves an `INVALID` index
that still slows writes. `IF NOT EXISTS` then skips it silently. Drop and retry:

```sql
SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;
DROP INDEX CONCURRENTLY IF EXISTS idx_users_email;
CREATE INDEX CONCURRENTLY idx_users_email ON users (email);
```

### CONCURRENTLY and Migration Tools

`CREATE/DROP INDEX CONCURRENTLY` fails inside a transaction block. Most tools
wrap each migration in one, and a multi-statement file sent as one query runs
in an implicit transaction. Rule: **one CIC statement per migration, with the
tool's transaction disabled.**

| Tool | How |
|------|-----|
| Prisma | CIC must be the only statement in its `migration.sql` |
| TypeORM | `transaction = false` on the migration class + `migrationsTransactionMode: 'each'` |
| Flyway | PostgreSQL parser auto-detects `CREATE/DROP INDEX CONCURRENTLY` — keep it alone in its script; explicit override: `V5__idx.sql.conf` with `executeInTransaction=false` |
| goose | `-- +goose NO TRANSACTION` at the top of the file |
| golang-migrate | One statement per file (multi-statement file = implicit tx) |

## MySQL (InnoDB) Patterns

```sql
-- Fail fast instead of piling up behind a metadata lock (default is 1 year)
SET SESSION lock_wait_timeout = 5;

-- Before ALTER: any open transaction that touched the table holds its MDL;
-- the ALTER waits on it and every later query waits on the ALTER.
SELECT trx_mysql_thread_id, trx_started, trx_query
FROM information_schema.innodb_trx
WHERE trx_started < NOW() - INTERVAL 30 SECOND;

-- Request the algorithm explicitly: errors instead of silently copying the table
ALTER TABLE orders ADD COLUMN note VARCHAR(255) NULL, ALGORITHM=INSTANT;
-- Not INSTANT-eligible? fall back to online rebuild
ALTER TABLE orders ADD INDEX idx_orders_status (status), ALGORITHM=INPLACE, LOCK=NONE;
```

- `INSTANT` (8.0.29+ for add/drop anywhere) is limited to 64 row versions per
  table; after that INSTANT fails and a rebuild (`OPTIMIZE TABLE` / INPLACE) resets
  it. Check `TOTAL_ROW_VERSIONS` in `information_schema.innodb_tables`.
- INPLACE still takes a brief exclusive MDL at start and end, so `lock_wait_timeout`
  and the long-transaction check still apply. Large INPLACE rebuilds also lag replicas.
- Big tables / hot tables: use **gh-ost** (triggerless, binlog-based, throttles on
  replica lag) or **pt-online-schema-change**. gh-ost does not support tables with
  foreign keys (parent or child); use pt-osc with `--alter-foreign-keys-method` there.

## Prisma (TypeScript/Node.js)

```bash
npx prisma migrate dev --name add_user_avatar   # dev: create + apply
npx prisma migrate dev --create-only --name x   # create, edit SQL by hand
npx prisma migrate deploy                       # CI/prod: apply pending only
npx prisma migrate status
```

```sql
-- prisma/migrations/20260115_add_email_index/migration.sql
-- Only statement in this file; Prisma cannot generate CONCURRENTLY
CREATE INDEX CONCURRENTLY "users_email_idx" ON "users" ("email");
```

Prisma 7 reads the datasource URL from `prisma.config.ts`. See `prisma-patterns`.

## TypeORM 1.x (TypeScript/Node.js)

```bash
npx typeorm migration:generate -d dist/data-source.js src/migrations/AddUserAvatar
npx typeorm migration:create src/migrations/AddEmailIndex
npx typeorm migration:run -d dist/data-source.js       # runs compiled .js
npx typeorm migration:revert -d dist/data-source.js
```

```typescript
// DataSource: migrationsTransactionMode: 'each'  (per-migration tx)
import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddEmailIndex1768435200000 implements MigrationInterface {
  transaction = false; // honored only in 'each' / 'none' mode

  async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE INDEX CONCURRENTLY idx_users_email ON users (email)`);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX CONCURRENTLY IF EXISTS idx_users_email`);
  }
}
```

Review generated migrations: `migration:generate` emits drop+add for renames.
Set `migrationsRun: false` and run migrations as a separate deploy step.

## Flyway (Spring Boot)

```
src/main/resources/db/migration/
  V1__create_users.sql
  V2__add_user_avatar.sql
  V3__idx_users_email.sql
  V3__idx_users_email.sql.conf   # executeInTransaction=false
  R__views.sql                   # repeatable: re-run when checksum changes
```

```yaml
spring:
  flyway:
    enabled: true
    validate-on-migrate: true    # default; keep it
  jpa:
    hibernate:
      ddl-auto: validate         # never update/create in prod
```

- Never edit an applied `V__` script: the checksum mismatch fails `validate`
  on every instance. Fix forward with a new version. `flyway repair` only
  realigns checksums after a deliberate, reviewed change.
- `out-of-order` stays `false` in prod; resolve version collisions in review.
- Prefer a separate migration job/init container over migrating on app startup
  when many replicas start at once (Flyway locks, but startup blocks on it).
- Boot 4 dependencies: `spring-boot-starter-flyway` + `flyway-database-postgresql`
  (or `flyway-mysql`). Policy summary: `.claude/rules/springboot/flyway.md`.

### Data migration with code: Java migration (small/medium data)

Lives in `src/main/java/db/migration/` (same `db/migration` location, class name =
version). Plain JDBC against the schema *as of this version* — never JPA
entities/repositories/services (they evolve; the migration must not).

```java
package db.migration;

import org.flywaydb.core.api.migration.BaseJavaMigration;
import org.flywaydb.core.api.migration.Context;
import java.sql.*;

public class V20261201_1100__Backfill_order_total_cents extends BaseJavaMigration {
  private static final int BATCH = 1_000;

  @Override
  public void migrate(Context context) throws SQLException {
    Connection c = context.getConnection(); // Flyway's transaction (PostgreSQL); don't commit/close it
    long lastId = 0;
    try (PreparedStatement select = c.prepareStatement(
           "SELECT id, total FROM orders WHERE id > ? AND total_cents IS NULL ORDER BY id LIMIT ?");
         PreparedStatement update = c.prepareStatement(
           "UPDATE orders SET total_cents = ? WHERE id = ? AND total_cents IS NULL")) {
      while (true) {
        select.setLong(1, lastId);
        select.setInt(2, BATCH);
        int n = 0;
        try (ResultSet rs = select.executeQuery()) {
          while (rs.next()) {
            lastId = rs.getLong("id");
            update.setLong(1, rs.getBigDecimal("total").movePointRight(2).longValueExact());
            update.setLong(2, lastId);
            update.addBatch();
            n++;
          }
        }
        if (n == 0) break;
        update.executeBatch();
      }
    }
  }
}
```

Keyset on `id` (not `WHERE total_cents IS NULL` alone) so rows that stay NULL
can't loop forever. Everything still runs in ONE transaction and blocks startup
— fine for thousands of rows, not for millions.

### Large backfill: expand → batched job → contract

```
V20261201_1000__add_total_cents.sql        ALTER TABLE orders ADD COLUMN total_cents bigint;   -- expand (instant)
(app release N writes both total and total_cents)
backfill job (not Flyway): keyset batches of 1–5k rows, each its own transaction,
  idempotent (WHERE total_cents IS NULL), resumable from the last id, throttled,
  run as a one-off K8s Job / CommandLineRunner behind a flag; log progress + counts
V20261208_1000__total_cents_not_null.sql   CHECK (total_cents IS NOT NULL) NOT VALID → VALIDATE → SET NOT NULL (PG)
(app release N+1 reads total_cents only)
V20261215_1000__drop_total.sql             contract: drop old column once nothing reads it
```

Never mix the long backfill into the startup migration: it holds a transaction
and locks for its whole duration, fails readiness, and a crash mid-way rolls
back everything.

## goose (Go)

```bash
goose -dir migrations create add_user_avatar sql
goose -dir migrations postgres "$DATABASE_URL" up
goose -dir migrations postgres "$DATABASE_URL" down
goose -dir migrations postgres "$DATABASE_URL" status
```

```sql
-- migrations/00004_idx_users_avatar.sql
-- +goose NO TRANSACTION
-- +goose Up
CREATE INDEX CONCURRENTLY idx_users_avatar ON users (avatar_url) WHERE avatar_url IS NOT NULL;

-- +goose Down
DROP INDEX CONCURRENTLY IF EXISTS idx_users_avatar;
```

Embed migrations with `embed.FS` + `goose.SetBaseFS` and run them from a
dedicated command, not every replica's `main`.

## golang-migrate (Go)

```bash
migrate create -ext sql -dir migrations -seq add_user_avatar
migrate -path migrations -database "$DATABASE_URL" up
migrate -path migrations -database "$DATABASE_URL" down 1
migrate -path migrations -database "$DATABASE_URL" force VERSION  # after fixing a dirty state
```

```sql
-- 000003_add_user_avatar.up.sql
ALTER TABLE users ADD COLUMN avatar_url TEXT;

-- 000004_idx_users_avatar.up.sql  (CIC alone: a multi-statement file runs in an implicit tx and fails)
CREATE INDEX CONCURRENTLY idx_users_avatar ON users (avatar_url) WHERE avatar_url IS NOT NULL;

-- 000004_idx_users_avatar.down.sql
DROP INDEX CONCURRENTLY IF EXISTS idx_users_avatar;
```

A failed migration marks the version dirty. Inspect what actually applied
(drop any INVALID index), then `force` the last good version and rerun.


## Zero-Downtime Migration Strategy

For critical production changes, follow the expand-contract pattern:

```
Phase 1: EXPAND
  - Add new column/table (nullable or with default)
  - Deploy: app reads OLD, writes BOTH atomically
  - Drain old-only writers and in-flight transactions
  - Backfill in committed batches, then verify parity

Phase 2: MIGRATE
  - Deploy: app reads from NEW, writes to BOTH
  - Monitor parity and retain dual writes throughout the rollback window

Phase 3: CONTRACT
  - End rollback window; stop backfill and migrate constraints/dependencies
  - Drain non-app old-column readers and their in-flight transactions
  - Deploy: app only uses NEW; drain remaining old-column users
  - Drop old column/table in separate migration
```

### Timeline Example

```
Day 1: Migration adds new_status column (nullable)
Day 1: Deploy app v2 — reads status, writes both columns atomically
Day 2: Drain old-only writers; backfill in batches; require zero mismatches
Day 3: Deploy app v3 — reads new_status, still writes both columns
Day 7: End rollback window; stop backfill; migrate constraints/dependencies
Day 7: Drain non-app old-column readers and their in-flight transactions
Day 7: Deploy app v4 — only uses new_status; drain remaining old-column users
Later: Separate migration drops status after all contract gates pass
```

## Anti-Patterns

| Anti-Pattern | Why It Fails | Better Approach |
|-------------|-------------|-----------------|
| Manual SQL in production | No audit trail, unrepeatable | Always use migration files |
| Editing deployed migrations | Causes drift between environments | Create new migration instead |
| Adding NOT NULL column without default to populated table | Fails because existing rows would contain NULL | Add nullable, backfill, then set NOT NULL |
| Inline index on large table | Blocks writes during build | CREATE INDEX CONCURRENTLY |
| Schema + data in one migration | Hard to rollback, long transactions | Separate migrations |
| Dropping column before removing code | Application errors on missing column | Remove code first, drop column next deploy |
| `prisma db push`, TypeORM `synchronize: true`, GORM `AutoMigrate`, `ddl-auto=update` in prod | Unreviewed, unversioned DDL; can drop data | Versioned migration files applied by the tool |
| DDL without `lock_timeout` / `lock_wait_timeout` | Waiting ALTER blocks all traffic behind it | Short timeout + retry |
| CIC in a multi-statement migration | Fails: runs inside a transaction | One CIC per migration, tx disabled |
| Editing an applied Flyway migration | Checksum validation fails on deploy | New `V__` migration |

## Related

`postgres-best-practices`, `postgresql-table-design`, `mysql`, `prisma-patterns`, `jpa-patterns`, `mongodb-schema-design`; agent: `database-reviewer`.
