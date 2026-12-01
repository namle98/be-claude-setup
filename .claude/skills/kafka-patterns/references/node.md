# NestJS 12 / Node — `@confluentinc/kafka-javascript`

```bash
npm i @confluentinc/kafka-javascript          # librdkafka binding, KafkaJS-compatible promise API
npm i -D @testcontainers/kafka
```

- Don't use `kafkajs` (no release since 2.2.4, Feb 2023) or Nest's `Transport.KAFKA` (it requires `kafkajs`). Wrap the client in plain providers.
- Config shape: KafkaJS-style keys go **inside** `kafkaJS: {}`. librdkafka keys (`'linger.ms'`, `'group.protocol'`, …) go **outside** it.
- Idempotence is **off by default** in this client, so set it explicitly.

## Producer provider

```ts
// kafka.producer.ts
import { Injectable, OnApplicationShutdown, OnModuleInit, Logger } from '@nestjs/common';
import { KafkaJS } from '@confluentinc/kafka-javascript';

export const kafka = new KafkaJS.Kafka({
  kafkaJS: { clientId: 'billing-service', brokers: process.env.KAFKA_BROKERS!.split(',') },
});

@Injectable()
export class KafkaProducer implements OnModuleInit, OnApplicationShutdown {
  private readonly log = new Logger(KafkaProducer.name);
  // one producer per process; acks -1 == all; idempotent requires acks=all
  private readonly producer = kafka.producer({
    kafkaJS: { idempotent: true, acks: -1 },
    'compression.type': 'zstd',
    'linger.ms': 10,
    'delivery.timeout.ms': 120_000,
  });

  async onModuleInit() { await this.producer.connect(); }
  async onApplicationShutdown() { await this.producer.disconnect(); }   // flushes pending sends

  /** Resolves when the broker has acked (NOT when anyone processed it). Throws on failure. */
  async publish(topic: string, key: string, value: string, headers: Record<string, string> = {}) {
    try {
      await this.producer.send({ topic, messages: [{ key, value, headers }] });
    } catch (err) {
      this.log.error({ topic, key, err }, 'kafka send failed');
      throw err;                                   // caller (outbox relay) keeps the row for retry
    }
  }
}
```

`main.ts` must call `app.enableShutdownHooks()`, or the shutdown hooks never run on SIGTERM.

## Outbox relay (polling)

Business write and outbox insert go in **one DB transaction**: `insert into outbox(id, aggregatetype, aggregateid, type, payload, created_at)`. For the table migration, see `database-migrations`. `Db` stands in for your DB client's transaction API.

```ts
@Injectable()
export class OutboxRelay {
  constructor(private readonly db: Db, private readonly producer: KafkaProducer) {}

  // ponytail: single relay instance (or a DB advisory lock) keeps per-key order; scale out only if measured
  @Interval(500)                                   // @nestjs/schedule
  async tick() {
    await this.db.transaction(async (tx) => {
      const rows = await tx.query<OutboxRow>(
        `select id, aggregateid, type, payload::text as payload from outbox
         order by created_at, id limit 100 for update skip locked`);
      for (const r of rows) {
        await this.producer.publish('billing.invoice.issued.v1', r.aggregateid, r.payload, { 'event-type': r.type });
        await tx.query('delete from outbox where id = $1', [r.id]);
      }
    });                                            // send failure -> throw -> rollback -> retried next tick
  }
}
```

## Consumer provider: idempotent, bounded retry, DLT

How offsets behave in this client (checked in its source):
- An offset is **stored only after `eachMessage` resolves**, and auto-commit commits stored offsets. So the default `autoCommit: true` already commits *after processing*.
- If `eachMessage` throws, the client seeks back and redelivers the same record, forever. Catch every error and route it yourself.

