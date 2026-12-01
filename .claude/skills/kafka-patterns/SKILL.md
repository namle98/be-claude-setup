---
name: kafka-patterns
description: Apache Kafka patterns for backend services on NestJS (Node), Spring Boot 4 (Spring for Apache Kafka 4.x) and Go — topic/partition/key design, event envelopes, durable producers, transactional outbox vs Kafka transactions, idempotent consumers and commits, rebalances and the KIP-848 group protocol, retries/DLT and poison pills, schema evolution, observability, and Testcontainers tests. Use when producing or consuming Kafka messages, designing topics or event contracts, adding retries/DLQ, implementing an outbox, evolving a schema, or testing Kafka code.
metadata:
  origin: in-house; verified against Kafka 4.4, Spring for Apache Kafka 4.2, @confluentinc/kafka-javascript 1.11, franz-go 1.22 docs/source (Dec 2026)
---

# Kafka Patterns

Per-stack code: [references/spring-kafka.md](references/spring-kafka.md), [references/node.md](references/node.md), [references/go.md](references/go.md).

**Client choice (new code):**
- Node/NestJS: `@confluentinc/kafka-javascript` (librdkafka, KafkaJS-compatible promise API). **Not** `kafkajs`: its last release is 2.2.4 (Feb 2023). Nest's built-in `Transport.KAFKA` is built on `kafkajs`, so use a plain provider instead.
- Spring Boot 4: `spring-boot-starter-kafka` (Spring for Apache Kafka 4.x, kafka-clients 4.x).
- Go: `github.com/twmb/franz-go` (pure Go, the default). Use `confluent-kafka-go` (cgo/librdkafka) only if you need librdkafka parity, and accept that it needs cgo.
- Brokers: Kafka 4.x runs on KRaft only, because ZooKeeper was removed in 4.0. Do not write ZooKeeper config or `--zookeeper` CLI flags.

## 1. When Kafka (vs RabbitMQ / Redis)

- **Kafka** fits durable, replayable event streams: many independent consumer groups, ordering per key, retention measured in days, and CDC or analytics fan-out.
- **RabbitMQ** fits task/work queues, per-message routing, priorities, per-message TTL or delay, and request/reply. See `rabbitmq-patterns`.
- **Redis** (Streams or pub/sub) fits lightweight, low-latency, short-lived signals where losing a message or having a small backlog is acceptable. See `redis-core`.
- Choose Kafka when consumers need to **re-read history** or when **several teams** consume the same facts. Don't choose it for a single job queue.
- For service boundaries and saga or choreography design, see `microservices-architect`.

## 2. Topic & partition design

- **Naming:** `<domain>.<entity>.<event>.v1`, for example `billing.invoice.issued.v1`. Use lowercase and dots. The version suffix changes only on a breaking contract change: you create a new topic and run both topics in parallel during migration.
  - Exception: if you choose one topic per entity so that all of an aggregate's events stay ordered, name it `<domain>.<entity>.v1` and put the event name in `type`.
- **Key = aggregate id** (`invoiceId`, `orderId`). Kafka orders records **only within a partition**, and the same key always goes to the same partition. There is no ordering across keys or partitions, so never rely on it.
- **Partitioner mismatch:** the Java client hashes keys with murmur2. Default librdkafka hashes with CRC32 (`consistent_random`), so the same key can land on a different partition. `@confluentinc/kafka-javascript` in KafkaJS mode defaults to `murmur2_random`, which matches Java. franz-go's default also hashes keys like Java. With `confluent-kafka-go`, set `partitioner=murmur2_random` before mixing producers on one keyed topic.
- **Partition count** is the cap on consumer parallelism (at most one active consumer per partition in a group).
  - Size it as at least `max(T/p, T/c)`, where T is the target throughput, p is the measured throughput of one partition from one producer, and c is the measured throughput of one consumer on one partition.
  - Add headroom for growth and key skew. Typical starting points are 6–12 for normal services and 24–48 for hot streams.
