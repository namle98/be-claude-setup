---
paths:
  - "**/*.ts"
  - "**/*.java"
  - "**/*.kt"
  - "**/*.go"
  - "**/*.js"
---
# RabbitMQ (4.x)

> Extends `messaging/messaging.md`. Depth + per-client code (Spring AMQP, amqplib / Nest, amqp091-go): `rabbitmq-patterns` skill.

## Topology
- Declare exchanges/queues/bindings at startup (idempotent declarations) or via infra definitions — never ad hoc inside business logic per message.
- Naming: exchanges `<domain>.<purpose>` (`orders.events`), queues `<consumer-service>.<domain>.<action>` (`billing.orders.placed`), routing keys `<entity>.<event>` (`order.placed`). One queue per workload/consumer purpose.
- Exchange type by routing need: direct (exact key), topic (patterns), fanout (broadcast); headers rarely.
- **Quorum queues** for durable work (default); classic only for transient/exclusive/auto-delete queues; streams for replay/large fan-out. Classic mirroring (`ha-mode`) no longer exists in 4.x.
- Durable queue ≠ persistent message: publish with `deliveryMode=2`/persistent for messages that must survive restart.
- Bound queues (`x-max-length` / overflow policy) or alert on depth where producers can outpace consumers.

## Publishing
- Publisher confirms enabled; treat publish as successful only after the confirm; `mandatory` + return handling for unroutable messages.
- Message properties: `messageId`, `type`, `timestamp`, `contentType`, `correlationId`, `traceparent` header.
- DB + publish consistency via outbox (see `messaging/`).

## Consuming
- Manual ack **after** successful processing; never auto-ack for work that matters.
- Prefetch (`basic.qos`) set deliberately (e.g. 10–50; 1 for long tasks) — never unlimited.
- Failure: `nack`/`reject` with `requeue=false` → dead-letter exchange. Never `requeue=true` in a loop (hot redelivery storm).
- Retries: DLX + TTL wait queues (tiered backoff), or quorum `delivery-limit` (+ delayed retry on 4.3+); count attempts via `x-death` / `x-delivery-count`; after N → parking/DLQ with error reason. Permanent errors skip retries. The delayed-message plugin is archived — don't add it to new projects. Details: `rabbitmq-patterns`.
- Idempotent handlers (dedupe by `messageId`). Multiple consumers on a queue = no global ordering.
- Graceful shutdown: cancel consumer, finish in-flight, ack, close channel then connection.

## Connections
- One long-lived connection per process (or a few), channels per consumer/thread; never connection-or-channel per message. Heartbeats on; automatic recovery configured, and topology re-declared on recovery.
- Handle `connection.blocked` (resource alarms) — publishers must back off, not crash or buffer unboundedly.

## Ops
- Alert on queue depth, unacked count, consumer count = 0, DLQ depth, redelivery rate.
- DLQ replay is a deliberate operation (shovel/tool), never automatic and never "replay everything" without impact review.
