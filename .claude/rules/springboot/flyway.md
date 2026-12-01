---
paths:
  - "**/db/migration/**"
  - "**/*.sql"
  - "**/application*.yml"
  - "**/application*.yaml"
  - "**/application*.properties"
  - "**/pom.xml"
  - "**/build.gradle*"
---
# Flyway (Spring Boot)

> Verified against Spring Boot 4.2 (`FlywayProperties`) and Flyway 13. Examples (Java migration, batched backfill job, `.conf` files): `database-migrations` skill. General zero-downtime rules: `backend/data-access.md`; engine DDL specifics: `postgres/`, `mysql/`.

## Setup
- Boot 4: `spring-boot-starter-flyway` **plus** the database module — `flyway-database-postgresql` or `flyway-mysql` (Flyway 10+ split them out; without it: "Unsupported Database"). Boot 3: `flyway-core` + the same module.
- `spring.jpa.hibernate.ddl-auto=validate` (or `none`). Hibernate never creates/updates schema outside throwaway tests; Flyway owns the schema.
- Scripts in `src/main/resources/db/migration` (default location). `db/migration/{vendor}` only if the app truly supports several engines.

## Versioned migrations (`V…__…sql`)
- Name: `V<version>__<what_and_why>.sql`. Use the project's version scheme; for new projects use timestamps (`V20261201_1030__add_order_status.sql`) so parallel branches don't collide. One logical change per file.
- MUST NOT edit, rename, or delete a migration once it's merged/applied anywhere (checksum validation fails on every instance; `guard-files` hook blocks it). Fix forward with a new version. `flyway repair` only after a reviewed, deliberate change — never to "make the error go away".
- Forward-only: undo migrations (`U__`) are not in Flyway Community. Rollback = a new migration; risky changes go expand → migrate → contract across releases.
- Keep defaults: `validate-on-migrate=true`, `out-of-order=false`, `clean-disabled=true` (never set `false` outside tests — `clean` drops everything; `guard-bash` blocks it), `mixed=false`.
- `baseline-on-migrate` only when adopting Flyway on an existing database — once, with an explicit `baseline-version`, not as a permanent setting.
- PostgreSQL: each script runs in one transaction (DDL is transactional) → add `SET lock_timeout = '3s';` at the top of DDL scripts on hot tables. `CREATE/DROP INDEX CONCURRENTLY` (and `VACUUM`) are auto-detected and run outside a transaction — keep each alone in its script (mixing with transactional statements fails while `mixed=false`). For other non-transactional cases, a sibling `V…__x.sql.conf` with `executeInTransaction=false` is the explicit override.
- MySQL: DDL auto-commits — a failing multi-statement script leaves the schema half-applied and Flyway marks it failed. One DDL statement per script; manual cleanup + `repair` if it fails.

## Repeatable migrations (`R__…sql`)
- Only for objects that can be fully re-created: views, functions/procedures, grants. Must be idempotent (`CREATE OR REPLACE`). They run after versioned migrations whenever their checksum changes. Never put table DDL or data changes in `R__`.

## Data migrations (migrate data, not just schema)
Choose by size and logic:
| Case | How |
|---|---|
| Reference/seed data, small fixes (≲ 10k rows) | SQL in a `V__` script, idempotent (`INSERT … ON CONFLICT DO NOTHING` / `INSERT … ON DUPLICATE KEY UPDATE`), explicit columns |
| Transform needing code (parse, compute, call no externals) | Java migration `db/migration/V…__Backfill_x.java extends BaseJavaMigration`, plain JDBC via `context.getConnection()`, batched |
| Large backfill (≳ 100k rows / minutes of work) | **not** in a startup migration: expand migration → separate batched, resumable job (keyset batches, one transaction per batch, idempotent) → later migration adds the constraint / contracts |

- Java migrations MUST NOT use JPA entities, repositories, or application services — they change over time, but a migration must keep producing the same result forever. Use SQL/JDBC against the schema *as of that version*. Spring beans of type `JavaMigration` are picked up by Boot; inject only stable things (e.g. config values), never business services.
- Never call external systems (HTTP, broker, email) from a migration.
- Data migrations are tested: run the full migration chain on Testcontainers (same engine/major version) in CI; for risky ones also against a prod-like snapshot, and record row counts before/after.
- No test/demo data in `db/migration` — use a separate location (e.g. `classpath:db/testdata`) enabled only in the test/local profile via `spring.flyway.locations`.
- No secrets or environment-specific names in scripts — use Flyway placeholders (`${schema}`) via `spring.flyway.placeholders.*`.

## Running in production
- Several replicas migrating on startup serialize on Flyway's lock (the rest block, readiness fails, slow migrations can exceed probe/deploy timeouts). Prefer a dedicated migration step before the rolling deploy: a K8s Job / init container running the app with only Flyway, or the Flyway Maven/Gradle plugin/CLI. Then the app runs with `spring.flyway.enabled=false` (or keeps validating).
- Every migration must be compatible with the **previous** app version still running during the rollout (expand/contract).
- Check status with `flyway info` / `validate` in CI before deploy; a failed migration blocks every later deploy until fixed.
