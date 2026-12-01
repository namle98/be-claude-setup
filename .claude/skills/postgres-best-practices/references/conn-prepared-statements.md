---
title: Use Prepared Statements Correctly with Pooling
impact: HIGH
impactDescription: Avoid prepared statement conflicts in pooled environments
tags: prepared-statements, connection-pooling, transaction-mode
---

## Use Prepared Statements Correctly with Pooling

Prepared statements are tied to individual database connections. In transaction-mode pooling, connections are shared, causing conflicts.

**Incorrect (named prepared statements with transaction pooling):**

```sql
-- Named prepared statement
prepare get_user as select * from users where id = $1;

-- In transaction mode pooling, next request may get different connection
execute get_user(123);
-- ERROR: prepared statement "get_user" does not exist
```

**Correct (use unnamed statements, a pooler that tracks prepares, or session mode):**

```sql
-- Option 1: Use unnamed prepared statements (most ORMs do this automatically)
-- The query is prepared and executed in a single protocol message

-- Option 2: PgBouncer >= 1.21 with max_prepared_statements > 0 (e.g. 200)
-- PgBouncer tracks protocol-level named prepares and re-prepares them on whichever
-- server connection the client lands on. SQL-level PREPARE/EXECUTE is still unsupported.

-- Option 3: Use session mode pooling (or a direct connection)
-- Connection is held for entire session, prepared statements persist

-- Note: PREPARE ... ; EXECUTE ...; DEALLOCATE ...; sent as separate statements does
-- NOT help under transaction pooling — each statement may run on a different server
-- connection, so DEALLOCATE can hit a backend that never saw the PREPARE.
```

Check your driver settings:

```sql
-- Many drivers use named/cached prepared statements by default
-- node-postgres (pg): unnamed unless you pass `name` in the query config — don't, behind a transaction pooler
-- postgres.js: postgres(url, { prepare: false }) to disable
-- pgx (Go): default_query_exec_mode=exec (or simple_protocol) in the conn string, or
--           statement_cache_capacity=0, unless PgBouncer >= 1.21 max_prepared_statements is on
-- JDBC: prepareThreshold=0 to disable
```

Reference: [PgBouncer max_prepared_statements](https://www.pgbouncer.org/config.html#max_prepared_statements)
