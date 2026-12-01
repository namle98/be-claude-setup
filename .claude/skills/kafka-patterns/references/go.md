# Go 1.25+ — franz-go (default) / confluent-kafka-go

```bash
go get github.com/twmb/franz-go github.com/twmb/franz-go/pkg/kadm github.com/twmb/franz-go/plugin/kotel
go get github.com/testcontainers/testcontainers-go/modules/kafka
```

franz-go is pure Go, so it needs no cgo. Its defaults:
- Producer: `acks=all` (`AllISRAcks`) with idempotence on, a 10 ms linger, and Java-compatible key hashing.
- Consumer groups: auto-commit on, using the classic protocol with the cooperative-sticky balancer.

**Go version:** franz-go v1.22.x, kadm v1.20 and testcontainers-go v0.45 all require **Go 1.26**. On Go 1.25, pin franz-go v1.21.x and testcontainers-go v0.44.x. `kgo.ServerSideBalancer()` (KIP-848) first appears in v1.22.0.

## Producer (one client per process)

```go
func NewProducer(brokers []string) (*kgo.Client, error) {
	k := kotel.NewKotel(kotel.WithTracer(kotel.NewTracer()))  // injects traceparent into record headers
	return kgo.NewClient(
		kgo.SeedBrokers(brokers...),
		kgo.ProducerBatchCompression(kgo.ZstdCompression(), kgo.Lz4Compression()),
		kgo.ProducerLinger(10*time.Millisecond),
		kgo.RecordDeliveryTimeout(2*time.Minute),           // bound total delivery time
		kgo.WithHooks(k.Hooks()...),
	)
}

// Publish waits for the broker ack (NOT downstream processing). Used by the outbox relay.
func Publish(ctx context.Context, cl *kgo.Client, topic, key string, value []byte, hdr map[string]string) error {
	r := &kgo.Record{Topic: topic, Key: []byte(key), Value: value}
	for k, v := range hdr {
		r.Headers = append(r.Headers, kgo.RecordHeader{Key: k, Value: []byte(v)})
	}
	return cl.ProduceSync(ctx, r).FirstErr()
}
```

- High throughput: `cl.Produce(ctx, r, func(r *kgo.Record, err error) {...})` and handle every callback error. On shutdown: `cl.Flush(ctx)`, then `cl.Close()`.

## Outbox relay (pgx, polling)

```go
// ponytail: one relay instance (or pg advisory lock) keeps per-key order; scale out only if measured
func RelayOnce(ctx context.Context, db *pgxpool.Pool, cl *kgo.Client) error {
	return pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `select id, aggregateid, type, payload from outbox
			order by created_at, id limit 100 for update skip locked`)
		if err != nil {
			return err
		}
		batch, err := pgx.CollectRows(rows, pgx.RowToStructByName[OutboxRow])
		if err != nil {
			return err
		}
		for _, o := range batch {
			if err := Publish(ctx, cl, "billing.invoice.issued.v1", o.AggregateID, o.Payload,
				map[string]string{"event-type": o.Type}); err != nil {
				return err // rollback -> row stays -> retried next tick
			}
			if _, err := tx.Exec(ctx, `delete from outbox where id = $1`, o.ID); err != nil {
				return err
			}
		}
		return nil
	})
}
```

## Consumer: commit after processing, idempotent, DLT, graceful shutdown

```go
const group = "notification-service.invoice-emails"

// ctx from signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
func Consume(ctx context.Context, brokers []string, h *Handler) error {
	cl, err := kgo.NewClient(
		kgo.SeedBrokers(brokers...),
		kgo.ConsumerGroup(group),
		kgo.ConsumeTopics("billing.invoice.issued.v1"),
		kgo.ConsumeResetOffset(kgo.NewOffset().AtStart()),
		kgo.DisableAutoCommit(),                 // we commit only processed records
		kgo.BlockRebalanceOnPoll(),              // no rebalance between poll and commit
		kgo.InstanceID(os.Getenv("HOSTNAME")),   // static membership
		// kgo.ServerSideBalancer(),             // KIP-848: franz-go recommends brokers on Kafka 4.3+
		kgo.WithHooks(h.kotel.Hooks()...),
	)
	if err != nil {
		return err
	}
	defer cl.Close() // leaves the group (unless static member)

	for {
		fetches := cl.PollRecords(ctx, 200) // bounded batch, keep well under max poll/rebalance timeout
		if fetches.IsClientClosed() || ctx.Err() != nil {
			cl.AllowRebalance()
			return nil
		}
		fetches.EachError(func(t string, p int32, err error) { slog.Error("fetch", "topic", t, "partition", p, "err", err) })

		// Process the batch even if SIGTERM arrives meanwhile, so in-flight work finishes.
		work := context.WithoutCancel(ctx)
		var wg sync.WaitGroup
		var fatal atomic.Pointer[error]
		fetches.EachPartition(func(p kgo.FetchTopicPartition) {
			wg.Go(func() { // parallel across partitions, sequential within one (ordering)
				for _, r := range p.Records {
					if err := h.Handle(work, r); err != nil {
						fatal.Store(&err)
						return // stop this partition; don't commit past the failure
					}
					h.markDone(r)
				}
			})
		})
		wg.Wait()
		if err := cl.CommitRecords(work, h.takeDone()...); err != nil { // highest done offset per partition
			slog.Error("commit", "err", err) // records get redelivered; handlers are idempotent
		}
		cl.AllowRebalance()
		if e := fatal.Load(); e != nil {
			return *e // DLT unreachable etc.: exit, restart resumes from last commit
		}
	}
}
```

