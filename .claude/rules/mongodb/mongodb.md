---
paths:
  - "**/*.ts"
  - "**/*.java"
  - "**/*.kt"
  - "**/*.go"
  - "**/*.js"
---
# MongoDB

> Extends `backend/data-access.md`. Depth: `mongodb-schema-design`, `mongodb-query-optimizer`, `mongodb-connection` (official MongoDB skills; their MCP steps are optional).

## Document design
- Model from access patterns, not from a SQL schema: data read together is stored together. Embed for owned, bounded, co-read data (order + line items); reference for shared, independently updated, or unbounded data.
- MUST NOT embed unbounded/growing arrays (comments, events, logs) — use a separate collection or bucketing. Documents stay far below the 16 MB limit.
- Duplicated (denormalized) fields need an explicit update strategy (same-transaction update, event, or accepted staleness).
- Enforce shape with `$jsonSchema` collection validators (or ODM schemas: Mongoose / Spring Data `@Document` / Go structs with `bson` tags) for core collections.
- Use `ObjectId`/UUID ids consistently; dates as BSON `Date` (UTC); money as `Decimal128` or integer minor units — never double.

## Queries & indexes
- Every frequent query is backed by an index; compound indexes follow **ESR** (Equality → Sort → Range). Verify with `explain('executionStats')` (no `COLLSCAN`, `totalDocsExamined ≈ nReturned`).
- Unique indexes for business keys; TTL indexes for expiring data; partial indexes for sparse subsets. Don't create redundant prefixes.
- Projection on every read in hot paths; `limit` on every `find`; cursor/keyset pagination on `(sortField, _id)` instead of large `skip`.
- Aggregations: `$match`/`$project` early, indexed `$match` first, `$lookup` only with bounded, indexed joins; `allowDiskUse` only knowingly.
- Never build filters from raw request objects — validate types to block operator injection (`{ "$ne": null }`, `$where`). No `$where`/`$function` with input.

## Writes & consistency
- Prefer single-document atomic updates (`$inc`, `$set`, `$push` with `$slice`, conditional filters) over read-modify-write: `updateOne({ _id, stock: { $gte: 1 } }, { $inc: { stock: -1 } })` → check `modifiedCount`.
- Upserts need a unique index on the filter key (else duplicates under concurrency).
- Multi-document transactions only when an invariant spans documents (replica set required); keep them short; retry on `TransientTransactionError` / commit `UnknownTransactionCommitResult` (drivers' `withTransaction` does this).
- Write concern `majority` for business data; read concern/preference deliberately (secondary reads are stale).
- Optimistic concurrency: version field in the filter (`{ _id, version }` + `$inc: { version: 1 }`).

## Operations
- One `MongoClient` per process (pooled, thread-safe); set `maxPoolSize`, `serverSelectionTimeoutMS`, operation timeouts (`timeoutMS` on modern drivers).
- Index builds on large collections are rolling/online but costly — plan them like migrations (migrate-mongo / Mongock / scripted, versioned).
- With SQL in the same system: decide which store owns each entity; sync via events/outbox, never dual writes in one request without compensation.
