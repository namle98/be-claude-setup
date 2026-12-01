---
paths:
  - "**/package.json"
  - "**/pom.xml"
  - "**/build.gradle*"
  - "**/go.mod"
  - "**/*.ts"
  - "**/*.java"
  - "**/*.go"
---
# Team BE Stack Defaults

> Defaults for **new** code / new projects only. An existing project's choices (lockfile, build file, `go.mod`, CLAUDE.md) always win — never migrate a library just to match this table.

## Per framework
| Concern | NestJS | Spring Boot | Go / Gin |
|---|---|---|---|
| Version | Nest 12, Node 24 LTS (≥ 22), TS strict | Boot 4.x, Java 21 (25 if available) | Go 1.25+ (match `go.mod`), Gin 1.12 |
| Build / PM | pnpm (respect lockfile) | Maven wrapper `./mvnw` (Gradle if project uses it) | Go modules, `go tool` for dev tools |
| Validation | class-validator DTOs (Zod via `@Body({schema})` OK) | Bean Validation on records | `binding` tags (validator v10) |
| SQL access | Prisma 7 (TypeORM 1.x supported) | Spring Data JPA (Hibernate 7); MyBatis for SQL-heavy | pgx v5 + sqlc (GORM supported) |
| Migrations | Prisma Migrate / TypeORM migrations | Flyway | goose (or golang-migrate) |
| MongoDB | Mongoose via `@nestjs/mongoose` | Spring Data MongoDB | official `mongo-go-driver` v2 |
| Redis | ioredis (or node-redis) | Spring Data Redis (Lettuce) | go-redis v9 |
| Kafka | `@confluentinc/kafka-javascript` | Spring for Apache Kafka | franz-go |
| RabbitMQ | Nest RMQ transport / amqplib (`amqp-connection-manager`) | Spring AMQP | amqp091-go |
| Background jobs | BullMQ (`@nestjs/bullmq`) | Spring `@Scheduled` + ShedLock / queue | worker + broker / river (PG) |
| HTTP client | `fetch` + `AbortSignal.timeout` | `RestClient` / `@HttpExchange` | `net/http` client with timeouts |
| Logging | nestjs-pino (JSON) | SLF4J + structured logging (ECS/Logstash JSON) | `log/slog` JSON handler |
| Metrics/tracing | OpenTelemetry SDK | Micrometer + OTel (Actuator) | OpenTelemetry Go |
| API docs | `@nestjs/swagger` | springdoc-openapi | swag or contract-first (oapi-codegen) |
| Unit/API tests | Vitest (Jest in CJS projects) + supertest | JUnit 5 + AssertJ + Mockito + MockMvcTester | `testing` + `httptest` (+ testify if present) |
| Integration | Testcontainers | Testcontainers + `@ServiceConnection` | testcontainers-go |
| Lint/format | ESLint flat + Prettier (or Biome) | Spotless (google-java-format/palantir) | gofmt + golangci-lint v2 |

## Project structure
- Feature-first modules: `src/orders/{orders.controller,orders.service,orders.repository,dto}` · `com.acme.orders.{api,application,domain,infrastructure}` · `internal/order/{handler,service,repository}.go` + `cmd/<app>/main.go`.
- Config validated at startup in one place; `.env.example` lists every variable.
- `docker-compose.yml` for local dependencies (DB, Redis, broker) matching prod major versions.
- API envelope + error codes per `backend/api-design.md`; one global error mapper.

## Definition of done (every BE change)
1. Format, lint, typecheck/compile, unit + affected integration tests pass (`verification-loop` skill).
2. Changed behavior covered by tests (incl. authz-denied and failure paths); bug fix has a regression test.
3. Schema change → new migration, zero-downtime safe; API/event change → OpenAPI/schema updated, backward compatible.
4. No secrets, no debug prints, logs redacted; new outbound calls have timeouts.
5. Report what was verified and what was not.