- **Don't change the partition count casually.** Adding partitions remaps keys (`hash % n`) and breaks per-key ordering for in-flight keys. You can never reduce the count. Over-provision up front. If you must change it, create a new topic and migrate.
- **Replication:** `replication.factor=3`, `min.insync.replicas=2`, `unclean.leader.election.enable=false`. Create topics as code (Terraform, a `NewTopic` bean, or a migration script). Turn broker auto-create off in prod.
- **Retention & compaction:**
  - Event streams: `cleanup.policy=delete` with retention sized to your longest replay or recovery window (often 7–30 days).
  - "Latest state per key" topics (snapshots, reference data): `cleanup.policy=compact`. Delete a key with a tombstone (null value).
- **Retry/DLT topics:** `<topic>-retry` (or `-retry-<delay>`) and `<topic>-dlt`. These match the Spring defaults, so use the same names in every stack.
  - A DLT has ≥ the source topic's partition count (Spring's recoverer publishes to the same partition by default).
  - DLT retention is longer than the source's, so there is time to investigate.

## 3. Event envelope

Every event carries the same envelope. Put it in the value (body) and mirror the routing fields in headers:

```json
{
  "eventId": "01JF3Z7Q9W8K2N5V6X4T1R0M3B",
  "type": "billing.invoice.issued",
  "version": 1,
  "occurredAt": "2026-12-01T09:30:00.123Z",
  "aggregateId": "inv_8f2c",
  "producer": "billing-service",
  "payload": { "invoiceId": "inv_8f2c", "customerId": "cus_19", "totalMinor": 129900, "currency": "EUR" }
}
```

Headers: `traceparent` (W3C, usually set by tracing instrumentation), `event-type`, `event-version`, and `content-type`.

- `eventId` is a UUIDv7/ULID that consumers use for dedup. `occurredAt` is UTC ISO-8601 for the business time. Money goes in minor units with a currency.
- **Don't put PII in the payload unless a consumer needs it.** Kafka retention and replays copy it everywhere, and you can't delete it per user from a `delete` topic. Prefer ids plus a lookup, or encrypt the field.
- **Don't couple the payload to DB tables.** Publish a deliberate, documented contract (a domain event), not a row dump. CDC row events stay internal unless you transform them with an outbox.
- Make events *facts in the past tense* (`issued`, `cancelled`), not commands. Include enough state that most consumers don't need to call back.

## 4. Producer

- `acks=all` and `enable.idempotence=true`.
  - Java (kafka-clients 3.0+) and franz-go default to both.
  - **librdkafka-based clients (including `@confluentinc/kafka-javascript`) default idempotence to `false`.** Set it explicitly (`idempotent: true` in the `kafkaJS` block).
  - Idempotence removes duplicates caused by producer retries within a session. It does not deduplicate across app restarts or business retries.
- Leave `retries` at its default (effectively infinite) and bound delivery with `delivery.timeout.ms` (default 120 s), set to how long the event stays meaningful.
  - With idempotence on, `max.in.flight.requests.per.connection` ≤ 5 keeps ordering.
- Throughput: `linger.ms` 5–20, `compression.type=zstd` or `lz4`, `batch.size` 64–256 KB. Defaults differ: Java `linger.ms` is 5 from Kafka 4.0, librdkafka's is 5, and franz-go's is 10 ms. Benchmark before tuning further.
- **Handle send errors.** Await the result or its callback. On failure, log it, emit a metric, and either fail the request or leave the event in the outbox for retry. Never fire-and-forget.
- **Reuse one producer per process** (it is thread-safe/async-safe), then flush and close it on shutdown. Never create a producer per request.
- **A send acknowledgement means the broker stored the record, not that anyone processed it.** Don't mark business state "done" downstream on the strength of a send ack.

## 5. Transactional outbox vs Kafka transactions — no dual writes

**Dual write is a bug.** `db.save(); producer.send()` loses events when the process crashes between the two calls. Reversing the order publishes events for rolled-back data.

