# Spring Boot 4 + Spring for Apache Kafka 4.x

Deps: `spring-boot-starter-kafka`. Tests: `spring-boot-testcontainers`, `org.testcontainers:testcontainers-kafka`, `testcontainers-junit-jupiter`, `org.awaitility:awaitility`.
4.x notes: Spring Retry dependency removed — `@RetryableTopic(backOff = @BackOff(...))` uses `org.springframework.kafka.annotation.BackOff`; Jackson 3 classes are `JacksonJsonSerializer/Deserializer` (old `JsonSerializer/Deserializer` deprecated).

## application.yml

```yaml
spring:
  kafka:
    bootstrap-servers: ${KAFKA_BOOTSTRAP}
    producer:
      acks: all                                # idempotence is on by default in kafka-clients
      compression-type: zstd
      key-serializer: org.apache.kafka.common.serialization.StringSerializer
      value-serializer: org.apache.kafka.common.serialization.StringSerializer   # outbox payload is already JSON
      properties:
        linger.ms: 10
        delivery.timeout.ms: 120000
    consumer:
      group-id: notification-service.invoice-emails
      auto-offset-reset: earliest
      enable-auto-commit: false                # container commits after the listener returns
      max-poll-records: 200
      key-deserializer: org.apache.kafka.common.serialization.StringDeserializer
      value-deserializer: org.springframework.kafka.support.serializer.ErrorHandlingDeserializer
      properties:
        spring.deserializer.value.delegate.class: org.springframework.kafka.support.serializer.JacksonJsonDeserializer
        spring.json.value.default.type: com.acme.events.EventEnvelope
        spring.json.use.type.headers: false    # don't trust producer-supplied class names
        group.protocol: consumer               # KIP-848; do NOT also set session.timeout.ms / heartbeat / assignor
        group.instance.id: ${HOSTNAME}         # static membership; Spring suffixes -1..-n per concurrent consumer
    listener:
      ack-mode: batch                          # default; commit after each poll's records are processed
      concurrency: 3                           # <= partition count
      observation-enabled: true                # trace spans + traceparent propagation via headers
    template:
      observation-enabled: true
```

## Outbox write + polling relay (Postgres, JdbcTemplate)

```java
@Service
class InvoiceService {
  private final JdbcTemplate jdbc; private final InvoiceRepository invoices; private final JsonMapper json;

  @Transactional                                   // business row + outbox row: one DB transaction
  public void issue(Invoice inv) {
    invoices.save(inv);
    var env = EventEnvelope.of("billing.invoice.issued", 1, inv.id(), InvoiceIssued.from(inv));
    jdbc.update("""
        insert into outbox(id, aggregatetype, aggregateid, type, payload, created_at)
        values (?, 'invoice', ?, ?, ?::jsonb, now())""",
        env.eventId(), inv.id(), env.type(), json.writeValueAsString(env));
  }
}

@Component
class OutboxRelay {
  private final JdbcTemplate jdbc; private final KafkaTemplate<String, String> kafka;

  @Scheduled(fixedDelay = 500)
  @Transactional
  public void publish() throws Exception {
    // ponytail: run ONE relay instance (or ShedLock) — parallel relays can reorder events of one key
    var rows = jdbc.queryForList("""
        select id, aggregateid, type, payload::text as payload from outbox
        order by created_at, id limit 100 for update skip locked""");
    for (var r : rows) {
      var rec = new ProducerRecord<>("billing.invoice.issued.v1",
          (String) r.get("aggregateid"), (String) r.get("payload"));
      rec.headers().add("event-type", ((String) r.get("type")).getBytes(UTF_8));
      kafka.send(rec).get(10, SECONDS);            // await ack; failure -> rollback -> retried next tick
      jdbc.update("delete from outbox where id = ?", r.get("id"));
    }
  }
}
```

Debezium alternative: drop `OutboxRelay`, run the Postgres connector with `transforms=outbox`, `transforms.outbox.type=io.debezium.transforms.outbox.EventRouter`, `transforms.outbox.route.topic.replacement=billing.${routedByValue}.issued.v1` (adapt routing to your naming).

## Idempotent listener

```java
@Component
class InvoiceIssuedListener {
  private final JdbcTemplate jdbc; private final EmailService email;

  @KafkaListener(topics = "billing.invoice.issued.v1")
  @Transactional                                   // dedup row + side effect commit together
  public void on(EventEnvelope env, @Header(KafkaHeaders.RECEIVED_KEY) String key) {
    if (env.version() != 1) throw new PermanentEventException("unsupported version " + env.version());
    int inserted = jdbc.update("""
        insert into processed_event(consumer_group, event_id, processed_at)
        values ('notification-service.invoice-emails', ?, now()) on conflict do nothing""", env.eventId());
    if (inserted == 0) return;                     // duplicate delivery -> already handled
    email.sendInvoiceIssued(env, /* idempotency key */ env.eventId());
  }
}
```

`processed_event` has `primary key (consumer_group, event_id)`. Non-DB side effects (email/HTTP) must take `eventId` as an idempotency key — the DB transaction can't roll them back.

## Blocking retries + DLT (DefaultErrorHandler)

