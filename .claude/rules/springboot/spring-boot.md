---
paths:
  - "**/*.java"
  - "**/*.kt"
  - "**/application*.yml"
  - "**/application*.yaml"
  - "**/application*.properties"
  - "**/pom.xml"
  - "**/build.gradle*"
---
# Spring Boot

> Target Spring Boot 4.x (Framework 7, Security 7, Jakarta EE 11, Hibernate 7, Jackson 3); check `pom.xml`/`build.gradle` — on Boot 3.x use the 3.x equivalents. Depth: skills `springboot-security`, `springboot-tdd`, `jpa-patterns`, `mybatis-patterns`.

## Beans & structure
- Constructor injection only (single constructor, `final` fields, no `@Autowired` on fields). Lombok `@RequiredArgsConstructor` OK if the project uses Lombok.
- Package by feature: `com.acme.orders.{api,application,domain,infrastructure}` or the project's existing layout.
- `@RestController` thin → `@Service` (business, `@Transactional`) → `Repository` (Spring Data / MyBatis mapper / `JdbcClient`).
- Beans are singletons: no request state in fields.
- Typed config with `@ConfigurationProperties` (records) + `@Validated`; no `@Value` sprinkled across services. Profiles only for environment differences.

## Web layer
- Request/response DTOs as `record`s with Bean Validation (`@Valid @RequestBody`, `@NotBlank`, `@Size`, `@Positive`); `@Validated` on the class for `@PathVariable`/`@RequestParam` constraints.
- One `@RestControllerAdvice` maps domain exceptions → team envelope / `ProblemDetail`. No try/catch-and-return-error in controllers.
- Never return JPA entities; map to DTOs (manual static `from()` or MapStruct if present).
- `spring.jpa.open-in-view=false` (lazy loading must not leak into the web layer).
- Pagination: accept page/size (cap `size`, e.g. `spring.data.web.pageable.max-page-size`), or keyset for large tables; whitelist sort properties.

## Transactions
- `@Transactional` on service methods that are business operations; `@Transactional(readOnly = true)` for read paths.
- Proxy rules: no effect on `private` methods or self-invocation (`this.other()`); checked exceptions don't roll back by default (`rollbackFor` if you throw them).
- No HTTP calls, message publishing, or email inside the transaction → `@TransactionalEventListener(phase = AFTER_COMMIT)` or an outbox row.
- Optimistic locking with `@Version` on concurrently edited entities; handle `ObjectOptimisticLockingFailureException` → 409.

## Data (JPA)
- Avoid N+1: fetch joins / `@EntityGraph` per query, `default_batch_fetch_size`; never `FetchType.EAGER` on collections. Two `List` fetch joins → `MultipleBagFetchException`.
- Fetch join + pagination paginates in memory → two-step (page ids, then fetch).
- Projections (records/interfaces) for read-only lists. Bulk updates via `@Modifying` JPQL or `JdbcClient`, not load-modify-save loops.
- Schema & data migrations via Flyway — see `springboot/flyway.md`; `spring.jpa.hibernate.ddl-auto=validate` (or `none`) outside throwaway local DBs. Never edit an applied migration.

## HTTP clients & resilience
- `RestClient` (sync) / `WebClient` (only in reactive apps) / `@HttpExchange` interface clients — not `RestTemplate` for new code. Configure connect/read timeouts on the request factory.
- Retries: Spring Framework 7 `@Retryable` / resilience4j if present; bounded with backoff; only idempotent calls.

## Security
- `SecurityFilterChain` bean with lambda DSL; deny by default (`anyRequest().authenticated()`); JWT via `oauth2ResourceServer(o -> o.jwt(...))` with issuer/audience validation.
- Method security `@PreAuthorize` for role checks; ownership checks in the service/query (`findByIdAndOwnerId`).
- CSRF: disable only for stateless token APIs; keep it for cookie sessions. CORS from config, explicit origins.
- Actuator: expose only `health`, `info`, `prometheus` publicly as needed; everything else secured.

## Observability & ops
- SLF4J with parameterized messages (`log.info("order created id={}", id)`), JSON output (structured logging `logging.structured.format.console=ecs|logstash`) in non-local profiles; MDC for request/trace id (Micrometer Tracing does this).
- Micrometer + Actuator metrics; `management.endpoint.health.probes.enabled=true` for liveness/readiness groups.
- Graceful shutdown: `server.shutdown=graceful` + `spring.lifecycle.timeout-per-shutdown-phase`.
- Virtual threads (`spring.threads.virtual.enabled=true`) for blocking I/O workloads — check pool sizes (DB pool is still the limit).

## Testing
- Slices: `@WebMvcTest` + `MockMvcTester`, `@DataJpaTest` with Testcontainers, `@SpringBootTest` only for full integration. `@MockitoBean` (not deprecated `@MockBean`). Containers via `@ServiceConnection`.
- Messaging: Spring Kafka / Spring AMQP specifics in `kafka/`, `rabbitmq/` rules and `kafka-patterns` / `rabbitmq-patterns` skills.