| Need | Use |
|---|---|
| DB state change + event must both happen or neither (the normal service case) | **Transactional outbox** |
| Consume → process → produce, with Kafka as both input and output and no external DB side effect | **Kafka transactions** (exactly-once read-process-write; consumers use `isolation.level=read_committed`) |

**Outbox:**
1. In the same DB transaction as the business write, insert a row into `outbox(id, aggregatetype, aggregateid, type, payload, headers, created_at)`.
2. A relay publishes the rows. Choose one relay:
   - **Polling relay:** `SELECT … FOR UPDATE SKIP LOCKED LIMIT n`, ordered by id. Send, await the acks, then mark rows sent or delete them. It is simple and fine at moderate volume, but expect duplicates on relay crash, so consumers must be idempotent.
   - **Debezium CDC:** the Postgres/MySQL connector with the Outbox Event Router SMT (`io.debezium.transforms.outbox.EventRouter`). It tails the WAL/binlog, needs no polling, and has lower latency. By default it routes to `outbox.event.<aggregatetype>`, so set `route.topic.replacement` to fit the naming in section 2. Use the `aggregateid` column as the record key.
3. Clean up the outbox table (delete sent rows, or partition the table by day). Write the table's migration with `database-migrations`.

Kafka transactions **do not** cover your DB, and they don't make an HTTP call or a DB write exactly-once.

## 6. Consumer

- **One consumer group per logical subscriber** (`<service>.<purpose>`, e.g. `notification-service.invoice-emails`). Every group gets every record. Within a group each partition has one owner.
- **Commit after processing, never before.** Disable timer-based auto-commit of unprocessed offsets.
  - Spring commits after the listener returns (ack mode `BATCH` by default).
  - The JS client stores an offset only after `eachMessage` resolves.
  - franz-go: `DisableAutoCommit` + `CommitRecords`.
- **The result is at-least-once, so every handler MUST be idempotent:**
  - **Processed-ids table:** `processed_event(consumer_group, event_id, processed_at)` with a `PRIMARY KEY (consumer_group, event_id)`. Insert into it **in the same DB transaction** as the side effect, and treat a unique violation as "already done, skip".
  - **Natural idempotency:** an upsert keyed by aggregate id plus a version/`occurredAt` guard (`UPDATE … WHERE version < :v`), or a state-machine transition that ignores repeats.
  - External calls (payments, email): pass `eventId` as the provider's idempotency key.
- **Poll loop & `max.poll.interval.ms`** (default 300 s): if one batch takes longer than this, the member is evicted even though its heartbeats are fine. Keep each batch bounded: `max.poll.records` (default 500), franz-go `PollRecords(ctx, n)`, or the JS client's `js.consumer.max.batch.size`. Keep handlers short, and don't make long blocking calls without timeouts.
  - Heartbeat/session timeouts detect a *dead* consumer. `max.poll.interval.ms` detects a *slow* one. Raising the session timeout doesn't fix slow processing.
- **Rebalances & graceful shutdown:** on SIGTERM, stop polling, finish the in-flight record or batch, commit, then close or leave the group. Every stack's reference shows this. Commit processed offsets in the "partitions revoked" callback, and never commit offsets for partitions you no longer own.
- **Static membership** (`group.instance.id` = a stable pod name, e.g. a StatefulSet ordinal) avoids a reassignment on rolling restarts. If the member stays away longer than the session timeout, it still triggers a rebalance.
- **KIP-848 (`group.protocol=consumer`)** has been GA since Kafka 4.0 but is opt-in until the planned 5.0 default. The broker computes assignments incrementally, so there are no stop-the-world rebalances.
  - Enable it on clients: Java `group.protocol=consumer`, JS `'group.protocol': 'consumer'`, franz-go `kgo.ServerSideBalancer()` (franz-go recommends brokers on 4.3+).
  - With it, the client settings `session.timeout.ms`, `heartbeat.interval.ms` and `partition.assignment.strategy` are **rejected or ignored**. Configure the broker's `group.consumer.session.timeout.ms` instead, and use `group.remote.assignor` (`uniform` or `range`).
  - Migrate online with a rolling restart, but only if the classic group uses a built-in assignor.
