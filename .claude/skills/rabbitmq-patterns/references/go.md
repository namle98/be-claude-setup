# Go 1.25+ (github.com/rabbitmq/amqp091-go)

Module: `github.com/rabbitmq/amqp091-go` (v1.17+). The old `streadway/amqp` is unmaintained. Docs: https://pkg.go.dev/github.com/rabbitmq/amqp091-go.

Facts that shape the code:
- `Channel` is one AMQP channel: one per consumer goroutine; serialize publishes that share one (a mutex, below).
- Notification channels (`NotifyClose`, `NotifyReturn`, `NotifyBlocked`, ...) must be drained, or the library deadlocks. They are closed after the first close event.
- Recovery: since v1.13 `Config.Recovery` reconnects and restores topology and consumers, but it is marked **experimental**. The established pattern is your own reconnect loop on `NotifyClose` (below).
- On channel close, pending `DeferredConfirmation`s resolve as **nack**: republish them.
- Default client heartbeat is 10 s.

## Connect and declare topology

```go
func Dial(url, name string) (*amqp.Connection, error) {
	cfg := amqp.Config{Heartbeat: 15 * time.Second, Properties: amqp.NewConnectionProperties()}
	cfg.Properties.SetClientConnectionName(name) // shows in the management UI
	return amqp.DialConfig(url, cfg)
}

// DeclareBilling runs at startup (consumer service owns its queues).
func DeclareBilling(ch *amqp.Channel) error {
	const q = "billing.orders.charge"
	work := amqp.Table{"x-queue-type": "quorum", "x-delivery-limit": int32(5),
		"x-dead-letter-exchange": "", "x-dead-letter-routing-key": q + ".dlq"}
	if err := ch.ExchangeDeclare("orders.events", "topic", true, false, false, false, nil); err != nil {
		return err
	}
	if _, err := ch.QueueDeclare(q+".dlq", true, false, false, false, amqp.Table{"x-queue-type": "quorum"}); err != nil {
		return err
	}
	if _, err := ch.QueueDeclare(q, true, false, false, false, work); err != nil {
		return err
	}
	return ch.QueueBind(q, "order.created.v1", "orders.events", false, nil)
}
```

A declare with different arguments closes the channel with 406 `PRECONDITION_FAILED`: open a new channel after any declare error.

## Publisher: confirms + mandatory

```go
type Publisher struct {
	mu      sync.Mutex // ponytail: one publish in flight; pipeline confirms if throughput matters
	ch      *amqp.Channel
	returns chan amqp.Return
}

func NewPublisher(conn *amqp.Connection) (*Publisher, error) {
	ch, err := conn.Channel()
	if err != nil {
		return nil, err
	}
	if err := ch.Confirm(false); err != nil {
		return nil, fmt.Errorf("confirm mode: %w", err)
	}
	return &Publisher{ch: ch, returns: ch.NotifyReturn(make(chan amqp.Return, 16))}, nil
}

func (p *Publisher) Publish(ctx context.Context, exchange string, m OutboxRow) error {
	p.mu.Lock()
	defer p.mu.Unlock()

	headers := amqp.Table{}
	otel.GetTextMapPropagator().Inject(ctx, tableCarrier(headers))
	dc, err := p.ch.PublishWithDeferredConfirmWithContext(ctx, exchange, m.Type,
		true,  // mandatory
		false, // immediate: unsupported by RabbitMQ
		amqp.Publishing{
			DeliveryMode:  amqp.Persistent,
			ContentType:   "application/json",
			MessageId:     m.MessageID,
			Type:          m.Type,
			Timestamp:     m.CreatedAt,
			CorrelationId: m.CorrelationID,
			Headers:       headers,
			Body:          m.Payload,
		})
	if err != nil {
		return fmt.Errorf("publish: %w", err)
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	acked, err := dc.WaitContext(ctx)
	if err != nil {
		return fmt.Errorf("confirm timeout: %w", err)
	}
	if !acked {
		return errors.New("broker nacked publish")
	}
	// The broker sends basic.return before the ack, so a return is already buffered.
	for {
		select {
		case r := <-p.returns:
			if r.MessageId == m.MessageID {
				return fmt.Errorf("unroutable %s: %s", m.Type, r.ReplyText)
			}
		default:
			return nil
		}
	}
}
```

## Consumer: manual ack, bounded concurrency, graceful shutdown

