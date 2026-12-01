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
# Messaging (all brokers)

> Broker specifics: `kafka/`, `rabbitmq/` rules; depth: `kafka-patterns`, `rabbitmq-patterns`, `microservices-architect` (sagas, CQRS).

## Delivery semantics
- Assume **at-least-once**: every message can arrive twice, late, or (across partitions/queues) out of order. "Exactly once" end-to-end with external side effects doesn't exist by configuration — don't claim it.
- Every consumer MUST be idempotent: dedupe on `messageId` (processed-messages table with a unique constraint, written in the same DB transaction as the side effect) or make the operation naturally idempotent (upsert by business key, conditional state transition).

## Publishing
- No dual writes: "update DB then publish" can lose the event; "publish then update DB" can emit a lie. Use the **transactional outbox** (insert event row in the same transaction → relay/CDC publishes → mark sent) for events that must not be lost. Publishing after commit without outbox is acceptable only for best-effort notifications.
- Never publish inside a DB transaction and never block a DB transaction on the broker.
- A successful send/confirm means the broker stored it — not that anyone processed it.

## Message contract
- Envelope: `messageId` (UUID), `type`, `version`, `occurredAt` (UTC), `source`, correlation/trace headers (`traceparent`), then `payload`.
- Schemas are explicit and versioned (JSON Schema/Avro/Protobuf or typed DTOs with version). Evolve compatibly: add optional fields; never rename/remove/retype in place — new version/type instead.
- Events describe facts (`OrderPlaced`), are not DB row dumps, and carry no secrets and only necessary PII.

## Consuming
- Consumers are entry points: validate payload → call a service → ack/commit only after the side effect is durable.
- Classify failures: **transient** (timeout, 503, deadlock) → bounded retry with backoff; **permanent** (validation, unknown type, business rule) → no retry, straight to DLQ/parking with the error reason.
- Retries are bounded; poison messages never block a queue/partition forever. DLQ has an owner, an alert, and a documented, deliberate replay procedure.
- Graceful shutdown: stop fetching, finish or release in-flight messages, commit/ack what's done, close.
- Observability: log with messageId + trace id; metrics for processed/failed/retried/DLQ count, processing duration, lag/queue depth.

## Choosing
- Kafka: event streams, multiple independent consumers, replay, ordering per key, high throughput.
- RabbitMQ: task/work queues, routing, per-message ack/retry, RPC-ish async jobs.
- In-process events (Nest EventEmitter, Spring `ApplicationEvent`) don't survive crashes — use them only for best-effort, same-process reactions.
