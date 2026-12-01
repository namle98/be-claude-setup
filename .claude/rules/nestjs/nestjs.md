---
paths:
  - "**/*.ts"
  - "**/nest-cli.json"
---
# NestJS

> Depth & verified recipes: official skills `nestjs` (start here), `nestjs-feature`, `nestjs-data`, `nestjs-testing`, `nestjs-production`, `nestjs-auth`. They target Nest 12; on Nest 11 check `npm ls @nestjs/core` and the docs before using 12-only APIs (`@Body({ schema })`, `@nestjs/authentication`, `NodeAdapter`).

## Structure
- One module per feature (`orders.module.ts`, `orders.controller.ts`, `orders.service.ts`, `orders.repository.ts`, `dto/`). Share providers only via `exports` + `imports`; never import another module's repository/entity directly.
- Controllers: routing, DTO binding, guards/decorators, status codes — then one service call. No ORM/Prisma/Redis client injected into controllers.
- Services: business logic; no `@Req()`/`@Res()`/Express types. Pass the authenticated user (id, roles, tenant) as a plain argument.
- Never `new` a provider manually — use DI. Avoid `forwardRef` (circular dependency = design smell → extract a shared module or use events).
- Default singleton scope. `Scope.REQUEST` cascades to every dependent and costs per request — use `nestjs-cls`/AsyncLocalStorage for request context instead.
- Never `import type` a class that is injected (erases DI metadata). Run via Nest CLI/`tsc`, not `tsx`.

## Request pipeline (use the right primitive)
| Concern | Primitive |
|---|---|
| authentication / authorization | Guards (global `APP_GUARD`, deny by default, `@Public()` opt-out) |
| validation & transformation | Pipes (global `ValidationPipe` or Zod pipe/`@Body({ schema })`) |
| response mapping, timing, logging, caching | Interceptors |
| error → HTTP mapping | one global Exception Filter registered via `APP_FILTER` (DI-aware), not `new Filter()` |
| raw request preprocessing (request id) | Middleware |

## Validation (class-validator projects)
- Global `new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true })`.
- `@IsOptional()` lets `null` through — for "may be omitted but not null" use `@ValidateIf((_, v) => v !== undefined)`.
- Avoid `enableImplicitConversion` (turns `'false'` into `true`); convert explicitly with `@Type(() => Number)` / `@Transform`.
- Nested objects need `@ValidateNested()` + `@Type(() => Child)`; arrays need `@ArrayMaxSize`.
- Business validation (exists, allowed, state) in the service, not in DTO validators that hit the DB.

## HTTP semantics
- `@Post()` returns 201 by default — actions/searches/logins that create nothing need `@HttpCode(200)`.
- Throw domain errors from services; the global filter maps them to the team envelope (`backend/api-design.md`). Built-in `HttpException`s only in controllers/guards.
- Response DTOs (or explicit mapping) — `ClassSerializerInterceptor` does nothing for Prisma plain objects; never return entities with secrets.

## Config, logging, lifecycle
- `@nestjs/config` with schema validation at startup; other modules use `forRootAsync({ inject: [ConfigService], useFactory })` — never read `process.env` in module files.
- Logging: JSON to stdout with redaction — `nestjs-pino` (team default when installed) or `ConsoleLogger({ json: true, redact })`. If you pass `bufferLogs: true`, call `app.useLogger(...)`.
- `app.enableShutdownHooks()`; close consumers/connections in `onModuleDestroy`/`beforeApplicationShutdown`.
- Health: `@nestjs/terminus` liveness (no DB) + readiness (DB, broker).
- Behind a load balancer: `keepAliveTimeout` > LB idle timeout. Multiple instances: no in-memory rate limits/caches/cron assumptions — use Redis / `@nestjs/schedule` + a lock.

## Microservices / messaging
- Kafka/RabbitMQ consumers (`@MessagePattern`/`@EventPattern` or a client library) are entry points: validate the payload, call a service, ack only after success. See `kafka/`, `rabbitmq/` rules.
- BullMQ jobs: set `attempts` + `backoff`, deterministic `jobId`, `removeOnComplete/removeOnFail`; jobs are idempotent.
