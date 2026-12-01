# Project

<!-- Installed by be-setup kit. Tokens: {{STACKS}}. Rules auto-load from .claude/rules by file path; skills load on demand. -->

## Stack
- Framework & version: TODO (check package.json / pom.xml / go.mod)
- Data stores and which data each one owns: TODO (e.g. PostgreSQL = orders/payments (source of truth), MongoDB = product catalog, Redis = cache + rate limit)
- Messaging: TODO (topics/exchanges this service produces and consumes)
- Only where different from `.claude/rules/team/stack-defaults.md`: TODO

## Commands
```bash
# TODO — the real ones for this repo
docker compose up -d     # local dependencies
pnpm dev | ./mvnw spring-boot:run | go run ./cmd/api
pnpm test | ./mvnw verify | go test -race ./...
pnpm lint | ./mvnw spotless:check | golangci-lint run
# migrations: TODO (create / apply)
```

## Project conventions (override kit defaults here)
- API envelope / error format: TODO (default: `backend/api-design.md`)
- Auth: TODO (who issues tokens, roles/permissions model, tenant model)
- TODO

## Domain notes
- TODO: core entities, invariants that must never break (e.g. "balance never negative", "an order is paid at most once")

## Workflow
- Non-trivial feature → plan first (`planner` agent).
- Schema change → `database-migrations` skill; review with `database-reviewer`.
- Before saying done → `verification-loop` skill; auth/input/secrets touched → `security-reviewer`.
