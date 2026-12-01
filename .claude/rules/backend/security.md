---
paths:
  - "**/*.ts"
  - "**/*.js"
  - "**/*.java"
  - "**/*.kt"
  - "**/*.go"
---
# Backend Security

> Extends `common/security.md`. Full audit checklist: `security-review` skill; reviewer: `security-reviewer` agent. Based on OWASP API Security Top 10 (2023).

## Authentication
- Use the framework's mechanism (Passport/`@nestjs/jwt` guards, Spring Security resource server, Gin middleware with a vetted JWT lib). No hand-rolled token parsing.
- JWT: verify signature with an explicit allowed algorithm list (reject `none`, don't let the header choose), and check `exp`, `nbf`, `iss`, `aud`. Short-lived access tokens; refresh tokens rotated, stored hashed server-side, revocable.
- Passwords: Argon2id (preferred) or bcrypt (cost ≥ 10; note bcrypt's 72-byte input limit). Never MD5/SHA-x/unsalted.
- Login, OTP, password reset, and other credential endpoints MUST be rate-limited / lockout-protected and return uniform messages (no user enumeration).
- Session cookies: `HttpOnly`, `Secure`, `SameSite=Lax|Strict`; cookie-based auth needs CSRF protection on state-changing requests.

## Authorization (the #1 API vulnerability)
- MUST check authorization server-side on **every** request, for **the specific resource**, not just "has a valid token".
- **BOLA/IDOR:** loading by id from the client → verify ownership/tenant/permission. Prefer scoping the query itself: `findByIdAndOwnerId(id, currentUser.id)` / `WHERE id = $1 AND tenant_id = $2`. Not owner → 404 (or 403 per project convention).
- **Function-level:** admin/internal endpoints guarded by role/permission checks (guards, `@PreAuthorize`, middleware), deny by default.
- **Property-level / mass assignment:** bind requests to DTOs with explicit allowed fields; never bind directly to entities. Clients can't set `role`, `ownerId`, `status`, `price`, `isVerified`… unless that endpoint is meant to.
- Roles/tenant/user id come from the verified token/session, never from request body/query.
- Multi-tenant: tenant filter on every query (consider DB-level enforcement — PG RLS, Hibernate filter, Prisma extension).

## Input & injection
- SQL/NoSQL: parameterized only. Mongo: reject objects where strings are expected (operator injection like `{"$ne": null}`); validate types before building filters.
- Never pass input to shell (`exec`, `Runtime.exec`, `os/exec` with `sh -c`), `eval`, template engines, or deserializers of arbitrary types (Java native serialization, YAML unsafe load, `TypeNameHandling`).
- File paths: resolve and verify the result stays inside the allowed base directory.
- **Uploads:** limit size, check type by content (magic bytes) not extension, random server-side filename, store outside web root/in object storage, scan if required, serve with `Content-Disposition: attachment` when appropriate.
- **SSRF:** outbound requests to user-supplied URLs → allowlist hosts/schemes, block private/link-local/metadata ranges (`169.254.169.254`, `10/8`, `127/8`…) after DNS resolution, disable redirects or re-validate them.
- **XSS** (APIs returning HTML/emails/PDF): escape with the template engine; set `Content-Type` correctly; JSON APIs never reflect input as HTML.

## Resource consumption
- Request body size limits, pagination maximums, timeouts on all I/O, limits on batch sizes/array lengths/upload sizes, and complexity limits for GraphQL.
- Rate limiting on auth endpoints, expensive operations, and public APIs (gateway or app-level; atomic counter — see `redis/` rules).

## Transport & headers
- CORS: explicit origin allowlist per environment; never `*` with credentials. Don't reflect arbitrary `Origin`.
- Security headers via helmet / Spring Security defaults / middleware (HSTS in prod, `X-Content-Type-Options: nosniff`).
- TLS for all external traffic; verify certificates on outbound calls (never disable verification).

## Data exposure & logging
- Responses: DTO allowlist; never password hashes, tokens, secrets, internal ids/flags not meant for the client.
- Logs: redact `authorization`, `cookie`, `password`, `token`, `secret`, card/ID numbers; don't log full request/response bodies by default.
- Audit log for security-relevant actions (login, permission change, money movement, data export): who, what, when, from where.

## Dependencies & config
- Run the ecosystem audit in CI (`npm audit`/`pnpm audit`, OWASP dependency-check / `mvn org.owasp:dependency-check-maven:check`, `govulncheck ./...`).
- Debug endpoints, actuator, Swagger UI, profilers: disabled or protected in production.