```go
var ErrPermanent = errors.New("permanent") // wrap validation/business errors with %w

func Consume(ctx context.Context, conn *amqp.Connection, queue string, workers int,
	handle func(context.Context, amqp.Delivery) error) error {
	ch, err := conn.Channel()
	if err != nil {
		return err
	}
	defer ch.Close() // step 3: unacked deliveries go back to the queue
	if err := ch.Qos(workers, 0, false); err != nil { // per-consumer prefetch
		return err
	}
	tag := queue + "-" + uuid.NewString()
	deliveries, err := ch.Consume(queue, tag, false, false, false, false, nil)
	if err != nil {
		return err
	}

	var wg sync.WaitGroup
	sem := make(chan struct{}, workers)
	for {
		select {
		case <-ctx.Done():
			_ = ch.Cancel(tag, false) // step 1: no new deliveries
			waitTimeout(&wg, 25*time.Second) // step 2: drain in-flight
			return nil
		case d, ok := <-deliveries:
			if !ok {
				wg.Wait()
				return errors.New("delivery channel closed") // caller reconnects
			}
			sem <- struct{}{}
			wg.Go(func() {
				defer func() { <-sem }()
				hctx := context.WithoutCancel(ctx) // shutdown must not abort in-flight work
				hctx = otel.GetTextMapPropagator().Extract(hctx, tableCarrier(d.Headers))
				settle(d, handle(hctx, d))
			})
		}
	}
}

func settle(d amqp.Delivery, err error) {
	switch {
	case err == nil:
		_ = d.Ack(false)
	case errors.Is(err, ErrPermanent):
		_ = d.Reject(false) // -> DLX -> <queue>.dlq
	default:
		_ = d.Reject(true) // 4.3+: counted toward x-delivery-limit; use Reject, not Nack
	}
}
```

`waitTimeout` is a small helper (`wg.Wait()` in a goroutine + `select` on a timer). Attempt count: `d.Headers["x-delivery-count"]` (absent on first delivery). Death history: `d.Headers["x-death"]` is `[]any` of `amqp.Table`. Option B (TTL wait queues): on transient error publish a copy with `x-retry-count` + 1 to `""` / `<queue>.retry.<tier>` through the `Publisher`, then `d.Ack(false)`.

## Reconnect loop and blocked notifications

```go
func Run(ctx context.Context, url string) error {
	for backoff := time.Second; ctx.Err() == nil; backoff = min(backoff*2, 30*time.Second) {
		conn, err := Dial(url, "billing-worker")
		if err != nil {
			slog.Warn("dial failed", "err", err, "retry_in", backoff)
			select { case <-ctx.Done(): return nil; case <-time.After(backoff): }
			continue
		}
		backoff = time.Second
		blocked := conn.NotifyBlocked(make(chan amqp.Blocking, 1))
		go func() {
			for b := range blocked { // closed when the connection closes
				slog.Warn("connection blocked by broker", "active", b.Active, "reason", b.Reason)
			}
		}()
		err = Consume(ctx, conn, "billing.orders.charge", 10, handleCharge)
		_ = conn.Close() // step 4
		if err != nil {
			slog.Warn("consumer stopped", "err", err)
		}
	}
	return nil
}
```

Use separate connections for publishing and consuming. Wire `ctx` to `signal.NotifyContext(ctx, syscall.SIGTERM, os.Interrupt)`.

## Trace propagation carrier

```go
type tableCarrier amqp.Table

func (c tableCarrier) Get(k string) string { s, _ := c[k].(string); return s }
func (c tableCarrier) Set(k, v string)     { c[k] = v }
func (c tableCarrier) Keys() []string      { return slices.Collect(maps.Keys(c)) }
```

## Idempotent handler

In the handler's transaction: `insert into processed_message(consumer, message_id) values ($1, $2) on conflict do nothing` with `d.MessageId`; `RowsAffected() == 0` means a duplicate delivery, so return nil (ack) without side effects.

## Tests (testcontainers-go)

```go
func TestDuplicateDeliveryChargesOnce(t *testing.T) {
	ctx := t.Context()
	rmq, err := rabbitmq.Run(ctx, "rabbitmq:4.3-management") // testcontainers-go/modules/rabbitmq
	testcontainers.CleanupContainer(t, rmq)
	require.NoError(t, err)
	url, err := rmq.AmqpURL(ctx)
	require.NoError(t, err)

	// same DeclareBilling + Consume code as production, then publish the same MessageId twice
	require.Eventually(t, func() bool { return countCharges(t) == 1 }, 10*time.Second, 100*time.Millisecond)
}
```

Also cover: permanent error lands in `*.dlq` with `x-death` reason `rejected`; a cancelled context with an in-flight handler still acks. More: `golang-testing`.