```ts
@Injectable()
export class InvoiceIssuedConsumer implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly log = new Logger(InvoiceIssuedConsumer.name);
  private readonly group = 'notification-service.invoice-emails';
  private readonly consumer = kafka.consumer({
    kafkaJS: { groupId: this.group, fromBeginning: true },
    'group.protocol': 'consumer',                  // KIP-848; then DON'T set sessionTimeout/heartbeatInterval/partitionAssigners
    'group.instance.id': process.env.HOSTNAME,     // static membership (stable pod name)
    'max.poll.interval.ms': 300_000,
  });

  constructor(private readonly db: Db, private readonly email: EmailService, private readonly producer: KafkaProducer) {}

  async onApplicationBootstrap() {
    await this.consumer.connect();
    await this.consumer.subscribe({ topics: ['billing.invoice.issued.v1'] });
    await this.consumer.run({
      partitionsConsumedConcurrently: 3,           // parallel across partitions, sequential within one
      eachMessage: (p) => this.handle(p),
    });
  }

  async beforeApplicationShutdown() { await this.consumer.disconnect(); } // waits for in-flight handlers, leaves group

  private async handle({ topic, partition, message }: KafkaJS.EachMessagePayload) {
    let env: EventEnvelope;
    try {
      env = JSON.parse(message.value!.toString());
      if (env.version !== 1) throw new PermanentError(`unsupported version ${env.version}`);
    } catch (err) {
      return this.toDlt(topic, partition, message, err);          // poison pill: no retries
    }
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.process(env);
      } catch (err) {
        if (err instanceof PermanentError || attempt >= 3) return this.toDlt(topic, partition, message, err);
        await sleep(500 * 2 ** attempt + Math.random() * 200);    // backoff + jitter, keep << max.poll.interval.ms
      }
    }
  }

  private async process(env: EventEnvelope) {
    await this.db.transaction(async (tx) => {
      const r = await tx.query(
        `insert into processed_event(consumer_group, event_id, processed_at) values ($1, $2, now())
         on conflict do nothing returning event_id`, [this.group, env.eventId]);
      if (r.length === 0) return;                                 // duplicate -> already handled
      await this.email.sendInvoiceIssued(env, { idempotencyKey: env.eventId });
    });
  }

  private async toDlt(topic: string, partition: number, m: KafkaJS.KafkaMessage, err: unknown) {
    const e = err instanceof Error ? err : new Error(String(err));
    await this.producer.publish(`${topic}-dlt`, m.key?.toString() ?? '', m.value?.toString() ?? '', {
      ...Object.fromEntries(Object.entries(m.headers ?? {}).map(([k, v]) => [k, String(v)])),
      'dlt-original-topic': topic, 'dlt-original-partition': String(partition),
      'dlt-original-offset': m.offset, 'dlt-original-timestamp': m.timestamp,
      'dlt-exception-class': e.name, 'dlt-exception-message': e.message.slice(0, 1000),
      'dlt-consumer-group': this.group,
    });                                            // if this throws, the record is redelivered (no loss)
    this.log.warn({ topic, partition, offset: m.offset, err: e.message }, 'sent to DLT');
  }
}
```

- `toDlt` stringifies the value. That is fine for JSON. For binary formats (Avro or Protobuf), publish `m.value` as a `Buffer`.
- Non-blocking retries: publish to `<topic>-retry` with `retry-attempt` and `not-before` headers. A retry consumer `pause()`s the partition until `not-before` passes, then processes the record. Build this only if blocking retries stall partitions in practice.

## Trace propagation (OpenTelemetry)

```ts
import { context, propagation } from '@opentelemetry/api';
const headers: Record<string, string> = {};
propagation.inject(context.active(), headers);   // adds traceparent; pass into publish(...)

const parent = propagation.extract(context.active(), message.headers ?? {}, {
  keys: (c) => Object.keys(c), get: (c, k) => c[k]?.toString(),
});
await context.with(parent, () => tracer.startActiveSpan('process billing.invoice.issued', (s) => /*...*/ s.end()));
```

## Test (`@testcontainers/kafka` + Vitest/Jest)

```ts
import { KafkaContainer, StartedKafkaContainer } from '@testcontainers/kafka';

let kc: StartedKafkaContainer;
beforeAll(async () => {
  kc = await new KafkaContainer('confluentinc/cp-kafka:8.3.3').start();   // CP 8.x = Kafka 4.x, KRaft
  process.env.KAFKA_BROKERS = `${kc.getHost()}:${kc.getMappedPort(9093)}`;
  const admin = new KafkaJS.Kafka({ kafkaJS: { brokers: [process.env.KAFKA_BROKERS] } }).admin();
  await admin.connect();
  await admin.createTopics({ topics: [{ topic: 'billing.invoice.issued.v1', numPartitions: 3 }] });
  await admin.disconnect();
}, 120_000);
afterAll(() => kc?.stop());

it('handles a duplicate delivery once', async () => {
  const dup = envelope('evt-1', 'inv-1');
  await producer.publish(T, 'inv-1', dup);
  await producer.publish(T, 'inv-1', dup);                       // same eventId twice
  await producer.publish(T, 'inv-1', envelope('evt-2', 'inv-1')); // same key => same partition, after dup
  await vi.waitFor(() => expect(email.sendInvoiceIssued).toHaveBeenCalledWith(
    expect.objectContaining({ eventId: 'evt-2' }), expect.anything()), { timeout: 15_000 });
  expect(email.sendInvoiceIssued.mock.calls.filter(([e]) => e.eventId === 'evt-1')).toHaveLength(1);
});
```

- Build the Nest app with `Test.createTestingModule` (see `nestjs-testing`), overriding `EmailService` with a mock.
- Also test a poison pill: publish `'not-json'`, consume `<topic>-dlt`, and assert the `dlt-original-offset` header.
