# NestJS 12 / Node (amqplib 2.x)

Packages: `@nestjs/microservices` (12.6.1+ for `nackOnInternalError`), `amqplib` (2.x), `amqp-connection-manager` (5.x, required by the Nest RMQ transport). Current Nest docs: https://docs.nestjs.com/microservices/rabbitmq.md and the tutorial https://docs.nestjs.com/tutorials/microservices-rabbitmq.md.

## Pick the right tool

- **Nest RMQ transport** (`Transport.RMQ`): fine for Nest-to-Nest. The message body is Nest's envelope (`{ pattern, data }`) and the handler is chosen by the `pattern` in the body, so producers in Spring or Go must imitate it (or you write a custom `deserializer`).
- **amqp-connection-manager / amqplib directly**: polyglot events on a topic exchange, publishing with `mandatory`, full control of ack and retry.
- `@golevelup/nestjs-rabbitmq` (9.x supports Nest 12) is a third-party alternative for exchange-based handlers; check its README for ack/requeue semantics before adopting.

## Nest transport: dangerous defaults

| Option | Default | Set to |
|---|---|---|
| `noAck` | `true` (message deleted on delivery) | `false` |
| `prefetchCount` | `0` (unlimited) | 1 to 20 for I/O handlers |
| `persistent` (client) | `false` | `true` |
| `queueOptions.durable` (doc examples) | `false` | `true` + `'x-queue-type': 'quorum'` (4.3 disables transient non-exclusive queues) |
| `gracefulShutdown` | `false` | `true` with `gracePeriod` |
| handler throws with `noAck: false` | message left unacked until the channel closes | settle it yourself (interceptor below) or `nackOnInternalError: true` |

```typescript
// main.ts of the worker
const queue = 'billing.orders.charge';
app.connectMicroservice<MicroserviceOptions>({
  transport: Transport.RMQ,
  options: {
    urls: [process.env.RABBITMQ_URL!],         // list every node
    queue,
    noAck: false,
    prefetchCount: 10,
    gracefulShutdown: true,
    gracePeriod: 25_000,                        // < Kubernetes terminationGracePeriodSeconds
    queueOptions: {
      durable: true,
      arguments: {
        'x-queue-type': 'quorum',
        'x-delivery-limit': 5,
        // 4.3+ Option A; or set these with a policy
        'x-delayed-retry-type': 'failed',
        'x-delayed-retry-min': 1_000,
        'x-delayed-retry-max': 60_000,
      },
      deadLetterExchange: '',                   // default exchange, routes by queue name
      deadLetterRoutingKey: `${queue}.dlq`,
    },
  },
});
app.enableShutdownHooks();
await app.startAllMicroservices();
```

The transport only asserts the queue it consumes: assert `billing.orders.charge.dlq` (durable, quorum) yourself at startup with amqplib before `startAllMicroservices()`, or dead letters are dropped. Producers and consumer must declare a queue with identical arguments, or the broker answers `PRECONDITION_FAILED`.

## Settle every message: ack interceptor

Apply with `@UseInterceptors(RmqSettleInterceptor)` on the handler class. It sees pipe (validation) errors too.

```typescript
import { BadRequestException, Injectable, Logger, type CallHandler, type ExecutionContext, type NestInterceptor } from '@nestjs/common';
import type { RmqContext } from '@nestjs/microservices';
import type { Channel, ConsumeMessage } from 'amqplib';
import { from, lastValueFrom, type Observable } from 'rxjs';

@Injectable()
export class RmqSettleInterceptor implements NestInterceptor {
  private readonly logger = new Logger(RmqSettleInterceptor.name);

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<void> {
    const rmq = ctx.switchToRpc().getContext<RmqContext>();
    const channel = rmq.getChannelRef() as Channel;
    const msg = rmq.getMessage() as ConsumeMessage;
    return from(
      lastValueFrom(next.handle(), { defaultValue: undefined }).then(
        () => channel.ack(msg),
        (err: unknown) => {
          const permanent = err instanceof BadRequestException || err instanceof PermanentError;
          this.logger.warn(`${msg.properties.messageId} failed (${permanent ? 'dead-letter' : 'retry'}): ${err}`);
          // reject, not nack: on 4.3+ only reject(requeue=true) counts toward x-delivery-limit
          channel.reject(msg, !permanent);
        },
      ).catch((e) => this.logger.warn(`settle failed, channel closed: ${e}`)), // broker redelivers
    );
  }
}
```

Without 4.3 delayed retry, use Option B instead of `reject(msg, true)`: publish a copy with `x-retry-count + 1` to `''` / `${queue}.retry.<tier>` on a confirm channel, `await waitForConfirms()`, then `ack`. The Nest tutorial shows that variant.

## Idempotent handler

```typescript
@EventPattern('order.created.v1')
async onOrderCreated(@Payload() event: OrderCreated, @Ctx() ctx: RmqContext) {
  const messageId = ctx.getMessage().properties.messageId as string;
  await this.db.transaction(async (tx) => {
    const inserted = await tx.insert(processedMessage)
      .values({ consumer: 'billing.orders.charge', messageId })
      .onConflictDoNothing().returning();
    if (inserted.length === 0) return;          // duplicate delivery
    await this.charges.create(tx, event);
  });
}
```

