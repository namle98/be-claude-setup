---
name: prisma-patterns
description: Prisma ORM 7 patterns for TypeScript backends (NestJS or plain Node) — prisma.config.ts, prisma-client generator, driver adapters and pg pool sizing, schema design, transactions across services, pagination, and traps like updateMany returning a count, $transaction timeouts, and migrate dev resetting the DB. Use when writing a Prisma schema or query, wiring PrismaClient, or debugging transactions, migrations, or connection limits.
metadata:
  origin: ECC
---

# Prisma Patterns

Production patterns and non-obvious traps for Prisma ORM in TypeScript backends.

> **Targets Prisma ORM 7.x** (7.10 stable; 8 is RC). Check with `npx prisma --version`.
> Prisma 7 changes that break older snippets:
> - Generator is `provider = "prisma-client"` with a **required `output`**; import `PrismaClient` and `Prisma` from that output path, not `@prisma/client`. Packages stay `prisma` (CLI, dev dep) + `@prisma/client` (runtime).
> - A **driver adapter is required** (`@prisma/adapter-pg`, `@prisma/adapter-mariadb`, ...). Pool settings come from the driver, not URL params.
> - Datasource URL, migrations path, and seed live in **`prisma.config.ts`**. `.env` is **not auto-loaded**: `import 'dotenv/config'` there (or use `@nestjs/config` at runtime).
> - `$use` middleware removed (use `$extends`); `migrate dev` no longer seeds automatically.
> - Ships as ESM; set generator `moduleFormat = "cjs"` for a CommonJS app. MongoDB is not supported in 7.

```prisma
// prisma/schema.prisma
generator client {
  provider = "prisma-client"
  output   = "../src/generated/prisma"
}

datasource db {
  provider = "postgresql"
}
```

```ts
// prisma.config.ts
import 'dotenv/config';
import { defineConfig, env } from 'prisma/config';

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  datasource: { url: env('DATABASE_URL') },
});
```

## When to Activate

- Designing or modifying Prisma schema models and relations
- Writing queries, transactions, or pagination logic
- Using `updateMany`, `deleteMany`, or any bulk operation
- Running or planning database migrations
- Wiring `PrismaClient` into NestJS or sizing its connection pool
- Implementing soft delete or multi-tenant row filtering

## Core Concepts

### ID Strategy

| Strategy | Use When | Avoid When |
|---|---|---|
| `@default(uuid(7)) @db.Uuid` | Default choice — time-ordered (index-friendly), native `uuid` type | You need short URL slugs |
| `@default(uuid())` (v4) | Unpredictability matters more than insert locality | High-write tables (random keys fragment B-tree indexes) |
| `@default(cuid())` | Legacy schemas already using it | New tables — cuid v1 is deprecated and not reliably sortable |
| `@default(autoincrement())` | Internal join tables, audit logs | Public-facing IDs (exposes record count) |

### Schema Defaults

```prisma
model User {
  id        String    @id @default(uuid(7)) @db.Uuid
  email     String    @unique  // @unique already creates an index — no @@index needed
  name      String
  role      Role      @default(USER)
  posts     Post[]
  createdAt DateTime  @default(now())
  updatedAt DateTime  @updatedAt
  deletedAt DateTime?

  @@index([createdAt])
  @@index([deletedAt, createdAt]) // composite for soft-delete + sort queries
}
```

- Add `@@index` on every foreign key and column used in `WHERE` or `ORDER BY`.
- Declare `deletedAt DateTime?` upfront when soft delete is a foreseeable requirement — adding it later requires a migration on a live table.
- `@updatedAt` is set by Prisma (not the DB) on `update`, `upsert`, and `updateMany`. Raw SQL (`$executeRaw`) and writes from other apps do not touch it.

### `include` vs `select`

| | `include` | `select` |
|---|---|---|
| Returns | All scalar fields + specified relations | Only specified fields |
| Use when | You need most fields plus a relation | Hot paths, large tables, avoiding over-fetch |
| Performance | May over-fetch on wide tables | Minimal payload, faster on large datasets |
| Relation loading | Separate queries by default; JOIN only with `relationJoins` preview | Same |

```ts
// include — all columns + relation
const user = await prisma.user.findUnique({
  where: { id },
  include: { posts: { select: { id: true, title: true } } },
});

// select — explicit allowlist
const user = await prisma.user.findUnique({
  where: { id },
  select: { id: true, email: true, name: true },
});
```

Never return raw Prisma entities from API responses — map to response DTOs to control exposed fields:

```ts
// BAD: leaks passwordHash, deletedAt, internal fields
return await prisma.user.findUniqueOrThrow({ where: { id } });

// GOOD: explicit DTO mapping
const user = await prisma.user.findUniqueOrThrow({ where: { id } });
return { id: user.id, name: user.name, email: user.email };
```

### Transaction Form Selection

| Situation | Use |
|---|---|
| Independent operations, no inter-dependency | Array form |
| Later step depends on earlier result | Interactive form |
| External calls (email, HTTP, Kafka publish) involved | Outside transaction entirely (use an outbox table for "write + publish") |

