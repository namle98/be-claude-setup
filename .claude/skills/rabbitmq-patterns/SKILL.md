---
name: rabbitmq-patterns
description: RabbitMQ 4.x messaging patterns for NestJS, Spring Boot (Spring AMQP) and Go (amqp091-go) - topology and naming, quorum vs classic vs stream queues, publisher confirms and returns, manual ack and prefetch, retries with wait queues or quorum delayed retry, dead-letter queues and safe replay, connection/channel lifecycle, observability, and Testcontainers tests. Use when publishing or consuming RabbitMQ messages, designing exchanges/queues/bindings, tuning ack or prefetch, adding retries or a DLQ, building background jobs on RabbitMQ, or testing RabbitMQ code.
compatibility: RabbitMQ 4.0+ (notes for 4.3 and 4.4 features), NestJS 12 with @nestjs/microservices, Spring Boot 4 with Spring AMQP 4.x, Go 1.25+ with github.com/rabbitmq/amqp091-go.
---

# RabbitMQ patterns

Client code lives in `references/`: [spring-amqp.md](references/spring-amqp.md), [node.md](references/node.md) (NestJS + amqplib), [go.md](references/go.md). Read the one for your stack after this file.

Broker features moved a lot in 4.x. Check the server version (`rabbitmq-diagnostics server_version`, or the management UI) before using anything marked 4.3+ or 4.4+.

## 1. When RabbitMQ (and when not)

- **RabbitMQ**: work queues and background jobs, commands to one service, per-message routing (topic/headers), per-message ack/retry/DLQ, request-reply. Messages are deleted once acked.
- **Kafka** (see `kafka-patterns`): a durable event log many teams replay, high-throughput streams, long retention, ordering per partition at scale.
- **Redis**: caches, rate limits, ephemeral pub/sub. Not a durable job queue for work you cannot lose.
- **RabbitMQ streams**: replay or large fan-out while staying on RabbitMQ (section 3).
- Cross-service design (sagas, choreography vs orchestration): `microservices-architect`.

## 2. Topology

| Exchange | Routes by | Use for |
|---|---|---|
| `direct` | exact routing key | commands / jobs to one queue (`billing.invoice.generate`) |
| `topic` | key pattern, `*` = one word, `#` = zero or more | domain events many services pick from (`order.*.v1`) |
| `fanout` | ignores key, copies to every bound queue | broadcast (cache invalidation, config reload) |
| `headers` | header match (`x-match: all/any`) | routing on several attributes; rare, prefer topic |

Default exchange `""` routes by queue name. Use it for retry/DLQ plumbing, not for domain events.

**Naming** (lower-case, dot-separated):

| Thing | Pattern | Example |
|---|---|---|
| Exchange | `<domain>.<purpose>` | `orders.events`, `orders.commands` |
| Queue | `<service>.<domain>.<action>` | `billing.orders.charge`, `shipping.orders.reserve-stock` |
| Routing key | `<entity>.<event>.v<N>` | `order.created.v1`, `order.cancelled.v1` |
| DLQ / wait queues | `<queue>.dlq`, `<queue>.retry.<delay>` | `billing.orders.charge.dlq`, `billing.orders.charge.retry.30s` |

Rules:
- **Declare topology at startup or in infra-as-code** (definitions file, Terraform `rabbitmq` provider, `rabbitmqadmin`), never inside a request or handler. Declaration is idempotent only when arguments match: a different `x-queue-type` or DLX on redeclare fails with `PRECONDITION_FAILED` (406) and closes the channel.
- Prefer **policies** for tunables you may change later (`delivery-limit`, `dead-letter-exchange`, `message-ttl`, `max-length`, `delayed-retry-*`): queue arguments cannot be changed without deleting the queue.
- The **producer owns the exchange; the consumer owns its queue and bindings.** Producers never declare consumer queues.
- **One queue per workload**: a queue per (consuming service, kind of work). Never two different handlers on one queue; never one queue shared by two services.
- Version the payload in the routing key or `type` property; add a new version alongside the old one and migrate consumers.

## 3. Queue types

