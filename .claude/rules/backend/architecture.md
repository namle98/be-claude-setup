---
paths:
  - "**/*.ts"
  - "**/*.js"
  - "**/*.java"
  - "**/*.kt"
  - "**/*.go"
---
# Backend Architecture

## Layers & responsibilities
```
Controller / Handler / Consumer   transport: parse, validate shape, authn, call one use case, map result → response/ack
Service / Use case                business rules, authz on resources, orchestration, transaction boundary
Repository / Gateway              persistence & external systems: queries, mapping, no business decisions
DB · cache · broker · external API
```
- **Controller/handler** MUST stay thin: no queries, no business rules, no hashing/pricing/state logic. One service call per endpoint is the norm.
- **Service** MUST NOT depend on HTTP types (`Request`, `HttpServletRequest`, `*gin.Context`, `@Res()`), status codes, or response envelopes. It receives plain inputs (DTO/command + the authenticated principal/ids) and returns domain results or throws/returns domain errors. Same service is callable from HTTP, consumers, jobs, CLI.
- **Repository** MUST NOT contain business rules; it exposes intention-revealing methods (`findActiveByUserId`, `reserveStock`), not generic "query anything" escape hatches. Don't leak ORM query builders/entities to controllers.
- Message **consumers** and scheduled **jobs** are entry points just like controllers: thin, call a service.
- No layer skipping: controllers never call repositories directly.
- Avoid God services (>~10 public methods or mixing unrelated aggregates) — split by use case/sub-domain.

## Modules & dependencies
- Organize by feature/bounded context (`orders/`, `payments/`). A module exposes a small public surface (service interface, DTOs, events); others MUST NOT import its repositories/entities/internals.
- Dependency direction points inward: transport → service → domain; infrastructure implements ports the service defines **when the project uses ports**. Don't introduce ports/adapters into a project that doesn't.
- No circular dependencies between modules. Cycle → extract the shared piece or communicate via events.
- Cross-module writes inside one transaction are a smell in a modular monolith; across services they're impossible → use events + outbox (`messaging/` rules).

## Configuration
- All config from env/config files, **validated at startup** (fail fast with a clear message). One typed config object per app/module, not `process.env.X` / `System.getenv` / `os.Getenv` scattered in business code.
- Per-environment differences only via config, never `if (env === 'prod')` in business logic.
- Secrets from env/secret manager, never in committed config files.

## Lifecycle
- Graceful shutdown: on SIGTERM stop accepting traffic, finish in-flight requests/messages within a timeout, close DB/broker/Redis connections.
- Never do CPU-heavy or blocking work on the request path that can be async (PDF, image, bulk email, report) → background job/queue.
- Don't hold resources (DB transaction, lock, connection) while waiting on network calls.

## Choosing infrastructure (don't add one without a use case)
| Need | Default choice |
|---|---|
| Transactional business data, relations, constraints | PostgreSQL / MySQL |
| Document-shaped aggregates, flexible schema, read-mostly catalogs/content | MongoDB |
| Cache, rate limit, short-lived tokens/OTP, sessions, distributed coordination | Redis (never the source of truth) |
| Background jobs, task distribution, routing to workers, RPC-ish async work | RabbitMQ |
| Event streams, many independent consumers, replay, CDC, high-throughput logs | Kafka |

- Using SQL **and** NoSQL together (polyglot persistence) is fine when each owns different data. Each piece of data has exactly one source of truth. There is no transaction spanning both — keep them consistent via outbox/events and idempotent updates, and accept eventual consistency explicitly.
- Don't add Kafka *and* RabbitMQ to one service without two genuinely different use cases.