## Publishing to an exchange with confirms + mandatory

`ChannelWrapper` channels are confirm channels by default; `publish()` resolves when the broker acks. A `basic.return` arrives before the ack, so record it and check after the await.

```typescript
import { connect, type ChannelWrapper } from 'amqp-connection-manager';
import type { ConfirmChannel } from 'amqplib';
import { context, propagation } from '@opentelemetry/api';

const conn = connect(process.env.RABBITMQ_URLS!.split(','), { heartbeatIntervalInSeconds: 15 });
conn.on('blocked', ({ reason }) => logger.warn(`publishing blocked: ${reason}`));
conn.on('unblocked', () => logger.log('publishing unblocked'));

const returned = new Set<string>();
const publisher: ChannelWrapper = conn.createChannel({
  publishTimeout: 10_000,                       // reject instead of waiting forever
  setup: async (ch: ConfirmChannel) => {
    await ch.assertExchange('orders.events', 'topic', { durable: true });
    ch.on('return', (m) => returned.add(m.properties.messageId));
  },
});

export async function publishEvent(row: OutboxRow): Promise<void> {
  const headers: Record<string, string> = {};
  propagation.inject(context.active(), headers);  // traceparent / tracestate
  await publisher.publish('orders.events', row.type, Buffer.from(JSON.stringify(row.payload)), {
    persistent: true,
    mandatory: true,
    messageId: row.messageId,
    type: row.type,
    timestamp: Math.floor(row.createdAt.getTime() / 1000),
    correlationId: row.correlationId,
    contentType: 'application/json',
    headers,
  });                                           // throws on nack / timeout
  if (returned.delete(row.messageId)) throw new Error(`unroutable: ${row.type}`);
}
```

Use separate `connect()` calls for publishing and consuming, created once at startup (a provider with `onApplicationShutdown` that closes it).

## Plain amqplib worker (non-Nest)

amqplib 2.x has opt-in recovery; create channels and consumers in `setup`, which runs after every (re)connect. Always register `error` listeners.

```typescript
import amqplib, { type ConsumeMessage, type Channel } from 'amqplib';
import { setTimeout } from 'node:timers/promises';

let ch: Channel; let tag: string; let inFlight = 0;
// heartbeat via the URL: amqp://user:pass@host:5672/vhost?heartbeat=15
const conn = await amqplib.connect(process.env.RABBITMQ_URL!, {
  recovery: {
    initialMaxRetries: 5,                       // fail the deploy if the broker is unreachable
    maxRetries: Infinity,
    async setup(model) {
      ch = await model.createChannel();
      ch.on('error', (e) => logger.warn(`channel error: ${e}`));
      await ch.prefetch(10);                     // per consumer
      ({ consumerTag: tag } = await ch.consume('billing.orders.charge', onMessage, { noAck: false }));
    },
  },
});
conn.on('error', (e) => logger.warn(`connection error: ${e}`));

async function onMessage(msg: ConsumeMessage | null) {
  if (!msg) return;                              // consumer cancelled by the broker
  inFlight++;
  try { await handle(msg); ch.ack(msg); }
  catch (e) { ch.reject(msg, !(e instanceof PermanentError)); }
  finally { inFlight--; }
}

process.once('SIGTERM', async () => {
  await ch.cancel(tag);                          // 1. no new deliveries
  const deadline = Date.now() + 25_000;          // 2. drain in-flight
  while (inFlight > 0 && Date.now() < deadline) await setTimeout(100);
  await ch.close();                              // 3. unacked go back to the queue
  await conn.close();                            // 4.
});
```

Read the attempt count from `msg.properties.headers?.['x-delivery-count']` (absent on first delivery) and the death history from `headers['x-death']`.

## Tracing in the consumer

Extract with `propagation.extract(context.active(), msg.properties.headers ?? {})`, then run the handler inside `context.with(parent, ...)` in a span of kind `SpanKind.CONSUMER` named `<routing key> process`.

## Tests (Vitest + Testcontainers)

```typescript
import { RabbitMQContainer, type StartedRabbitMQContainer } from '@testcontainers/rabbitmq';

let rabbit: StartedRabbitMQContainer;
beforeAll(async () => { rabbit = await new RabbitMQContainer('rabbitmq:4.3-management').start(); }, 120_000);
afterAll(() => rabbit.stop());

it('handles a duplicate delivery once', async () => {
  const app = await startWorker({ rabbitmqUrl: rabbit.getAmqpUrl() });  // same topology code as prod
  await publishTwice(rabbit.getAmqpUrl(), event, { messageId: 'm-1' });
  await vi.waitFor(async () => expect(await countCharges()).toBe(1), { timeout: 10_000 });
  await app.close();
});
```

Also test: invalid payload lands in `*.dlq`; a handler that always throws ends in the DLQ after `x-delivery-limit`; SIGTERM with a slow handler in flight acks it. More: `nestjs-testing`.
