---
paths:
  - "**/*.ts"
  - "**/*.java"
  - "**/*.kt"
  - "**/*.go"
  - "**/*.js"
---
# Redis

> Depth: `redis-core` (data types, key naming), `redis-connections` (clients, pipelining, timeouts), `redis-clustering` (hash tags, CROSSSLOT).

## Role
- Redis MUST NOT be the source of truth for business data (unless the project explicitly designs it so, with persistence configured). Losing Redis = slower, not wrong.
- Add a cache only with a stated use case (hot read, expensive computation, rate limit, session/OTP, dedup), a source of truth, and an invalidation strategy. No "cache everything".

## Keys
- `<service>:<domain>:<resource>:<id>` (e.g. `order:detail:v1:ORD-10001`, `iam:user:permissions:123`); include a version segment when the cached shape may change. Lists: include every dimension (`product:list:v1:cat:electronics:page:1`) — or don't cache them.
- No secrets/PII in key names. Never `KEYS *` in app code — `SCAN` (or track keys in a set).
- Cluster: multi-key ops need the same hash slot (`{user:123}:cart`, `{user:123}:profile`).

## TTL
- Every cache entry MUST have a TTL (unless explicitly persistent data). Choose per data: permissions short or explicitly invalidated · OTP minutes · rate-limit = window · reference data longer · locks = bounded lease. Add jitter (±10%) to avoid synchronized expiry.
- Negative caching ("not found") only with a short TTL.

## Cache-aside (default)
- Read: get → hit return → miss: load from DB → set with TTL → return.
- Write: commit DB → **delete** the key (not set) after commit. Delete failure → log + rely on TTL (or retry / outbox-driven invalidation for critical data).
- Concurrent read/write can re-populate stale data: keep TTLs short for data that changes; for strict consistency use versioned keys or don't cache.
- Hot keys: stampede protection — single-flight per instance + short distributed lock or early probabilistic refresh; serve stale while refreshing where acceptable.
- Cache failures (timeout, down) degrade to the DB with bounded concurrency, never fail the request when the DB can answer; never retry Redis in a tight loop.

## Atomicity & locks
- Read-modify-write on Redis data → atomic commands (`INCR`, `HINCRBY`, `SET NX EX`, `GETDEL`), `MULTI/EXEC`, or a Lua script. Rate limiting MUST be atomic (INCR + EXPIRE in one script, or sliding window with sorted set in Lua).
- Prefer DB constraints/atomic SQL over Redis locks. If a lock is needed: `SET key <random-token> NX PX <ttl>`; release only if the token matches (Lua compare-and-delete); TTL > worst-case work time or renew; the protected work must tolerate lock loss (fencing token / idempotency). Redlock isn't a correctness guarantee — don't use it for money.
- Avoid big values (>~100 KB) and big collections (> ~10k elements) — they block the single thread; use `SCAN`-family / pagination.

## Clients
- One client/pool per process (ioredis / node-redis, Lettuce (Spring default) / Jedis pool, go-redis) with connect + command timeouts and bounded retries. Blocking commands (`BLPOP`, `XREAD BLOCK`, pub/sub) on a dedicated connection.
- Serialize with a stable format (JSON with a version, or protobuf); never Java native serialization.
- Don't store sensitive data unencrypted unless the security design covers it (ACL, TLS, at-rest).
