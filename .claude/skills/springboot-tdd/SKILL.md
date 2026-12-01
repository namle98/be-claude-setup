---
name: springboot-tdd
description: Test-driven development for Spring Boot 4 with JUnit 5, Mockito, @MockitoBean, MockMvcTester, RestTestClient, Testcontainers 2 with @ServiceConnection, and JaCoCo. Use when writing or fixing tests for a Spring Boot service, adding features or endpoints test-first, or wiring slice/integration tests.
metadata:
  origin: ECC (MIT), adapted for Spring Boot 4.x / Testcontainers 2
---

# Spring Boot TDD (Boot 4)

## Workflow

1) Write a failing test. 2) Write the minimal code to pass it. 3) Refactor while green. 4) Enforce coverage (JaCoCo).

Pick the smallest scope that proves the behavior: plain unit test, then a slice (`@WebMvcTest`, `@DataJpaTest`), then `@SpringBootTest`.

## Boot 4 Test Dependencies

Boot 4 is modular: each technology has its own `-test` starter. `spring-boot-starter-test` alone no longer brings the web/JPA slices.

| Need | Starter (test scope) | Annotation package |
|---|---|---|
| `@WebMvcTest`, `@AutoConfigureMockMvc`, `RestTestClient` | `spring-boot-starter-webmvc-test` | `org.springframework.boot.webmvc.test.autoconfigure` |
| `@DataJpaTest` | `spring-boot-starter-data-jpa-test` | `org.springframework.boot.data.jpa.test.autoconfigure` |
| `@AutoConfigureTestDatabase` | (via data-jpa-test / `spring-boot-starter-jdbc-test`) | `org.springframework.boot.jdbc.test.autoconfigure` |
| `@AutoConfigureRestTestClient` | (via webmvc-test) | `org.springframework.boot.resttestclient.autoconfigure` |
| Testcontainers | `spring-boot-testcontainers` + `org.testcontainers:testcontainers-postgresql` (`-kafka`, `-rabbitmq`, `-junit-jupiter`) | `org.springframework.boot.testcontainers.service.connection` |
| Security | `spring-boot-starter-security-test` | `org.springframework.security.test...` |

Testcontainers 2 renamed artifacts (`testcontainers-<module>`) and packages (`org.testcontainers.postgresql.PostgreSQLContainer`, `org.testcontainers.kafka.KafkaContainer`, `org.testcontainers.rabbitmq.RabbitMQContainer`). The old `org.testcontainers.containers.*` classes are deprecated.

## Unit Tests (JUnit 5 + Mockito)

```java
@ExtendWith(MockitoExtension.class)
class MarketServiceTest {
  @Mock MarketRepository repo;
  @InjectMocks MarketService service;

  @Test
  void createsMarket() {
    when(repo.save(any())).thenAnswer(inv -> inv.getArgument(0));
    Market result = service.create(new CreateMarketRequest("name", "desc"));
    assertThat(result.name()).isEqualTo("name");
  }
}
```

Use `@ParameterizedTest` for variants. Avoid partial mocks.

## Web Slice (`@WebMvcTest` + `MockMvcTester`)

`@MockBean` was removed. Use `@MockitoBean` (`org.springframework.test.context.bean.override.mockito`).

```java
@WebMvcTest(MarketController.class)
class MarketControllerTest {
  @Autowired MockMvcTester mvc;              // AssertJ-based, auto-configured
  @MockitoBean MarketService marketService;

  @Test
  void returnsMarkets() {
    when(marketService.list(any())).thenReturn(Page.empty());

    assertThat(mvc.get().uri("/api/markets"))
        .hasStatusOk()
        .bodyJson().extractingPath("$.content").asArray().isEmpty();
  }
}
```

Secured endpoints: add `spring-boot-starter-security-test` and use `@WithMockUser` or `.with(jwt().authorities(...))`. Also test the 401/403 paths.

## Shared Containers with `@ServiceConnection`

`@ServiceConnection` replaces `@DynamicPropertySource` wiring. Boot derives the connection details from the container.

```java
@TestConfiguration(proxyBeanMethods = false)
class TestcontainersConfig {
  @Bean @ServiceConnection
  PostgreSQLContainer postgres() { return new PostgreSQLContainer("postgres:17-alpine"); }

  @Bean @ServiceConnection
  KafkaContainer kafka() { return new KafkaContainer("apache/kafka-native:3.9.1"); }

  @Bean @ServiceConnection
  RabbitMQContainer rabbit() { return new RabbitMQContainer("rabbitmq:4-management-alpine"); }
}
```

Declare only the containers the test needs. Bean-declared containers are shared by the cached context. `@DynamicPropertySource` is still the fallback for settings that `@ServiceConnection` does not cover.

## Persistence Slice (`@DataJpaTest`)

```java
@DataJpaTest
@Import(TestcontainersConfig.class)   // default Replace.NON_TEST keeps the @ServiceConnection DB
class MarketRepositoryTest {
  @Autowired MarketRepository repo;

  @Test
  void findsBySlug() {
    repo.save(new MarketEntity("Test", "test"));
    assertThat(repo.findBySlug("test")).isPresent();
  }
}
```

Run against the production DB engine, not H2. Use the same migrations (Flyway/Liquibase) the app uses.

## Integration (`@SpringBootTest` + `RestTestClient`)

Prefer `RestTestClient` over `TestRestTemplate`.

```java
@SpringBootTest(webEnvironment = WebEnvironment.RANDOM_PORT)
@AutoConfigureRestTestClient
@Import(TestcontainersConfig.class)
class MarketIntegrationTest {
  @Autowired RestTestClient client;

  @Test
  void createsMarket() {
    client.post().uri("/api/markets")
        .contentType(MediaType.APPLICATION_JSON)
        .body("""
          {"name":"Test","description":"Desc"}
          """)
        .exchange()
        .expectStatus().isCreated();
  }
}
```

For messaging, assert the side effect with Awaitility (`await().untilAsserted(...)`). Do not use `Thread.sleep`. See `kafka-patterns` / `rabbitmq-patterns`.

## Coverage (JaCoCo)

```xml
<plugin>
  <groupId>org.jacoco</groupId>
  <artifactId>jacoco-maven-plugin</artifactId>
  <version>0.8.14</version>
  <executions>
    <execution><goals><goal>prepare-agent</goal></goals></execution>
    <execution><id>report</id><phase>verify</phase><goals><goal>report</goal></goals></execution>
  </executions>
</plugin>
```

- Maven: `mvn verify`. Gradle: `./gradlew test jacocoTestReport`.
- Keep contexts cacheable: share one `TestcontainersConfig`, avoid `@DirtiesContext`, and limit distinct `@MockitoBean` combinations. Each distinct set creates a new context.

**Remember**: Test behavior, not implementation. Keep tests fast, isolated, and deterministic.
