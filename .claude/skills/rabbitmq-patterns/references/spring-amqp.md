# Spring Boot 4 + Spring AMQP 4.x

Starter: `spring-boot-starter-rabbitmq` (AMQP 0.9.1, `RabbitTemplate`, `@RabbitListener`). Tests: `spring-boot-starter-rabbitmq-test` + Testcontainers. `spring-boot-starter-amqp-rabbitmq` is the AMQP 1.0 client: not covered here.

## Configuration

```yaml
spring:
  rabbitmq:
    addresses: amqp://rabbit-0:5672,amqp://rabbit-1:5672,amqp://rabbit-2:5672
    username: ${RABBITMQ_USER}
    password: ${RABBITMQ_PASSWORD}
    requested-heartbeat: 15s
    publisher-confirm-type: correlated   # confirms per message via CorrelationData
    publisher-returns: true
    template:
      mandatory: true                    # unroutable -> returned, not silently dropped
      observation-enabled: true          # Micrometer: traceparent injected on publish
    listener:
      simple:
        acknowledge-mode: auto           # container acks after the listener returns
        prefetch: 10                     # container default is 250: too many for slow handlers
        concurrency: 4
        default-requeue-rejected: true   # Option A (4.3+ delayed retry). Option B: false
        force-stop: true                 # on shutdown, stop after the current message
        observation-enabled: true
        retry:
          enabled: false                 # in-memory retry blocks the consumer thread; use broker retries
```

Notes:
- `acknowledge-mode: auto` = manual ack done by the container: ack when the listener returns, `basicReject` when it throws (requeue unless `default-requeue-rejected: false` or the exception is/wraps `AmqpRejectAndDontRequeueException`). Message conversion failures are rejected without requeue.
- On 4.3+ `basicReject(requeue=true)` counts toward `delivery-limit` (a `basicNack` requeue does not). Spring uses `basicReject` for a single failed message.
- `spring.rabbitmq.listener.simple.retry.*` uses `max-retries` (Boot 4 name, default 3), `initial-interval`, `multiplier`, `max-interval`. Only for sub-second blips; it holds the message and the thread.
- `CachingConnectionFactory` keeps one long-lived connection and caches channels. Boot does not split publishing from consuming: call `rabbitTemplate.setUsePublisherConnection(true)` (e.g. in a `RabbitTemplateCustomizer`) so a resource alarm that blocks publishing does not stall listeners.

## Topology (consumer service)

`Declarables` beans are declared by the auto-configured `RabbitAdmin` on connect (and redeclared after reconnect).

```java
@Configuration
class BillingTopology {
  static final String EVENTS = "orders.events";              // owned by the orders service
  static final String QUEUE = "billing.orders.charge";

  @Bean
  Declarables billingOrdersCharge() {
    var events = new TopicExchange(EVENTS);                   // durable by default
    var queue = QueueBuilder.durable(QUEUE).quorum()
        .deadLetterExchange("")                               // default exchange routes by queue name
        .deadLetterRoutingKey(QUEUE + ".dlq")
        .deliveryLimit(5)                                     // prefer a policy if ops tune it
        .build();
    var dlq = QueueBuilder.durable(QUEUE + ".dlq").quorum().build();
    return new Declarables(events, queue, dlq,
        BindingBuilder.bind(queue).to(events).with("order.created.v1"));
  }
}
```

Option A (4.3+): add `delayed-retry-*` with a policy (SKILL.md section 6) or `.withArgument("x-delayed-retry-type", "failed")`, `x-delayed-retry-min`, `x-delayed-retry-max`. Option B: also declare `QUEUE + ".retry.5s"` etc. with `.quorum().ttl(5000).deadLetterExchange("").deadLetterRoutingKey(QUEUE)`.

JSON: declare a `MessageConverter` bean, `new JacksonJsonMessageConverter()` (Jackson 3; Boot wires it into the template and listener factory).

## Publishing with confirms and returns

```java
@Component
class OutboxRelay {
  private final RabbitTemplate rabbit;
  OutboxRelay(RabbitTemplate rabbit) { this.rabbit = rabbit; }

  /** Called by the outbox poller; mark the row sent only if this returns. */
  void publish(OutboxRow row) throws Exception {
    var cd = new CorrelationData(row.messageId());
    rabbit.convertAndSend("orders.events", row.type(), row.payload(), m -> {
      var p = m.getMessageProperties();
      p.setMessageId(row.messageId());
      p.setType(row.type());                                  // "order.created.v1"
      p.setTimestamp(Date.from(row.createdAt()));
      p.setCorrelationId(row.correlationId());
      p.setDeliveryMode(MessageDeliveryMode.PERSISTENT);      // already the default; keep explicit
      return m;
    }, cd);
    var confirm = cd.getFuture().get(10, TimeUnit.SECONDS);   // TimeoutException = not published
    if (!confirm.ack()) throw new IllegalStateException("nacked: " + confirm.reason());
    if (cd.getReturned() != null)                             // returned arrives before the ack
      throw new IllegalStateException("unroutable: " + cd.getReturned().getReplyText());
  }
}
```