```go
// Handle: bounded retries with backoff, permanent errors and poison pills go to the DLT.
func (h *Handler) Handle(ctx context.Context, r *kgo.Record) error {
	ctx, span := h.tracer.WithProcessSpan(r) // child of producer span via traceparent header
	defer span.End()

	var env EventEnvelope
	if err := json.Unmarshal(r.Value, &env); err != nil || env.Version != 1 {
		return h.toDLT(ctx, r, cmp.Or(err, errUnsupportedVersion))
	}
	var err error
	for attempt := range 3 {
		if err = h.process(ctx, env); err == nil || errors.Is(err, ErrPermanent) {
			break
		}
		time.Sleep(time.Duration(500<<attempt)*time.Millisecond + time.Duration(rand.IntN(200))*time.Millisecond)
	}
	if err != nil {
		return h.toDLT(ctx, r, err) // nil if DLT publish succeeded -> record counts as done
	}
	return nil
}

func (h *Handler) process(ctx context.Context, env EventEnvelope) error {
	return pgx.BeginFunc(ctx, h.db, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `insert into processed_event(consumer_group, event_id, processed_at)
			values ($1, $2, now()) on conflict do nothing`, group, env.EventID)
		if err != nil || tag.RowsAffected() == 0 {
			return err // duplicate -> nil, already handled
		}
		return h.email.SendInvoiceIssued(ctx, env, env.EventID /* idempotency key */)
	})
}

func (h *Handler) toDLT(ctx context.Context, r *kgo.Record, cause error) error {
	d := &kgo.Record{Topic: r.Topic + "-dlt", Key: r.Key, Value: r.Value, Headers: slices.Clone(r.Headers)}
	for k, v := range map[string]string{
		"dlt-original-topic": r.Topic, "dlt-original-partition": strconv.Itoa(int(r.Partition)),
		"dlt-original-offset": strconv.FormatInt(r.Offset, 10), "dlt-original-timestamp": r.Timestamp.UTC().Format(time.RFC3339Nano),
		"dlt-exception-message": cause.Error(), "dlt-consumer-group": group,
	} {
		d.Headers = append(d.Headers, kgo.RecordHeader{Key: k, Value: []byte(v)})
	}
	return h.producer.ProduceSync(ctx, d).FirstErr()
}
```

- `markDone` and `takeDone` are a mutex-guarded `[]*kgo.Record`. `CommitRecords` commits the highest offset it receives for each partition.
- For a simpler variant, you can drop `BlockRebalanceOnPoll` and use `AutoCommitMarks()` with `MarkCommitRecords(r)` after each record. Then commit marked offsets in `OnPartitionsRevoked` via `CommitMarkedOffsets`.

## confluent-kafka-go (cgo) — only if you need librdkafka

- Module: `github.com/confluentinc/confluent-kafka-go/v2/kafka`. It needs cgo.
- Producer: set `"enable.idempotence": true` and `"acks": "all"` explicitly, because librdkafka defaults idempotence to off. Set `"partitioner": "murmur2_random"` to match Java and JS key placement.
  - **Drain `p.Events()`** (or pass a delivery channel to `Produce`) and check `m.TopicPartition.Error`.
  - Call `p.Flush(15_000)` before `p.Close()`.
- Consumer: set `"enable.auto.offset.store": false`, then call `c.StoreMessage(msg)` *after* processing; auto-commit then commits only stored offsets.
  - Set `"group.protocol": "consumer"` for KIP-848 (needs librdkafka 2.12+, where it is GA). Don't also set `session.timeout.ms`, `heartbeat.interval.ms` or `partition.assignment.strategy`.
  - Call `c.Close()` on SIGTERM.

## Test (testcontainers-go)

```go
func TestDuplicateDeliveryHandledOnce(t *testing.T) {
	ctx := t.Context()
	kc, err := tckafka.Run(ctx, "confluentinc/confluent-local:8.3.3", tckafka.WithClusterID("test"))
	testcontainers.CleanupContainer(t, kc)
	require.NoError(t, err)
	brokers, _ := kc.Brokers(ctx)
	topic := "billing.invoice.issued.v1"
	cl, _ := kgo.NewClient(kgo.SeedBrokers(brokers...))
	defer cl.Close()
	_, err = kadm.NewClient(cl).CreateTopic(ctx, 3, 1, nil, topic)
	require.NoError(t, err)

	email := &fakeEmail{}
	go Consume(ctx, brokers, newHandler(t, email)) // stops when the test ctx is cancelled

	dup := envelopeJSON("evt-1", "inv-1")
	require.NoError(t, Publish(ctx, cl, topic, "inv-1", dup, nil))
	require.NoError(t, Publish(ctx, cl, topic, "inv-1", dup, nil))                            // same eventId twice
	require.NoError(t, Publish(ctx, cl, topic, "inv-1", envelopeJSON("evt-2", "inv-1"), nil)) // same partition, after dup
	require.Eventually(t, func() bool { return email.Count("evt-2") == 1 }, 20*time.Second, 100*time.Millisecond)
	require.Equal(t, 1, email.Count("evt-1"))
}
```

- `tckafka` is `github.com/testcontainers/testcontainers-go/modules/kafka`. It is built around `confluentinc/confluent-local` (KRaft, ≥ 7.4); CP 8.x runs Kafka 4.x.
- `t.Context()` stops the consumer when the test ends. Also test a poison pill: publish `[]byte("not-json")`, poll `<topic>-dlt`, assert the `dlt-original-offset` header. Test structure: see `golang-testing`.

---
Portions adapted from confluentinc/agent-skills (Apache-2.0).
