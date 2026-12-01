---
paths:
  - "**/*.java"
  - "**/pom.xml"
  - "**/build.gradle*"
---
# Java

> Adapted from ECC `rules/java/*` (MIT). Spring specifics: `springboot/`. Baseline: Java 21 (LTS); use 25 features only if the project targets 25.

## Style
- Formatter/linter the project has (Spotless + google-java-format/palantir, Checkstyle). Don't reformat untouched code.
- Naming: `PascalCase` types, `camelCase` members, `UPPER_SNAKE_CASE` `static final` constants, lowercase packages by feature (`com.acme.orders`), not by layer across the whole app.
- One top-level public type per file. Member order: constants, fields, constructors, public, then private methods.
- `var` for locals when the type is obvious from the right-hand side.

## Modern Java
- `record` for DTOs, commands, events, value objects. Validation annotations work on record components.
- `sealed` interfaces + pattern-matching `switch` for closed result/state hierarchies (exhaustive, no default).
- Text blocks for SQL/JSON; switch expressions; `instanceof` patterns.
- Virtual threads (Java 21) for blocking I/O-heavy workloads when the framework enables them (`spring.threads.virtual.enabled=true`); avoid long `synchronized` blocks around I/O on Java 21–23 (pinning; fixed in 24+).

## Null & Optional
- Return `Optional<T>` from lookups that may find nothing; never return `null` collections (return empty).
- Never `Optional.get()` without a check — use `orElseThrow(() -> new XNotFoundException(id))`, `map`, `orElse`.
- No `Optional` fields/parameters. Use the project's nullness annotations (JSpecify `@Nullable`/`@NullMarked` in Spring 7 projects).

## Immutability
- Fields `final` by default in services/components/value types; constructor injection only.
- Return unmodifiable views/copies from public APIs (`List.copyOf`). JPA entities are the exception: mutable, but expose intention methods (`order.cancel()`) rather than public setters for every field where practical.

## Exceptions
- Unchecked domain exceptions (`OrderNotFoundException extends DomainException extends RuntimeException`) carrying an error code; mapped to HTTP centrally (`@RestControllerAdvice`), never try/catch-and-return-error in each controller.
- Never `catch (Exception e)` except at top-level boundaries; never empty catch; when wrapping, keep the cause: `throw new PaymentFailedException(orderId, e)`.
- try-with-resources for anything `AutoCloseable`.
- Don't catch `InterruptedException` and continue — restore the flag: `Thread.currentThread().interrupt()`.

## Concurrency
- No shared mutable state in singletons (Spring beans are singletons!). Request data never in fields.
- Prefer `java.util.concurrent` (executors, `ConcurrentHashMap`, `CompletableFuture`, structured concurrency where enabled) over raw `Thread`/`wait/notify`. Executors are bounded and shut down.
- `BigDecimal` for money (compare with `compareTo`, construct from `String`), `java.time` (`Instant`, `OffsetDateTime`) — never `Date`/`Calendar`/`double` money.

## Pitfalls
- No `+`/`+=` string building inside loops (new `String` per iteration, O(n²)) → `StringBuilder`, `String.join`, `Collectors.joining`.
- Compare objects with `equals`, never `==` — `Integer`/`Long` `==` only works inside the cache (-128..127), `String` `==` compares references.
- No `Pattern.compile` / `String.matches` / `replaceAll` / `split(regex)` on hot paths → a `private static final Pattern`.
- No boxed accumulators in loops (`Long total += x`) → primitives.
- Membership checks inside loops → `HashSet`/`HashMap`, not `List.contains`/`indexOf` (O(n²)).
- Don't remove from a collection while for-each iterating it (`ConcurrentModificationException`) → `removeIf` or an `Iterator`.
- Logger placeholders, not concatenation: `log.debug("order {}", id)`. `ObjectMapper` is thread-safe — inject the bean, don't `new` it per call.

## Testing
- JUnit 5 + AssertJ + Mockito; Testcontainers for real DB/broker. Naming: `methodName_condition_expectedResult` or `@DisplayName`.
- `@ParameterizedTest` for input tables. Mock collaborators you own only at real boundaries.
- Coverage via JaCoCo; focus on domain/service code.
- Static checks in CI where present: SpotBugs/Error Prone, OWASP dependency-check.
