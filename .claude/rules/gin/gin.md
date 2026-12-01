---
paths:
  - "**/*.go"
---
# Gin

> Verified against gin-gonic/gin v1.12 docs. Go idioms: `golang/` rules + `golang-*` skills.

## Wiring
- `main` builds the router explicitly: `r := gin.New()` + chosen middleware (not `gin.Default()` in production, so logging/recovery are the team's JSON versions). `gin.SetMode(gin.ReleaseMode)` via env.
- Middleware order: request-id → structured logger (slog) → recovery (`gin.CustomRecovery` returning the team error envelope) → CORS → auth → route groups.
- Serve with `http.Server{Handler: r, ReadHeaderTimeout, ReadTimeout, WriteTimeout, IdleTimeout}` and graceful shutdown (`signal.NotifyContext` + `srv.Shutdown(ctx)` with a deadline). Never `r.Run()` in production (no timeouts, no shutdown).
- Set `r.SetTrustedProxies(...)` explicitly (default trusts all → spoofable `ClientIP()`).
- Route groups per version/feature: `v1 := r.Group("/api/v1")`, `orders.RegisterRoutes(v1.Group("/orders"), handler)`.

## Handlers (thin)
- Handler = bind/validate → call service with `c.Request.Context()` → map result. Services never receive `*gin.Context`.
- Bind with `ShouldBindJSON`/`ShouldBindQuery`/`ShouldBindUri` and handle the error yourself; `Bind*`/`BindJSON` call `AbortWithStatus(400)` (413 on body-limit errors) with an empty body, bypassing the team envelope.
- Validation via `binding:"required,email,max=255"` tags (go-playground/validator v10). `required` fails on zero values (`0`, `false`) → use pointer fields when zero is valid. Convert `validator.ValidationErrors` into the envelope's `details` in one helper.
- Limit body size (`http.MaxBytesReader` or a middleware) before binding.
- Request structs ≠ DB models; response structs with explicit `json` tags — never return GORM/sqlc models that may carry hidden fields.

## Errors
- Handlers report errors with `_ = c.Error(err); return` (or a small `respondError(c, err)` helper); **one** error middleware after `c.Next()` maps `c.Errors.Last()` via `errors.Is/As` to status + `{success:false,error:{code,message}}`. Unknown errors → 500 generic, logged once with request id.
- After `c.Abort*` / writing a response, `return` immediately.

## Context & concurrency
- Request-scoped values: set by middleware with `c.Set` for Gin use, and put what services need (request id, principal) into `c.Request.Context()` with typed keys.
- Goroutines started from a handler MUST NOT use `c` — use `c.Copy()` (read-only) or better pass `context.WithoutCancel(c.Request.Context())` + needed values; prefer a queue for real background work.

## Data access
- pgx v5 (`pgxpool`) + sqlc is the team default: queries in `.sql` files, generated code not edited by hand, transactions via a `WithTx(ctx, func(q *db.Queries) error)` helper that commits/rolls back. Map `pgx.ErrNoRows` → `ErrNotFound`, `pgconn.PgError` code `23505` → `ErrConflict`.
- GORM projects: see `gorm/` rules.
- Pool config explicit (`MaxConns`, `MaxConnLifetime`, health check); behind PgBouncer transaction pooling set `default_query_exec_mode` (e.g. `QueryExecModeExec`/`CacheDescribe`) or use PgBouncer ≥ 1.21 with `max_prepared_statements`.

## Testing
- `gin.SetMode(gin.TestMode)`; build the router with fake/real services; `httptest.NewRecorder()` + `r.ServeHTTP`. Assert status, envelope, and auth failures.
