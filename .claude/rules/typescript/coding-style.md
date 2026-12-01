---
paths:
  - "**/*.ts"
  - "**/*.mts"
  - "**/*.cts"
  - "**/tsconfig*.json"
---
# TypeScript (Node backend)

> Adapted from ECC `rules/typescript/*` (MIT), FE parts removed. NestJS specifics: `nestjs/`.

## Types
- `strict: true`. No `any` in app code — `unknown` for untrusted data, then validate/narrow. No `@ts-ignore`; `@ts-expect-error` only with a reason.
- Explicit parameter and return types on exported functions and public class methods; let locals infer.
- `interface` for object shapes, `type` for unions/intersections; string-literal unions or `as const` objects over `enum` unless the project uses enums (Prisma/TypeORM enums are fine).
- `switch` over a union/enum is exhaustive: `default: { const unreachable: never = value; throw new Error('unhandled state: ' + String(unreachable)); }` — adding a member then fails to compile.
- No non-null `!` / `as X` casts to silence errors — handle the `undefined` case. Casts only after validation.
- Types don't exist at runtime: validate every external input (HTTP, messages, env, external API responses) with the project's validator (class-validator DTOs or Zod).

## Async
- Every promise is awaited, returned, or explicitly handled — no floating promises (enable `@typescript-eslint/no-floating-promises` if lint exists). Fire-and-forget work goes to a queue, not `void doThing()`.
- Independent I/O in parallel with `Promise.all` (or `Promise.allSettled` when partial failure is acceptable); bound concurrency for large lists (`p-limit` if installed, or chunking).
- No `async` callbacks in `forEach` (they're not awaited) — use `for...of` or `Promise.all(map)`.
- Never block the event loop: no sync fs/crypto (`readFileSync`, `pbkdf2Sync`, `bcrypt.hashSync`) on the request path, no CPU-heavy loops or huge `JSON.parse` in handlers → worker threads or a queue.
- Outbound I/O has timeouts (`AbortSignal.timeout(ms)` for fetch; client options for axios/DB/Redis).

## Errors
- `catch (error: unknown)` and narrow (`error instanceof X`). Throw `Error` subclasses (domain errors with a `code`), never strings/plain objects.
- Preserve the cause: `throw new PaymentError('charge failed', { cause: error })`.
- `process.on('unhandledRejection')` → log + exit (let the orchestrator restart), don't swallow.

## Modules & runtime
- Follow the project's module system: ESM (`"type": "module"`, relative imports end in `.js`) or CommonJS. Don't mix or convert as a side effect.
- Config via one validated module (`@nestjs/config` + schema, or a Zod-parsed `env.ts`) — no `process.env.X` scattered in services.
- Numbers: `bigint`/`numeric` from Postgres arrive as strings — convert deliberately; money in integer minor units or decimal strings, never float arithmetic.
- Dates: store/transport UTC ISO strings; use `Date`/`Temporal` (if available) consistently, no local-time math.
- No `console.log` — use the project logger (pino / Nest `Logger` with JSON).

## Pitfalls
- `===`/`!==` only (`== null` is the one accepted idiom if the project uses it).
- `Array.prototype.sort()` compares as strings → always pass a comparator for numbers: `sort((a, b) => a - b)`.
- Lookups inside loops → `Set`/`Map`, not `includes`/`find`/`indexOf` (O(n²)). Same for `reduce` with `{...acc}` / `[...acc]` spreads — mutate a local accumulator.
- Independent `await`s inside a loop run sequentially → `Promise.all` (bounded, see Async).
- `for...of` over arrays, never `for...in` (iterates keys as strings, includes inherited props). `Number.parseInt(s, 10)` with an explicit radix, or `Number(s)`.
- Regexes as module-level constants, not rebuilt with `new RegExp` per call; never build one from user input without escaping (ReDoS).

## Testing
- Jest or Vitest — whatever the project uses (new Nest 12 projects: Vitest). API tests with supertest against the Nest app; integration with Testcontainers.
- Package manager from the lockfile (`pnpm-lock.yaml` → pnpm, `package-lock.json` → npm, `yarn.lock` → yarn).