```ts
// Array form — batched in one round trip
const [user, post] = await prisma.$transaction([
  prisma.user.update({ where: { id }, data: { name } }),
  prisma.post.create({ data: { title, authorId: id } }),
]);

// Interactive form — use tx client only, never the outer prisma client
const post = await prisma.$transaction(async (tx) => {
  const user = await tx.user.findUniqueOrThrow({ where: { id } });
  if (user.role !== 'ADMIN') throw new Error('Forbidden');
  return tx.post.create({ data: { title, authorId: user.id } });
});
```

### Transactions Across Services

Interactive `$transaction` holds a DB connection for its whole duration: keep it
short, no network calls, no user waits. To span several services, pass the
`tx` client down explicitly:

```ts
import { Prisma } from '../generated/prisma/client';

// AccountsService
async debit(tx: Prisma.TransactionClient, accountId: string, amount: number) { /* tx.account.update(...) */ }

// TransfersService
await this.prisma.$transaction(async (tx) => {
  await this.accounts.debit(tx, fromId, amount);
  await this.accounts.credit(tx, toId, amount);
});
```

If threading `tx` through many layers gets noisy, `nestjs-cls` +
`@nestjs-cls/transactional` (Prisma adapter) gives a `@Transactional()`
decorator and `TransactionHost`. Optional; explicit `tx` is fine for most apps.

### PrismaClient Instance

Each `PrismaClient` owns one connection pool. Create exactly one per process.

**NestJS** — one provider, exported from a global module:

```ts
// prisma.service.ts
import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  constructor(config: ConfigService) {
    super({
      adapter: new PrismaPg({
        connectionString: config.getOrThrow<string>('DATABASE_URL'),
        max: 10,                        // pool size per replica
        connectionTimeoutMillis: 5_000, // pg default is 0 = wait forever
        idleTimeoutMillis: 30_000,
      }),
    });
  }

  async onModuleInit() {
    await this.$connect(); // fail fast at boot
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}
// main.ts: app.enableShutdownHooks(); so SIGTERM triggers onModuleDestroy
```

**Plain Node** — module-level singleton:

```ts
// db.ts
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from './generated/prisma/client';

export const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL!, max: 10 }),
});

process.once('SIGTERM', () => void prisma.$disconnect());
```

### N+1 Problem

Loading relations inside a loop issues one query per row.

```ts
// BAD: N+1 — one extra query per user
const users = await prisma.user.findMany();
for (const user of users) {
  const posts = await prisma.post.findMany({ where: { authorId: user.id } });
}

// GOOD: single query
const users = await prisma.user.findMany({ include: { posts: true } });
```

By default `include` runs one extra query per relation level (not per row). The `relationJoins` preview feature adds `relationLoadStrategy: 'join' | 'query'` per query; `join` can explode row counts on large 1:N relations, so benchmark before enabling.

## Code Examples

### Cursor Pagination (preferred for feeds and large datasets)

```ts
async function getPosts(cursor?: string, limit = 20) {
  const items = await prisma.post.findMany({
    where: { published: true },
    orderBy: [
      { createdAt: 'desc' },
      { id: 'desc' }, // secondary sort prevents unstable pagination on duplicate timestamps
    ],
    take: limit + 1,
    ...(cursor && { cursor: { id: cursor }, skip: 1 }),
  });

  const hasNextPage = items.length > limit;
  if (hasNextPage) items.pop();

  return { items, nextCursor: hasNextPage ? items[items.length - 1].id : null };
}
```

Fetch `limit + 1` and pop — canonical way to detect `hasNextPage` without an extra count query. Always include a unique field (e.g. `id`) as a secondary `orderBy` to prevent unstable pagination when multiple rows share the same timestamp. Use offset pagination only when users need to jump to arbitrary pages (admin tables).

### Soft Delete

```ts
// Always filter explicitly — do not rely on middleware (hides behavior, hard to debug)
const activeUsers = await prisma.user.findMany({ where: { deletedAt: null } });

await prisma.user.update({ where: { id }, data: { deletedAt: new Date() } });
await prisma.user.update({ where: { id }, data: { deletedAt: null } }); // restore
```

### Error Handling

```ts
import { Prisma } from '../generated/prisma/client';

try {
  await prisma.user.create({ data: { email } });
} catch (e) {
  if (e instanceof Prisma.PrismaClientKnownRequestError) {
    if (e.code === 'P2002') throw new ConflictError('Email already exists');
    if (e.code === 'P2025') throw new NotFoundError('Record not found');
    if (e.code === 'P2003') throw new BadRequestError('Referenced record does not exist');
  }
  throw e;
}
```

Common codes: `P2002` unique violation · `P2025` not found · `P2003` foreign key violation.

Catch at the service boundary and translate to domain errors. Never expose raw Prisma messages to API consumers.

### Connection Pool Sizing

With driver adapters, `?connection_limit=` / `?pool_timeout=` in the URL are
not Prisma's pool settings anymore. Configure the `pg` pool via the adapter
(`max`, `connectionTimeoutMillis`, `idleTimeoutMillis`; see `PrismaService` above).

