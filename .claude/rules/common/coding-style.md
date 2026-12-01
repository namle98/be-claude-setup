# Coding Style

> Adapted from ECC `rules/common/coding-style.md` (MIT). Language rules (`typescript/`, `java/`, `golang/`) extend this file.

## Principles
- **Readable first.** Names say what a thing holds or does; a reader should not need a comment to understand *what*. Comments explain *why* (business reason, non-obvious constraint, workaround link).
- **KISS / YAGNI.** Simplest solution that meets the requirement. No speculative generality: no abstraction before the second real caller, no config for a value that never varies.
- **DRY, with judgment.** Extract real duplication of *knowledge* (a business rule in two places). Two similar-looking snippets that change for different reasons are not duplication.
- **Single responsibility.** A function/class has one reason to change. Split when a unit mixes transport, business logic, and persistence.
- **SOLID is a design lens, not a checklist.** Use Dependency Inversion at real boundaries (DB, broker, external API) so business logic is testable; don't wrap every class in an interface.
- **Explicit over implicit.** Avoid hidden side effects, magic global state, and framework magic the team doesn't already use.
- **Composition over inheritance.** Reuse behavior by injecting/delegating to collaborators; no base classes just to share helpers, no hierarchies deeper than one level of app-owned classes (framework base classes don't count).

## Mutability
- SHOULD prefer immutable values for DTOs, value objects, config, and data passed between layers (TS `readonly`, Java `record`/`final`, Go value types).
- Mutation is fine where it is the idiom: ORM entities (JPA/TypeORM/GORM) inside a transaction, builders, local accumulators, Go structs owned by one goroutine.
- MUST NOT mutate shared state across requests/goroutines/threads without synchronization (module-level caches, singletons, static fields).

## Size & structure
- Functions: aim for one level of abstraction.
- Early return: guard clauses first (validation, not-found, permission, error → `return`/`throw`), happy path last and unindented. No `else` after a branch that returns/throws/continues. Nesting > 3 levels → invert conditions or extract a function.
- No boolean flag parameters that switch behavior (`createUser(dto, true, false)`) → two functions, or an enum/named option.
- ~4+ parameters → one parameter object (Java `record`, Go struct, TS object type). Dependencies go through the constructor, not the parameter list.
- Work that gives the same result every iteration (config/env lookups, regex/formatter construction, I/O for the same key) happens once, before the loop.
- Files: ~200–400 lines typical, ~800 soft ceiling (generated/test files exempt).
- Organize by feature/domain (`orders/`, `users/`), not by technical type across the whole app — unless the project already does otherwise.
- No dead code, commented-out code, or leftover debug prints (`console.log`, `System.out.println`, `fmt.Println`) — use the project logger.

## Values & config
- MUST NOT hardcode environment-specific values (URLs, credentials, hosts, ports, feature flags) — read them from validated config.
- SHOULD replace meaningful literals with named constants/enums (`MAX_LOGIN_ATTEMPTS`, `OrderStatus.PAID`). Obvious literals (`0`, `1`, `""`, HTTP status in an HTTP-layer test) are fine.

## Error handling (all languages)
- MUST NOT swallow errors (empty `catch`, `_ = err`, `catch (Exception e) {}`), or turn a failure into a fake success (`return null`/`[]`/`false` on error) unless "absent" is the documented result.
- MUST add context when propagating (what operation, which id) without leaking secrets.
- MUST NOT use exceptions for normal control flow.
- Log an error **once**, at the boundary that handles it (handler/consumer/job) — not at every layer it passes through.
- Distinguish error kinds: **validation** (client fixable, 400/422) · **business/domain** (rule violated, 409/422/403) · **not found** (404) · **system** (infra/bug, 500/503). See `backend/api-design.md` for the HTTP mapping.

## Type safety (typed languages)
- MUST NOT silence the compiler/linter to make an error go away (`any`, `@ts-ignore`, `@SuppressWarnings` blanket, `//nolint` without reason, unchecked casts). If unavoidable, scope it to one line and add the reason.
- Model the domain in types: enums/unions for states, dedicated types for ids/money where the project does, `BigDecimal`/integer minor units for money — never floating point.
- Types vanish at runtime (TS) or don't cover semantics (all) → validate external input at the boundary anyway.
