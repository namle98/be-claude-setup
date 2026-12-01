---
paths:
  - "**/*.ts"
  - "**/*.js"
  - "**/*.java"
  - "**/*.kt"
  - "**/*.go"
---
# Resilience & Performance

## Outbound calls (HTTP, gRPC, DB, Redis, broker)
- Every outbound call MUST have a timeout (connect + total/read). No library default "infinite". The caller's deadline propagates (Go `context`, request-scoped `AbortSignal`, Spring HTTP client timeouts).
  ```ts
  await fetch(url, { signal: AbortSignal.timeout(5_000) })   // not: await fetch(url)
  ```
- Wrap each external system in one client/gateway class (base URL, auth, timeouts, retries, error mapping, metrics). Business code calls the gateway, never `axios`/`RestClient`/`http.Client` ad hoc.
- Reuse clients and connection pools (one `http.Client`, one `RestClient` bean, one keep-alive agent) — never create a client per request.
- Treat responses as untrusted: validate shape, handle non-2xx explicitly, cap response size.

## Retries
- Retry only **transient** failures (timeouts, connection reset, 429, 502/503/504, deadlock/serialization failure) and only **idempotent** operations (GET/PUT/DELETE, or POST with an idempotency key).
- Never retry validation (4xx) or business errors.
- Bounded (e.g. 3 attempts), exponential backoff **with jitter**, total time budget below the caller's timeout; honor `Retry-After`.
- Retry in **one** layer only (client lib *or* gateway *or* caller) — stacked retries multiply load (3×3×3 = 27).

## Degradation
- Circuit breaker / bulkhead (resilience4j, opossum, gobreaker / sony) for dependencies that can fail slowly or that you call at high volume — when the project already has the library or the failure mode is real.
- Decide per dependency: fail fast with 503, serve stale cache, or degrade the feature. A failing non-critical dependency (recommendations, analytics) MUST NOT fail the core request.
- Cache/Redis outage → fall back to the source of truth with protection against stampede (see `redis/`), not an error storm.

## Performance (fix the obvious, measure the rest)
Check on every change touching data or hot paths:
- N+1 queries, unbounded lists, missing index for a new filter/sort, `SELECT *` on wide tables.
- Blocking work on the request path: Node event-loop blocking (sync crypto/fs/JSON of huge payloads, CPU loops) → worker/queue; Java blocking calls inside reactive code; Go unbounded goroutines.
- Payloads: paginate, compress, avoid serializing huge object graphs (lazy-loaded relations!).
- Parallelize independent I/O (`Promise.all`, `CompletableFuture`/structured concurrency, `errgroup`) — with a concurrency limit for large fan-outs.
- No premature optimization: caching, denormalization, or async processing need a measured problem or a clear load requirement. Profile/`EXPLAIN` before optimizing.
- Memory: stream large files/exports/result sets (cursors, streams, `iter`) instead of loading them fully.
