---
paths:
  - "**/*.ts"
  - "**/*.js"
  - "**/*.java"
  - "**/*.kt"
  - "**/*.go"
---
# Logging & Observability

## Logging
- Structured JSON logs through the project logger (pino / nestjs-pino, SLF4J+Logback/Log4j2 with JSON encoder, `log/slog` JSON handler). No `console.log`/`System.out`/`fmt.Print` in app code.
- Every log line in a request/message context carries a correlation id (`requestId`/`traceId`) — set by middleware/filter/interceptor (accept inbound `traceparent`/`X-Request-Id`, else generate) and propagated via context (AsyncLocalStorage, MDC, `context.Context`) to logs, outbound calls, and published messages.
- Fields over string interpolation: `logger.info({ orderId, userId }, 'order created')` / `log.info("order created orderId={}", id)` / `slog.Info("order created", "orderId", id)`.
- Levels: `error` = needs attention, someone may be paged (unexpected failure) · `warn` = handled anomaly (retry exhausted, fallback used, rejected input spike) · `info` = business events & lifecycle (started, order placed) · `debug` = diagnostics, off in prod. Expected 4xx client errors are not `error`.
- Error logs include: operation, relevant ids, error code, the exception/stack (server-side only). Log once at the handling boundary.
- MUST NOT log: passwords, tokens, API keys, cookies, `Authorization` headers, full card/ID numbers, secrets, full request/response bodies by default. Configure redaction paths in the logger.
- No logs inside tight loops; sample high-volume debug logs.

## Metrics & tracing
- Use the project's stack (OpenTelemetry preferred; Micrometer for Spring; Prometheus client). Instrument via auto-instrumentation where available rather than hand-rolled timers.
- RED metrics per endpoint/consumer: rate, errors, duration (histogram). Plus: DB pool usage, consumer lag (Kafka), queue depth (RabbitMQ), cache hit ratio, outbound call latency/errors per dependency.
- Business-critical operations (payments, orders, signups) get a counter/outcome metric.
- Metric labels: bounded cardinality — never user id, email, raw URL with ids, or request id as a label (use route templates `/orders/{id}`).
- Traces: propagate W3C `traceparent` across HTTP and message headers; span names are operations, not ids.

## Health checks
- **Liveness**: process is alive (cheap, no dependency checks — a DB outage must not restart every pod).
- **Readiness**: can serve traffic (DB reachable, migrations done, required dependencies). Fails during startup and graceful shutdown.
- Spring: Actuator `liveness`/`readiness` groups; Nest: `@nestjs/terminus`; Go: separate `/livez` `/readyz` handlers. Health endpoints don't require auth but expose no details publicly.
