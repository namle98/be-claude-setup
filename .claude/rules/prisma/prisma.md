---
paths:
  - "**/*.prisma"
  - "**/prisma.config.ts"
  - "**/*.ts"
---
# Prisma

> Prisma 7.x (check `package.json`). Depth: `prisma-patterns` skill; migrations: `database-migrations`.

- One client per process: a `PrismaService extends PrismaClient` provider (Nest) or one module-level instance — never `new PrismaClient()` per service/request.
- Prisma 7: generated client imported from the generator `output` path, a driver adapter (`@prisma/adapter-pg`, `@prisma/adapter-mariadb`…), `prisma.config.ts` (`.env` is not loaded automatically). Pool size/timeouts are configured on the driver pool, not URL params.
- Select only needed fields (`select`) on hot paths and lists; `include` only the relations you use — nested `include` chains are N+1-prone/heavy.
- Paginate every `findMany` (`take` + cursor or `skip` for small sets) with a deterministic `orderBy`.
- Transactions: `$transaction([...])` for independent writes, interactive `$transaction(async tx => …, { timeout })` for read-decide-write — short, no external calls inside; pass `tx` down explicitly (or `@nestjs-cls/transactional`).
- Concurrency: atomic ops (`update({ data: { stock: { decrement: 1 } }, where: { id, stock: { gte: 1 } } })` → catch `P2025`), unique constraints → catch `P2002` → 409. Not "findFirst then create".
- `updateMany`/`deleteMany` take a `where` — never call them without one unless intended (and confirmed).
- Raw SQL only via tagged `$queryRaw\`…${value}\`` / TypedSQL; never `$queryRawUnsafe` with interpolated input.
- Schema changes: `prisma migrate dev` locally → commit `prisma/migrations/*` → `prisma migrate deploy` in the release step. Never `prisma db push` or `migrate reset` against shared/prod DBs. Edit generated SQL for zero-downtime steps (CIC must be alone in its file).
- Map `Decimal` and `BigInt` deliberately in DTOs (strings or minor-unit numbers), never implicit floats.
