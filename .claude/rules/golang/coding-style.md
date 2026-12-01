---
paths:
  - "**/*.go"
  - "**/go.mod"
---
# Go

> Adapted from ECC `rules/golang/*` (MIT). Gin specifics: `gin/`. Depth: skills `golang-error-handling`, `golang-context`, `golang-concurrency`, `golang-testing`, `golang-safety`, `golang-lint`. Baseline Go 1.25+ (check `go.mod`; don't use features newer than its `go` directive).

## Style
- `gofmt`/`goimports` always; `golangci-lint` v2 with the project config. Fix lint findings; `//nolint:<linter> // reason` only with a reason.
- Naming: short, lower-case package names (no `utils`, `common`, `models` dumping grounds); `MixedCaps`; initialisms upper (`userID`, `HTTPClient`); no `Get` prefix on getters; error vars `ErrNotFound`, error types `NotFoundError`.
- Layout: `cmd/<app>/main.go` wires dependencies; app code in `internal/` by feature (`internal/order/{handler,service,repository}.go` or the project's existing layout). Don't add `pkg/` for code no one imports externally.
- Accept interfaces, return concrete types. Define small interfaces in the **consumer** package, only when there is a second implementation or a test seam is needed.
- Constructor injection: `NewOrderService(repo OrderRepository, clock Clock) *OrderService`. No global mutable singletons, no `init()` side effects beyond registration.
- Loop variables are per-iteration since Go 1.22 — don't add `v := v` copies.

## Errors
- Return errors, don't panic (panic only for programmer errors at startup). Check every error; `_ =` on an error needs a comment.
- Wrap with context: `fmt.Errorf("load order %s: %w", id, err)`. Compare with `errors.Is` / `errors.As`, never string matching or `==` on wrapped errors.
- Sentinel/typed domain errors (`ErrOrderNotFound`, `*ValidationError`) map to HTTP in one place (Gin error middleware).
- Either log **or** return an error, not both.
- Translate driver errors at the repository boundary (`pgx.ErrNoRows` → `ErrOrderNotFound`; unique violation code `23505` → `ErrDuplicate`).

## Context
- `ctx context.Context` is the first parameter of every function doing I/O; pass it to DB, HTTP, Redis, broker calls. Never store it in a struct; never pass `nil` (use `context.TODO()` temporarily).
- Respect cancellation; set deadlines for outbound calls (`context.WithTimeout` + `defer cancel()`).
- Background work that must outlive the request: `context.WithoutCancel(ctx)` (keeps values, drops cancel) plus its own timeout.
- Context values only for request-scoped metadata (request id, principal) with unexported key types — not for optional parameters.

## Concurrency
- Every goroutine has a clear owner and exit path (ctx cancel, closed channel, `WaitGroup`/`errgroup`). No fire-and-forget goroutines in handlers.
- Bound fan-out: `errgroup.WithContext` + `g.SetLimit(n)`, or a worker pool. Never one goroutine per item for unbounded input.
- Protect shared state (`sync.Mutex`, `atomic`, or channel ownership). Maps are not concurrency-safe.
- `time.After` in loops leaks timers in old Go; prefer `time.NewTimer`/`ctx.Done()`.
- `defer rows.Close()`, `defer resp.Body.Close()` immediately after the error check.

## Pitfalls
- No `+=` string building inside loops → `strings.Builder` (or `strings.Join`).
- Pre-size when the length is known: `make([]T, 0, len(src))`, `make(map[K]V, n)`.
- `regexp.MustCompile` at package level, never inside a function called per request.
- Membership checks inside loops → a `map[K]struct{}`, not `slices.Contains` (O(n²)).
- `defer` inside a loop runs at function exit, not per iteration → move the body to a function. Typed-nil-in-interface, nil-map writes, `append` aliasing: `golang-safety` skill.

## Testing
- `go test -race ./...` in CI. Table-driven tests with `t.Run`; `t.Parallel()` where safe; `t.Cleanup`, `t.Context()` (1.24+).
- Stdlib `testing` + `cmp` by default; testify only if the project uses it. Handler tests with `httptest`; integration with Testcontainers.
- `govulncheck ./...` and `gosec` (via golangci-lint) for security.