```java
@Configuration
class KafkaErrorConfig {
  @Bean   // Boot wires a single CommonErrorHandler bean into the auto-configured listener factory
  DefaultErrorHandler errorHandler(ProducerFactory<String, String> pf) {
    var props = pf.getConfigurationProperties();
    var bytes = new KafkaTemplate<>(new DefaultKafkaProducerFactory<>(props, new StringSerializer(), new ByteArraySerializer()));
    var objs  = new KafkaTemplate<>(new DefaultKafkaProducerFactory<>(props, new StringSerializer(), new JacksonJsonSerializer<>()));
    Map<Class<?>, KafkaOperations<?, ?>> templates = new LinkedHashMap<>();
    templates.put(byte[].class, bytes);            // poison pills: raw bytes restored by ErrorHandlingDeserializer
    templates.put(Object.class, objs);             // records that deserialized fine
    var recoverer = new DeadLetterPublishingRecoverer(templates,
        (rec, ex) -> new TopicPartition(rec.topic() + "-dlt", rec.partition()));  // DLT needs >= partitions

    var backOff = new ExponentialBackOffWithMaxRetries(3);
    backOff.setInitialInterval(500); backOff.setMultiplier(2.0); backOff.setMaxInterval(5_000);
    var handler = new DefaultErrorHandler(recoverer, backOff);
    handler.addNotRetryableExceptions(PermanentEventException.class, IllegalArgumentException.class);
    return handler;   // DeserializationException etc. are already not-retryable by default
  }
}
```

DLPR adds headers `kafka_dlt-original-topic/-partition/-offset/-timestamp/-consumer-group`, `kafka_dlt-exception-fqcn/-message/-stacktrace` (`KafkaHeaders.DLT_*`). `DefaultErrorHandler` handles only `RuntimeException`s, not `Error`s.

## Non-blocking retries (@RetryableTopic)

Use when a stuck record must not stall its partition (gives up per-key ordering for the retried record).

```java
@RetryableTopic(
    attempts = "4",                                            // 1 delivery + 3 retries
    backOff = @BackOff(delay = 1000, multiplier = 2.0, maxDelay = 10000),
    exclude = { PermanentEventException.class },               // straight to DLT
    dltProcessingFailureStrategy = DltStrategy.FAIL_ON_ERROR)
@KafkaListener(topics = "billing.invoice.issued.v1")
public void on(EventEnvelope env) { /* same idempotent body */ }

@DltHandler
public void dlt(EventEnvelope env, @Header(KafkaHeaders.ORIGINAL_TOPIC) String topic) { alerts.dlt(topic, env); }
```

Creates `<topic>-retry-<delay>` and `<topic>-dlt` (default suffixes). Global defaults are also available as `spring.kafka.retry.topic.*` properties. Don't configure both `@RetryableTopic` and a `RetryTopicConfiguration` bean for the same topic.

## Kafka transactions (consume → produce only)

`spring.kafka.producer.transaction-id-prefix: tx-${HOSTNAME}-` makes the template transactional and the container sends offsets to the transaction; downstream consumers set `spring.kafka.consumer.isolation-level: read_committed`. Doesn't cover DB writes — use the outbox for those.

## Shutdown

The container stops on context close: it finishes the current records, commits, and closes (bounded by `ContainerProperties.shutdownTimeout`, default 10s). Set `server.shutdown=graceful` and a `spring.lifecycle.timeout-per-shutdown-phase` longer than your worst batch.

## Test (Testcontainers 2 + @ServiceConnection)

```java
@SpringBootTest
@Testcontainers
class InvoiceIssuedListenerIT {
  @Container @ServiceConnection static KafkaContainer kafka = new KafkaContainer("apache/kafka:4.3.2");
  @Container @ServiceConnection static PostgreSQLContainer pg = new PostgreSQLContainer("postgres:18-alpine");

  @Autowired KafkaTemplate<String, String> template;
  @Autowired JdbcTemplate jdbc;
  @MockitoBean EmailService email;

  @Test
  void duplicateDeliveryHasSingleEffect() throws Exception {
    String dup = envelopeJson("evt-1", "inv-1"), next = envelopeJson("evt-2", "inv-1");
    template.send("billing.invoice.issued.v1", "inv-1", dup).get();
    template.send("billing.invoice.issued.v1", "inv-1", dup).get();     // same eventId again
    template.send("billing.invoice.issued.v1", "inv-1", next).get();    // same key => same partition, after dup
    await().atMost(Duration.ofSeconds(15)).untilAsserted(() ->
        verify(email).sendInvoiceIssued(argThat(e -> e.eventId().equals("evt-2")), any()));
    verify(email, times(1)).sendInvoiceIssued(argThat(e -> e.eventId().equals("evt-1")), any());
  }

  @Test
  void poisonPillGoesToDlt() { /* send "not-json" bytes; consume billing.invoice.issued.v1-dlt and assert kafka_dlt-original-offset header */ }
}
```

Imports: `org.testcontainers.kafka.KafkaContainer`, `org.testcontainers.postgresql.PostgreSQLContainer`, `org.springframework.boot.testcontainers.service.connection.ServiceConnection`. For context caching across classes, declare containers as `@Bean`s in a shared `@TestConfiguration` (see `springboot-tdd`).
