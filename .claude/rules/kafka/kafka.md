---
paths:
  - "**/*.ts"
  - "**/*.java"
  - "**/*.kt"
  - "**/*.go"
  - "**/*.js"
  - "**/*.avsc"
  - "**/*.proto"
---
# Kafka

> Extends `messaging/messaging.md`. Depth + per-client code (Spring Kafka, `@confluentinc/kafka-javascript`, franz-go): `kafka-patterns` skill.

## Topics & keys
- Topic names: `<domain>.<entity>.<event-or-stream>.v<N>` (or the project's convention); retry/DLT topics derived from it (`…-retry`, `…-dlt`). Topics are created by infra/migrations, not auto-created by producers (`auto.create.topics.enable=false` in prod).
- Key = the entity whose events must stay ordered (orderId, accountId). Ordering exists **only within a partition**; random/null keys lose ordering.
- Partition count from throughput and consumer parallelism; increasing it remaps keys (breaks per-key ordering during transition) — plan it.
- Retention/compaction by purpose: event log (time-based), latest-state (compacted, needs keys and tombstones).

## Producer
- `acks=all`, `enable.idempotence=true` set explicitly (default on in the Java client, **off** in librdkafka-based clients incl. `@confluentinc/kafka-javascript`), bounded `delivery.timeout.ms`; handle async send errors (callback/future/promise) — never fire-and-forget silently.
- One long-lived producer per process; flush/close on shutdown.
- Events that must not be lost go through the outbox (or Debezium CDC). Kafka transactions (EOS) only for consume-transform-produce within Kafka, not for DB + Kafka atomicity.

## Consumer
- Commit offsets **after** processing (manual commit / Spring `AckMode.RECORD|BATCH` after success); never auto-commit with async processing.
- Idempotent processing (duplicate after rebalance/retry is normal). Keep processing per poll below `max.poll.interval.ms`; bound batch size.
- Parallelism ≤ partitions per group; processing in parallel within a partition breaks key ordering — only if ordering doesn't matter or per-key queues are used.
- Errors: non-blocking retry topics with backoff (Spring `@RetryableTopic`/`DefaultErrorHandler` + `DeadLetterPublishingRecoverer`) or the client equivalent; DLT records keep original topic/partition/offset/exception headers. Deserialization failures (poison pills) go to DLT, not infinite redelivery (`ErrorHandlingDeserializer`).
- Graceful shutdown: stop polling, finish in-flight, commit, close (leave the group cleanly). Use the new consumer group protocol (`group.protocol=consumer`, Kafka 4.x) where supported.

## Schemas
- Schema per event type with a compatibility mode (BACKWARD default) when using Schema Registry; `auto.register.schemas=false` in prod (register in CI). Without a registry: versioned JSON contracts + consumer-tolerant parsing (ignore unknown fields).

## Ops
- Monitor consumer lag per group/partition, DLT rate, produce errors. Propagate `traceparent` in headers.
- Kafka is not RPC: no request/response over topics unless the project already has that pattern.
- Node: KafkaJS is unmaintained — new code uses `@confluentinc/kafka-javascript`. Go: franz-go (or confluent-kafka-go if cgo is acceptable).
