---
paths:
  - "**/*.ts"
  - "**/*.js"
  - "**/*.java"
  - "**/*.kt"
  - "**/*.go"
  - "**/openapi*.{yaml,yml,json}"
---
# API Design (HTTP/REST)

> Deeper guidance & examples: `api-design` skill. The project's existing conventions (envelope, error format, casing, versioning) win over this file.

## Resources & methods
- Plural nouns, kebab-case paths, ids in the path: `GET /api/v1/orders/{orderId}/items`. No verbs (`/getUsers`, `/deleteUser`); a non-CRUD action is a sub-resource: `POST /orders/{id}/cancel`.
- Method semantics: `GET` safe · `PUT` full replace, idempotent · `PATCH` partial · `DELETE` idempotent · `POST` create/command.
- Versioning: URL prefix `/api/v1` (default) or the project's scheme. Breaking change → new version or additive change; never silently change a field's meaning/type.

## Status codes
| Code | When |
|---|---|
| 200 / 201 (+`Location`) / 202 / 204 | ok / created / accepted for async processing / no body |
| 400 | malformed request, structural validation failed |
| 401 | not authenticated (missing/invalid/expired token) |
| 403 | authenticated but not allowed |
| 404 | not found — **also** for resources the caller may not know exist (avoid leaking existence) |
| 409 | conflict: duplicate, version mismatch, invalid state transition |
| 422 | semantically invalid (business validation) — if the project uses it; else 400 |
| 429 | rate limited (+ `Retry-After`) |
| 500 / 502 / 503 / 504 | bug / bad upstream / unavailable / upstream timeout — generic message only |

## Response contract
- One consistent shape across the service. Team default:
  ```json
  { "success": true,  "data": { }, "meta": { "page": 1, "pageSize": 20, "total": 134 } }
  { "success": false, "error": { "code": "ORDER_NOT_FOUND", "message": "Order not found", "details": [ { "field": "email", "issue": "invalid_format" } ], "requestId": "req_8f31" } }
  ```
  If the project uses RFC 9457 `application/problem+json`, keep it — just be consistent.
- `error.code`: stable, UPPER_SNAKE, documented — clients branch on it; `message` is for humans and may change.
- Map errors in **one** place (exception filter / `@RestControllerAdvice` / Gin error middleware), not per controller.
- MUST NOT return ORM entities directly — use response DTOs. MUST NOT return secrets, password hashes, internal flags, other users' PII.
- Request DTO ≠ response DTO when fields differ (ids, timestamps, computed fields, sensitive fields).
- JSON: consistent casing (camelCase default), ISO-8601 UTC timestamps, money as integer minor units or decimal string + currency, ids as strings if they may exceed 2^53.

## Lists
- Every list endpoint MUST be bounded: default page size (e.g. 20) and a max (e.g. 100).
- Offset pagination OK for small/admin data; **cursor/keyset** for large or infinite-scroll data. Order MUST be deterministic (tie-break on id).
- Filtering & sorting: whitelist fields and operators; map API names → columns explicitly. Never pass a client string into `ORDER BY`/field selection.

## Validation
- **Structural** (type, format, length, range, enum, required) at the boundary via the framework's validator (class-validator/Zod, Bean Validation, Gin `binding` tags). Reject unknown fields where the framework allows (prevents mass assignment).
- **Business** (email already used, order cancellable, balance sufficient) in the service — never only in the DTO.
- Message consumers, webhooks, and file imports validate too.

## Idempotency & retries
- Client-retried creates/commands with side effects (payments, orders, transfers) SHOULD accept an `Idempotency-Key` header: store key + request hash + response; replay the stored response on repeat; 409/422 if the same key comes with a different body.
- Or make the operation naturally idempotent (unique business key + upsert / "already done" check).

## Documentation
- OpenAPI is generated from code (Nest Swagger, springdoc, swag) or is the source of truth (contract-first) — keep it in sync in the same change. Document error codes and auth requirements per endpoint.