- **Quorum queue (default for anything durable)**: replicated (Raft), always durable, poison-message protection via `delivery-limit`. Declare with `x-queue-type: quorum`. Not supported: exclusive, non-durable, global QoS. Run a 3- or 5-node cluster.
- **Classic queue**: only for transient or exclusive things (reply queues, per-instance notification queues). Not replicated. 4.0 removed classic queue mirroring (the `ha-*` policy keys) and CQ v1 storage. 4.3 disables transient non-exclusive queues and global QoS by default: declare classic queues as exclusive or durable.
- **Stream** (`x-queue-type: stream`): append-only log, non-destructive reads, replay with the `x-stream-offset` consumer argument (`first`, `last`, `next`, offset, timestamp), retention with `x-max-age` / `x-max-length-bytes`. Consuming over AMQP 0.9.1 needs a prefetch and manual ack. Use for replay and large fan-out. No DLX, no per-message ack semantics for retries.
- Metadata store: Khepri is the default from 4.2 and the only store from 4.3 (Mnesia removed). Nothing changes in app code; plugins that depended on Mnesia (e.g. the old delayed-message exchange) are gone.
- **Durable queue is not persistent message.** A durable queue survives a restart; a message survives only if it was published with `deliveryMode: 2` (persistent) to a durable queue. Quorum queues store everything on disk, but set persistent anyway: the message may also land in a classic queue.

## 4. Publishing

- **Publisher confirms on every producer channel** (`confirm.select`). A confirm means: for a quorum queue, a majority of replicas have it; for a durable classic queue, it is on disk. Without confirms, "publish returned" means nothing.
- Treat a nack, a timeout or a channel close before the confirm as **failure**: retry the publish. That can duplicate messages, so consumers must be idempotent.
- **`mandatory: true`** for messages that must reach a queue. An unroutable message is otherwise confirmed (ack) and dropped. With mandatory, the broker sends `basic.return` **before** the ack: correlate the return to the publish and fail it.
- **Envelope** (AMQP properties, not inside the body):

| Property | Value |
|---|---|
| `messageId` | UUID (v7 sorts by time), stable across republishes: the dedupe key |
| `type` | `order.created.v1` |
| `timestamp` | publish time (seconds since epoch in AMQP 0.9.1) |
| `correlationId` | the business flow / request id |
| `contentType` | `application/json` |
| `deliveryMode` | `2` (persistent) |
| `headers.traceparent` | W3C trace context (section 8) |

- **Outbox for DB + publish.** Never "commit the DB, then publish" or "publish, then commit": a crash between the two loses or invents an event. Write the event to an `outbox` table in the same transaction as the state change; a relay publishes with confirms and marks rows sent after the ack (at-least-once). Outbox schema and migrations: `database-migrations`.
- Keep payloads small (well under 1 MB); put large blobs in object storage and send a reference.

## 5. Consuming

- **Manual ack after processing.** Ack only after the side effects committed. Auto-ack (`noAck`) loses the message if the process dies mid-handler.
- **Prefetch (per-consumer QoS)**: bounds unacked messages per consumer. Start at `prefetch ≈ concurrency × 2` for slow handlers (DB/HTTP calls, 1 to 20), 100 to 300 for fast handlers. Never unlimited (0): the first consumer takes the whole backlog.
- **Failure handling**:
  - Permanent error (validation, unknown type, business rule): `reject`/`nack` with `requeue=false`, the queue's DLX sends it to the DLQ.
  - Transient error (timeout, 503, deadlock): retry with delay (section 6), never immediate requeue in a loop.
- **No infinite requeue loops.** Immediate requeue redelivers in milliseconds and burns CPU. In 4.3+ `basic.nack(requeue=true)` does **not** count toward the quorum `delivery-limit`; `basic.reject(requeue=true)` and a dropped connection do. A handler that nack-requeues on every failure loops forever.
- **Idempotent handlers.** Delivery is at-least-once (redelivery after a crash, republish after a lost confirm). Insert `messageId` into a `processed_messages(consumer, message_id)` table with a unique constraint, in the same transaction as the side effect; a unique violation means "already done", so ack. Or make the write itself idempotent (upsert, natural key).
- **Ordering**: a queue is FIFO, but with several consumers, prefetch > 1, or any requeue/retry, processing order is not delivery order. When order matters per key: `x-single-active-consumer: true` (one active consumer, others on standby) plus prefetch 1, or partition by key into several queues, or make handlers commutative (version checks). Retries still reorder: send failed ordered messages to a DLQ and stop, rather than skipping ahead.
- **Consumer timeout**: an unacked delivery older than `consumer_timeout` is returned to the queue and the consumer is cancelled (or its channel closed). Jobs longer than that: raise it per queue with the `consumer-timeout` policy key, or split the job. The docs disagree on the default (consumers guide: 30 min; 4.3 quorum guide: disabled), so check `rabbitmq.conf`.
- **Graceful shutdown** (SIGTERM): 1) cancel the consumer (`basic.cancel`), no new deliveries; 2) let in-flight handlers finish and ack, with a deadline; 3) close the channel (unacked messages are requeued); 4) close the connection. Make the orchestrator grace period (Kubernetes `terminationGracePeriodSeconds`) longer than the drain deadline.

## 6. Retry and DLQ