- Total connections = `max` x replicas x processes. Keep it under the DB's
  `max_connections` minus headroom for migrations and admin.
- Behind PgBouncer in transaction mode, keep `max` small and avoid session
  features (advisory locks, `SET`, prepared statements outside the pooler's support).

## Anti-Patterns

### `updateMany` returns a count, not records

```ts
// BAD: result is { count: 2 } — users[0] is undefined
const users = await prisma.user.updateMany({ where: { role: 'GUEST' }, data: { role: 'USER' } });

// GOOD (PostgreSQL, CockroachDB, SQLite): returns the updated rows
const updated = await prisma.user.updateManyAndReturn({
  where: { role: 'GUEST' },
  data: { role: 'USER' },
});
```

`deleteMany` returns `{ count: n }` only. On MySQL, `updateManyAndReturn` is
unavailable: select IDs, update, then re-fetch inside one transaction.

### `$transaction` interactive form times out after 5 seconds

```ts
// BAD: external call inside transaction exceeds 5s default → "Transaction already closed"
await prisma.$transaction(async (tx) => {
  const user = await tx.user.findUniqueOrThrow({ where: { id } });
  await sendWelcomeEmail(user.email); // external call
  await tx.user.update({ where: { id }, data: { emailSent: true } });
});

// GOOD: external calls outside the transaction
const user = await prisma.user.findUniqueOrThrow({ where: { id } });
await sendWelcomeEmail(user.email);
await prisma.user.update({ where: { id }, data: { emailSent: true } });

// Only raise timeout when bulk processing genuinely needs it
await prisma.$transaction(async (tx) => { ... }, { timeout: 30_000 });
```

### `migrate dev` can reset the database

`migrate dev` detects schema drift and may prompt to reset the DB, dropping all data.

```bash
# NEVER on shared dev, staging, or production
npx prisma migrate dev --name add_column

# Safe everywhere except local solo dev
npx prisma migrate deploy

# Check status without applying
npx prisma migrate status
```

Never use `prisma db push` against shared or production databases: no migration
history, can drop data. See `database-migrations` for lock-safe SQL (CIC, NOT VALID).

### Manually editing a migration file breaks future deploys

Prisma checksums every migration file. Editing after apply causes `P3006 checksum mismatch` on every environment where the original already ran. Create a new migration instead.

### Breaking schema changes require multi-step migration

Adding `NOT NULL` to an existing column or renaming a column in one migration will lock the table or drop data. Use expand-and-contract:

```bash
# Step 1: create migration locally, then deploy
npx prisma migrate dev --name add_new_column   # local only
npx prisma migrate deploy                       # staging / production
```

```ts
// Step 2: backfill in a script/job, in bounded keyset batches (not one giant updateMany).
// Pattern: see `database-migrations` → Large Data Migrations.
```

```bash
# Step 3: create the NOT NULL constraint migration locally, then deploy
npx prisma migrate dev --name make_new_column_required  # local only
npx prisma migrate deploy                               # staging / production
```

### Soft delete + `findUniqueOrThrow` leaks deleted records

`findUniqueOrThrow` throws `P2025` only when the row does not exist in the DB. Soft-deleted rows still exist and are returned without error.

`findUniqueOrThrow` requires a unique constraint field in `where` — adding `deletedAt: null` alongside `id` breaks the type because `{ id, deletedAt }` is not a compound unique constraint. Use `findFirstOrThrow` instead.

```ts
// BAD: returns soft-deleted user
const user = await prisma.user.findUniqueOrThrow({ where: { id } });

// BAD: Prisma type error — { id, deletedAt } is not a unique constraint
const user = await prisma.user.findUniqueOrThrow({ where: { id, deletedAt: null } });

// GOOD: findFirstOrThrow supports arbitrary where conditions
const user = await prisma.user.findFirstOrThrow({ where: { id, deletedAt: null } });
```

### `deleteMany` without `where` deletes every row

```ts
// BAD: silently wipes the table
await prisma.post.deleteMany();

// GOOD
await prisma.post.deleteMany({ where: { authorId: userId } });
```

## Best Practices

| Rule | Reason |
|---|---|
| `migrate deploy` in CI/CD, `migrate dev` only locally | `migrate dev` can reset the DB on drift |
| Map entities to response DTOs | Prevents leaking internal fields |
| Catch `PrismaClientKnownRequestError` at service boundary | Translate to domain errors |
| Prefer `*OrThrow` methods over manual null checks | Throws P2025 automatically; use `findFirstOrThrow` when filtering non-unique fields |
| Size the `pg` pool on the adapter (`max` x replicas < `max_connections`) | URL pool params do not apply with adapters |
| Always provide `where` on `deleteMany` | Prevents accidental table wipe |
| Keep interactive transactions short; no external calls inside | Holds a connection; 5s default timeout |

## Related Skills

- `nestjs`, `nestjs-data` — NestJS module layout and persistence conventions
- `postgres-best-practices`, `postgresql-table-design` — indexing, types, pooling
- `database-migrations` — lock-safe production migrations
