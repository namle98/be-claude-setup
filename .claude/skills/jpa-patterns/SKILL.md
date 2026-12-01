---
name: jpa-patterns
description: JPA/Hibernate 7 patterns for Spring Boot 4 - entity IDs and batching, optimistic locking, relationships and N+1 (fetch joins, entity graphs, batch fetching), pagination pitfalls, DTO projections, transactions, and pooling. Use when designing JPA entities or repositories, or when fixing N+1, slow queries, lazy-loading, pagination, or transaction bugs.
metadata:
  origin: ECC (MIT), adapted for Spring Boot 4.x / Hibernate 7
---

# JPA/Hibernate Patterns (Boot 4 / Hibernate 7)

## When to Activate

- Designing entities, IDs, relationships
- N+1, `LazyInitializationException`, `MultipleBagFetchException`, slow pages
- Transaction boundaries, concurrent updates, bulk inserts

## Baseline Config

```properties
spring.jpa.open-in-view=false                 # Boot defaults to true (warns); lazy loads must happen inside @Transactional
spring.jpa.hibernate.ddl-auto=validate        # schema via Flyway/Liquibase, see database-migrations
spring.jpa.properties.hibernate.default_batch_fetch_size=50
spring.jpa.properties.hibernate.jdbc.batch_size=50
spring.jpa.properties.hibernate.order_inserts=true
spring.jpa.properties.hibernate.order_updates=true
spring.jpa.properties.hibernate.query.fail_on_pagination_over_collection_fetch=true
```

## Entity Design

```java
@Entity
@Table(name = "markets")
@EntityListeners(AuditingEntityListener.class)   // + @EnableJpaAuditing on a @Configuration
public class MarketEntity {
  @Id
  @GeneratedValue(strategy = GenerationType.SEQUENCE, generator = "market_seq")
  @SequenceGenerator(name = "market_seq", sequenceName = "market_seq", allocationSize = 50)
  private Long id;

  @Version private long version;                 // optimistic locking

  @Column(nullable = false, unique = true, length = 120)
  private String slug;

  @Enumerated(EnumType.STRING)
  private MarketStatus status = MarketStatus.ACTIVE;

  @CreatedDate private Instant createdAt;
  @LastModifiedDate private Instant updatedAt;
}
```

### ID strategy vs batching

- `IDENTITY` **disables JDBC insert batching** because Hibernate must execute each insert to read the generated key. Then `saveAll` + `jdbc.batch_size` does nothing for inserts.
- Use `SEQUENCE` with `allocationSize > 1` for batch-heavy tables. Hibernate's pooled optimizer then fetches one sequence value per 50 IDs. The DB sequence's `INCREMENT BY` must equal `allocationSize`.
- MySQL has no sequences. Do not emulate them with `GenerationType.TABLE` because it causes row-lock contention. Keep `IDENTITY` and do bulk inserts with plain JDBC (`JdbcClient`/`batchUpdate`) and `rewriteBatchedStatements=true` on the JDBC URL. See `mysql`.
- App-generated UUIDs (prefer time-ordered v7) also allow batching and avoid the round trip.

### Optimistic locking

`@Version` makes a stale update throw `ObjectOptimisticLockingFailureException`. Map it to 409, or retry the whole transaction. Use pessimistic locks (`@Lock(PESSIMISTIC_WRITE)`) only for short, hot-row critical sections.

## Relationships and N+1

```java
@ManyToOne(fetch = FetchType.LAZY)              // @ManyToOne/@OneToOne default to EAGER - always override
private MarketEntity market;

@OneToMany(mappedBy = "market", cascade = CascadeType.ALL, orphanRemoval = true)
private List<PositionEntity> positions = new ArrayList<>();
```

Ways to load associations, in order of preference:
1. **DTO projection**: fetch only the columns the read path needs (below).
2. **`JOIN FETCH` / `@EntityGraph`** for a single entity or a non-paged list:
   ```java
   @EntityGraph(attributePaths = "positions")
   Optional<MarketEntity> findWithPositionsById(Long id);
   ```
3. **Batch fetching** (`default_batch_fetch_size`, or `@BatchSize(size = 50)` on the collection) turns N+1 into about N/50+1 queries. It is a safe global default.

### Traps

- **`MultipleBagFetchException`**: you fetch-joined two `List` (bag) collections in one query. Fix it by fetching one collection per query, or by relying on batch fetching for the second. Switching to `Set` only hides the problem behind a Cartesian product.
- **`JOIN FETCH` + `Pageable` on a collection**: Hibernate logs `HHH90003004 firstResult/maxResults specified with collection fetch; applying in memory`. It loads **all** rows and pages in the JVM. The config above turns this into an error. Use a two-step query:
  ```java
  @Query("select m.id from MarketEntity m where m.status = :s")
  Page<Long> findIdsByStatus(MarketStatus s, Pageable p);

  @Query("select distinct m from MarketEntity m left join fetch m.positions where m.id in :ids")
  List<MarketEntity> findWithPositionsByIdIn(Collection<Long> ids);   // re-sort to page order
  ```
- `FetchType.EAGER` on collections is never the fix.

## DTO Projections

```java
public record MarketSummary(Long id, String name, MarketStatus status) {}

// class-based: constructor expression
@Query("select new com.example.MarketSummary(m.id, m.name, m.status) from MarketEntity m where m.status = :s")
Page<MarketSummary> findSummaries(MarketStatus s, Pageable p);

// interface-based: derived query, closed projection
interface MarketView { Long getId(); String getName(); }
List<MarketView> findByStatus(MarketStatus s);
```

Projections are not managed entities: they have no dirty checking, no lazy-load surprises, and use less memory.

## Transactions

- Put `@Transactional` on service methods, not on controllers or repositories.
- Put `@Transactional(readOnly = true)` on read services. It skips dirty checking/flush and can route to a read replica.
- **Proxy rule**: `@Transactional` has no effect on `private` methods or on self-invocation (`this.save()` inside the same bean). Move the method to another bean, or call it through the injected proxy.
- Keep transactions short. No remote HTTP calls or message publishing inside them; use an outbox (see `kafka-patterns` / `rabbitmq-patterns`).
- Bulk `@Modifying @Query` updates bypass the persistence context. Use `@Modifying(clearAutomatically = true)` and remember they skip `@Version`.

## Pagination

- `Page<T>` runs an extra `count` query. Use `Slice<T>` when you do not need the total.
- For deep pages, use keyset pagination: `where m.id > :lastId order by m.id` with `Limit.of(n)`, or Spring Data `ScrollPosition`/`Window`.

## Pooling (HikariCP)

```properties
spring.datasource.hikari.maximum-pool-size=20     # size to the DB connection budget, not to the thread count
spring.datasource.hikari.connection-timeout=30000
```

## Testing and Diagnostics

- Use `@DataJpaTest` with Testcontainers on the real engine (see `springboot-tdd`).
- Log SQL with `logging.level.org.hibernate.SQL=DEBUG` and `logging.level.org.hibernate.orm.jdbc.bind=TRACE`. Count statements with `hibernate.generate_statistics=true` in tests.
- Engine-specific tuning: `postgres-best-practices`, `mysql`.