Every work queue gets a DLQ (`<queue>.dlq`, quorum), wired with `dead-letter-exchange: ""` (default exchange) + `dead-letter-routing-key: <queue>.dlq`, so each queue's dead letters land in its own DLQ whatever their original routing key. A message dead-lettered to a missing queue is dropped silently: declare the DLQ before consuming.

**Option A: quorum queue delayed retry (RabbitMQ 4.3+, simplest).** Policy on the work queue:

```
rabbitmqctl set_policy --apply-to quorum_queues billing-orders-charge '^billing\.orders\.charge$' \
  '{"dead-letter-exchange":"","dead-letter-routing-key":"billing.orders.charge.dlq",
    "delivery-limit":5,"delayed-retry-type":"failed",
    "delayed-retry-min":1000,"delayed-retry-max":60000}'
```

Consumer: transient error → `reject(requeue=true)` (counted; held for `min(min × delivery-count, max)`, linear backoff); permanent error → `reject(requeue=false)`. After `delivery-limit` failed deliveries the broker dead-letters with reason `delivery_limit`. Keep `delivery-limit` set; never `-1`.

**Option B: TTL wait queues (portable, exponential tiers).** Per work queue, one wait queue per tier:

```
billing.orders.charge.retry.5s   x-queue-type=quorum, x-message-ttl=5000,
billing.orders.charge.retry.30s    x-dead-letter-exchange="" ,
billing.orders.charge.retry.5m     x-dead-letter-routing-key=billing.orders.charge
```

On transient error the consumer reads its attempt counter (`x-retry-count` header it owns), republishes a copy to `""` with routing key `<queue>.retry.<tier>` and the counter + 1, waits for the **confirm**, then **acks** the original. After the last tier it `reject(requeue=false)`s → DLQ. Use one TTL per queue (per-queue TTL), not per-message TTL: per-message expiry only happens at the queue head, so a long TTL blocks shorter ones behind it. For the wait queues set the policy `dead-letter-strategy: at-least-once` with `overflow: reject-publish`, or a broker failover can drop messages in transit back to the work queue.

**Delayed delivery**: the `rabbitmq-delayed-message-exchange` plugin is archived and unmaintained (not replicated, Mnesia-based). Don't adopt it. RabbitMQ 4.4 quorum queues support native delayed messages via `x-opt-delivery-time` (absolute epoch ms); Spring AMQP 4.2 exposes `MessageProperties.setDeliveryTime(Instant)`.

**Counting attempts**:
- `x-delivery-count` (quorum): failed deliveries so far; absent on the first delivery.
- `x-death` (array, one entry per `{queue, reason}`): `count`, `reason` (`rejected`, `expired`, `maxlen`, `delivery_limit`), `queue`, `exchange`, `routing-keys`, `time`. `x-first-death-queue`/`-reason`/`-exchange` never change. Read these on DLQ messages to see why they died.
- Option B republishes, so its own header is the reliable counter.

**DLQ operations**:
- Alert when DLQ depth > 0 for a critical flow (section 8). The DLQ is a to-do list, not an archive; set `x-max-length` or a `message-ttl` only if losing old dead letters is acceptable.
- Triage first: group by `x-first-death-reason` and error header, fix the cause (deploy, data fix).
- Replay **selectively**: a dynamic shovel or the management UI "Move messages" (`rabbitmq_shovel_management`) from `<queue>.dlq` to the work queue, or an internal tool that filters by `type`/error and republishes with confirms. Replay a small batch, watch, then the rest.
- **Never auto-replay a whole DLQ on a timer**: poison messages loop forever and replay can reorder or duplicate side effects. Handlers must be idempotent before any replay.

## 7. Connections and channels

- **One long-lived connection per process per role**: one for publishing, one for consuming. Resource alarms block publishing connections, so a shared connection would also stall consumers that could drain the queues.
- **Channels**: one per consumer / thread / goroutine. Channels are not safe for concurrent publishing in most clients. Publisher channels can be pooled (Spring `CachingConnectionFactory` does).
- **Never open a connection per message or per request**: TCP + TLS + AMQP handshakes cost far more than the publish, and connection churn hurts the broker.
- **Automatic recovery** (Spring: built in; amqplib 2.x: opt-in `recovery` with a `setup` function; amqp-connection-manager; amqp091-go: experimental `Config.Recovery` since v1.13) reconnects and redeclares topology and consumers. Its limits: channels close on failure, so unacked deliveries are redelivered (idempotency) and **unconfirmed publishes are lost unless you republish them**; delivery tags from the old channel are invalid (ack fails).
- **Heartbeats**: the server suggests 60 s; 5 to 20 s detects dead TCP faster (Linux default detection ~11 min). Below 5 s causes false positives.
- **Blocked connections**: on a memory or disk alarm the broker sends `connection.blocked` and stops reading from publishing connections. Subscribe to blocked/unblocked events, log and expose them as a metric, and make publishes time out instead of hanging forever.
- Multiple broker nodes: give clients every node address (or a load balancer) so recovery can reach a surviving node.

