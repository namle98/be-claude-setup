---
paths:
  - "**/*.go"
---
# GORM

> For projects that already use GORM (team default for new Go code is pgx + sqlc, see `gin/`).

- Always `db.WithContext(ctx)` — no query without the request context.
- Check `result.Error` on every call; `errors.Is(err, gorm.ErrRecordNotFound)` → domain `ErrNotFound` (only `First/Take/Last` return it; `Find` returns empty). Check `RowsAffected` for conditional updates/deletes.
- No `AutoMigrate` against shared/prod DBs — versioned migrations (goose / golang-migrate / Atlas).
- N+1: `Preload("Items")` (separate query) or `Joins("Customer")` (belongs-to/has-one) for what the handler needs; never lazy-load in loops.
- `Select("id", "name")` on hot paths; `Limit`/`Offset` or keyset on every list, with `Order`.
- Updates: `Model(&x).Updates(map[string]any{…})`/struct updates skip zero values — use a map or `Select` for fields that may become zero/false. `Save` writes all columns (lost updates). Atomic: `UpdateColumn("stock", gorm.Expr("stock - ?", n))` with `Where("stock >= ?", n)` + `RowsAffected`.
- Global update/delete without `Where` is blocked by default — don't enable `AllowGlobalUpdate`.
- Transactions: `db.WithContext(ctx).Transaction(func(tx *gorm.DB) error { … })` — use `tx` inside, return errors to roll back, no external calls inside. Locks: `Clauses(clause.Locking{Strength: "UPDATE"})`.
- Raw SQL with `?` placeholders only (`Raw("… WHERE id = ?", id)`), never `fmt.Sprintf` into SQL; whitelist `Order` columns.
- Soft delete (`gorm.DeletedAt`) affects every query and unique indexes — only if the domain needs it; `Unscoped()` deliberately.
- Models ≠ API responses.