- **Concurrency vs ordering:** run as many consumers as there are partitions, but no more, because extra ones sit idle.
  - Inside one consumer, process records of the **same partition (or key) sequentially**. Parallelize across partitions: Spring `concurrency`, JS `partitionsConsumedConcurrently`, or a goroutine per partition in franz-go.
  - Parallelizing by key within a partition needs a keyed executor and careful offset tracking. Avoid it unless you've measured a need.
- `auto.offset.reset`: `earliest` for new groups that need history, `latest` only for ephemeral or "now onward" consumers. Decide deliberately.

## 7. Errors, retries, DLT

- **Classify each error.**
  - **Transient:** timeout, 5xx, lock or deadlock, broker unavailable. Retry these.
  - **Permanent:** validation error, unknown `type`/`version`, 4xx, null where a value is required. Send these straight to the DLT, with no retries.
- **Retries are bounded, with exponential backoff and jitter.** Use 2–3 short in-memory retries (blocking the partition for seconds at most), then hand off.
  - **Non-blocking retry topics** (`<topic>-retry-<delay>`) keep the main partition moving. You lose strict per-key ordering for the retried record. If ordering matters, use blocking retries and accept the stall.
- **DLT record:** keep the original key, value and headers byte-for-byte, and add:
  - `dlt-original-topic`, `-partition`, `-offset`, `-timestamp`
  - `dlt-exception-class`, `dlt-exception-message`, and `dlt-consumer-group`
  - Spring's `DeadLetterPublishingRecoverer` adds the `kafka_dlt-*` equivalents automatically. Copy the same fields in Node and Go.
- **Poison pills** are records that can't be deserialized. Catch the error *at deserialization* and route the raw bytes to the DLT:
  - Spring: `ErrorHandlingDeserializer`.
  - JS: a parse error in a try/catch inside the handler.
  - Go: decode in the handler.
  - An uncaught deserialization error otherwise re-delivers the record forever and blocks the partition.
- **Alert** on DLT arrival rate above 0. A DLT nobody watches is data loss with extra steps.
- **Replay procedure:**
  1. Fix the cause and deploy.
  2. Inspect the DLT (`kafka-console-consumer --property print.headers=true`).
  3. Republish the selected records to the original topic, via a small replay tool or a `@DltHandler`-driven job, with the same key, preserving `eventId`. Idempotency makes this safe.
  4. Record what you replayed.
  - Never reset the offsets of a shared group on the main topic to "replay" just one consumer. Use a dedicated group or `kafka-consumer-groups --reset-offsets --to-datetime … --group <that-group>` with the group stopped.

## 8. Schemas & evolution

- **Format:**
  - Avro or Protobuf with a Schema Registry (Confluent SR, Apicurio) suits multi-team or long-retention topics.
  - JSON Schema works when consumers are JS-heavy.
  - **JSON with an explicit `version` in the envelope is acceptable for a small team** that owns both producer and consumers. Add contract tests and a schema file in the repo.
- **Compatibility mode:** `BACKWARD` (the registry default) means new readers can read old data, so deploy consumers first. Use `FULL` or `BACKWARD_TRANSITIVE` for topics replayed from the beginning or with long retention.
- **Safe changes:** add an optional field or a field with a default, or remove a field that has a default.
- **Breaking changes:** rename, type change, newly required field, or changed meaning. These need a new `version`, and often a new `.v2` topic plus dual-publish during migration.
- **In prod: `auto.register.schemas=false`** (and `use.latest.version=true` if needed). CI registers the schemas and runs the compatibility check, so producers can't push an incompatible schema at runtime.
- Consumers **ignore unknown fields** and **reject unknown major versions** to the DLT (a permanent error).

## 9. Observability