## 8. Observability

Enable `rabbitmq_prometheus`. Per-queue metrics come from `/metrics/per-object` or `/metrics/detailed?family=queue_coarse_metrics&family=queue_consumer_count` (names below are the `rabbitmq_detailed_` ones).

| Signal | Metric | Alert when |
|---|---|---|
| Backlog | `rabbitmq_detailed_queue_messages_ready` | growing for N minutes, or over an SLO-derived size |
| In flight | `rabbitmq_detailed_queue_messages_unacked` | at prefetch × consumers for long (stuck handlers) |
| Consumers | `rabbitmq_detailed_queue_consumers` | 0 on a work queue |
| Redeliveries | `rabbitmq_detailed_queue_messages_redelivered_total` | rate rising (crash loops, timeouts) |
| DLQ depth | `messages_ready` of `*.dlq` | > 0 on critical flows |
| Alarms | memory / disk free vs limit metrics | close to the limit |

App side: publish latency and confirm failures, handler duration and outcome (ack / retry / dead-letter), returned messages, blocked time.

**Tracing**: put W3C `traceparent` (and `tracestate`) into message headers when publishing, extract it in the consumer and start a consumer span linked to it. Spring does this with Micrometer Observation (`observation-enabled`); Node and Go propagate manually with OpenTelemetry propagators (see references). Log `messageId`, `correlationId` and `type` on every handler log line.

## 9. Testing

- Integration tests against a real broker with Testcontainers, image `rabbitmq:4-management` (pin a minor, e.g. `rabbitmq:4.3-management`, to match production). Never mock the broker for retry/DLQ logic.
  - Spring: `org.testcontainers.rabbitmq.RabbitMQContainer` + `@ServiceConnection` (`springboot-tdd`).
  - NestJS: `@testcontainers/rabbitmq` `RabbitMQContainer(...).start()` then `getAmqpUrl()` (`nestjs-testing`).
  - Go: `testcontainers-go/modules/rabbitmq` `rabbitmq.Run(ctx, img)` then `AmqpURL(ctx)` (`golang-testing`).
- Use the same topology declaration code as production in tests.
- Test cases worth having:
  - Happy path: publish → handler side effect → message acked (queue empty, unacked 0).
  - **Redelivery / idempotency**: deliver the same `messageId` twice (or kill the consumer before ack) → side effect happens once.
  - Permanent failure → message in DLQ with the expected `x-death` reason.
  - Transient failure → retried N times, then succeeds or lands in the DLQ.
  - Unroutable publish with `mandatory` → publisher reports failure.
  - Graceful shutdown with a message in flight → finished and acked, not lost.
- Poll for outcomes with a deadline (Awaitility / `vi.waitFor` / `require.Eventually`), never fixed sleeps.

## 10. Checklist

**MUST**
- Quorum queues for durable work; DLX + `<queue>.dlq` on every work queue; `delivery-limit` set.
- Publisher confirms + `mandatory` + persistent delivery mode on every important publish; failed or unconfirmed publish = error.
- Outbox when a DB change and a publish must both happen.
- `messageId`, `type`, `timestamp`, `correlationId`, `traceparent` on every message.
- Manual ack after the side effect commits; bounded prefetch.
- Idempotent handlers (unique constraint on `messageId` or idempotent writes).
- Delayed retries (quorum delayed retry or TTL wait queues), bounded attempts, then DLQ.
- Topology declared at startup / IaC, same code in tests; tunables via policies.
- Long-lived connections (separate publish and consume), channel per consumer/thread, heartbeats, blocked-connection handling.
- Graceful shutdown: cancel, drain, close channel, close connection.
- Alerts on backlog, zero consumers, redelivery rate, DLQ depth.

**MUST NOT**
- Use classic mirrored queues / `ha-mode` policies (removed in 4.0) or transient non-exclusive queues.
- Auto-ack (`noAck: true`) for work you cannot lose.
- `nack`/`reject` with `requeue=true` as the retry mechanism without a counted limit and a delay.
- Set `delivery-limit` to `-1`.
- Open a connection or channel per message.
- Declare or delete topology inside handlers or request paths.
- Share one queue between different services or different handlers.
- Auto-replay an entire DLQ, or replay before handlers are idempotent.
- Rely on message order with multiple consumers, prefetch > 1, or retries.
- Adopt the archived delayed-message exchange plugin.