For throughput, send a batch, collect the futures, then wait for all of them.

Delayed delivery on RabbitMQ 4.4+ quorum queues: `p.setDeliveryTime(Instant.now().plusSeconds(60))` (Spring AMQP 4.2+). The old `setDelayLong`/`x-delay` API targets the archived plugin and is deprecated.

## Consuming (Option A: broker-side retry, 4.3+)

```java
@Component
class ChargeListener {
  private final BillingService billing;
  ChargeListener(BillingService billing) { this.billing = billing; }

  @RabbitListener(queues = BillingTopology.QUEUE)
  void onOrderCreated(OrderCreated event,
                      @Header(AmqpHeaders.MESSAGE_ID) String messageId) {
    try {
      billing.chargeOnce(messageId, event);                   // transient errors propagate -> reject(requeue)
    } catch (InvalidOrderException e) {
      throw new AmqpRejectAndDontRequeueException("permanent: " + e.getMessage(), e);  // -> DLQ
    }
  }
}

@Service
class BillingService {
  private final JdbcClient jdbc;
  BillingService(JdbcClient jdbc) { this.jdbc = jdbc; }

  @Transactional
  public void chargeOnce(String messageId, OrderCreated e) {
    int inserted = jdbc.sql("""
        insert into processed_message(consumer, message_id) values ('billing.orders.charge', ?)
        on conflict do nothing""").param(messageId).update();
    if (inserted == 0) return;                                // duplicate delivery: already done
    // ... charge, write state, enqueue outbox rows; all in this transaction
  }
}
```

## Consuming (Option B: TTL wait queues, any 4.x)

Set `default-requeue-rejected: false`. On a transient error, republish a copy to the next tier, wait for the confirm, then return normally (the container acks the original):

```java
private static final List<String> TIERS = List.of("5s", "30s", "5m");

@RabbitListener(queues = BillingTopology.QUEUE)
void onMessage(Message message) throws Exception {
  try {
    handle(message);
  } catch (TransientException e) {
    var props = message.getMessageProperties();
    Number n = props.getHeader("x-retry-count");
    int attempt = n == null ? 0 : n.intValue();
    if (attempt >= TIERS.size()) throw new AmqpRejectAndDontRequeueException("retries exhausted", e);
    props.setHeader("x-retry-count", attempt + 1);
    var cd = new CorrelationData(props.getMessageId() + ":" + (attempt + 1));
    rabbit.send("", BillingTopology.QUEUE + ".retry." + TIERS.get(attempt), message, cd);
    if (!cd.getFuture().get(10, TimeUnit.SECONDS).ack()) throw e;  // fall back to reject -> DLQ
  }
}
```

## Manual ack (when you need control over the channel)

```java
@RabbitListener(queues = "billing.orders.charge", ackMode = "MANUAL")
void on(Message m, Channel channel, @Header(AmqpHeaders.DELIVERY_TAG) long tag) throws IOException {
  try { handle(m); channel.basicAck(tag, false); }
  catch (PermanentException e) { channel.basicReject(tag, false); }
  catch (Exception e) { channel.basicReject(tag, true); }      // counted on 4.3+; needs delivery-limit
}
```

## Shutdown, blocked connections, observability

- Graceful shutdown: on context close, stopping a container cancels consumers, waits up to `shutdownTimeout` (default 5 s) for in-flight messages, then closes channels. Raise it with a `ContainerCustomizer<SimpleMessageListenerContainer>` bean: `c -> c.setShutdownTimeout(30_000)`.
- Blocked connections: listen for `ConnectionBlockedEvent` / `ConnectionUnblockedEvent` (application events) and expose a gauge. Always wait for confirms with a timeout (as above) so publishes fail instead of hanging.
- Observation: with `micrometer-tracing` + an OTel bridge, `observation-enabled` on template and listener propagates `traceparent` and creates send/receive spans.

## Tests

```java
@SpringBootTest
@Testcontainers
class ChargeListenerIT {
  @Container @ServiceConnection
  static RabbitMQContainer rabbit = new RabbitMQContainer("rabbitmq:4.3-management");  // org.testcontainers.rabbitmq

  @Autowired RabbitTemplate template;
  @Autowired JdbcClient jdbc;

  @Test
  void duplicateDeliveryChargesOnce() {
    var msg = MessageBuilder.withBody(json).setMessageId("m-1").setContentType("application/json").build();
    template.send("orders.events", "order.created.v1", msg);
    template.send("orders.events", "order.created.v1", msg);
    await().atMost(Duration.ofSeconds(10)).untilAsserted(() ->
        assertThat(jdbc.sql("select count(*) from charge").query(Long.class).single()).isEqualTo(1));
  }
}
```

Assert DLQ contents with `template.receive("billing.orders.charge.dlq", 5000)` and its `x-death` header. More on Boot test setup: `springboot-tdd`.