- **Consumer lag per group and partition** is the main SLO signal. Alert on lag growth or time-lag, not on an absolute number.
  - Sources: Kafka Exporter or Burrow, client metrics (`records-lag-max`), and franz-go `kprom`.
- **Error rate** by type (transient, permanent) and handler. **Retry count.** **DLT publish count**, which should alert above 0. **Rebalance count/duration.** Processing latency p95/p99, measured as `now - occurredAt` and as handler time.
- **Producer:** send error rate, `record-error-rate`, and request latency. Watch `buffer-available-bytes` / blocked sends.
- **Tracing:** propagate W3C `traceparent` in record headers. Start the consumer span as a *child* (or link) of the producer span.
  - Spring: `spring.kafka.template.observation-enabled=true` and `spring.kafka.listener.observation-enabled=true`.
  - franz-go: `plugin/kotel`.
  - Node: inject and extract with the OpenTelemetry propagation API.
- Log `topic`, `partition`, `offset`, `key`, `eventId` and `traceId` on every handler error. Never log full payloads that contain PII.

## 10. Testing

- **Integration tests use a real broker in Testcontainers, not mocks.**
  - Spring: `org.testcontainers.kafka.KafkaContainer` with `@ServiceConnection`. See `springboot-tdd`.
  - Node: `@testcontainers/kafka`. See `nestjs-testing`.
  - Go: `testcontainers-go/modules/kafka`. See `golang-testing`.
  - Use an image whose Kafka is ≥ 4.0 so KIP-848 is available.
- **Required cases:**
  1. Happy path: produce, then assert the side effect, waiting with a poll/await helper rather than `sleep`.
  2. **Idempotency: deliver the same event twice** (same `eventId`) and assert a single side effect.
  3. A poison pill (invalid bytes) lands in the DLT with the original-topic/offset headers, and the next good record is still processed.
  4. A transient failure is retried and then succeeds.
  5. The outbox row is published after commit, and *not* after rollback.
- Use a unique topic and group per test (a random suffix) to avoid cross-test bleed. Create topics explicitly with the admin client.
- Put the handler logic behind a plain function or service and unit-test it without Kafka. Containers are for the wiring.

## 11. Checklist

**MUST**
- Key every record by aggregate id. Name topics `<domain>.<entity>.<event>.vN`. Create topics as code with RF=3 and `min.insync.replicas=2`.
- Producers: `acks=all` and idempotence on (set it explicitly on librdkafka/JS clients). Await or handle every send result. Use one long-lived producer and flush on shutdown.
- Use an outbox (polling or Debezium) for any DB change plus event.
- Make every consumer idempotent (processed-ids with a unique constraint, or natural idempotency). Commit offsets only after processing.
- Bound retries with backoff. Send permanent errors and deserialization failures straight to the DLT with origin headers. Alert on the DLT.
- Shut down gracefully: stop polling, finish in-flight work, commit, close. Keep each poll batch well within `max.poll.interval.ms`.
- Propagate `traceparent`. Monitor consumer lag, error rate and DLT count.
- Version event contracts. Keep `auto.register.schemas=false` in prod, with compatibility checked in CI.
- Test with Testcontainers, including a duplicate-delivery test and a poison-pill test.

**MUST NOT**
- Use `kafkajs` or Nest's `Transport.KAFKA` in new code, or ZooKeeper settings with Kafka 4.x.
- Dual-write (DB, then `send`) or treat a send ack as "processed".
- Commit before processing, enable auto-commit with async fire-and-forget handlers, or swallow errors so that offsets advance on failure.
- Retry forever in place (that blocks the partition), or retry permanent errors.
- Change the partition count of a keyed topic in place, or depend on cross-partition ordering.
- Put unnecessary PII in events, or publish raw DB rows as public contracts.
- Make breaking schema changes on an existing topic/version.
- Set `session.timeout.ms`, `heartbeat.interval.ms` or `partition.assignment.strategy` on clients using `group.protocol=consumer`.

---
Portions adapted from confluentinc/agent-skills (Apache-2.0).
