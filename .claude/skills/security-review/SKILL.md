---
name: security-review
description: Backend API security review checklist framed by the OWASP API Security Top 10 (2023) — secrets, input validation, SQL/NoSQL injection (TypeScript, Java JPA/JDBC, Go pgx/database/sql, MongoDB), authentication, object- and function-level authorization (IDOR/BOLA), rate limiting, sensitive data exposure, file upload, SSRF, and dependency audit. Use when adding endpoints, auth, user input handling, secrets, file uploads, outbound HTTP calls, or payment and other sensitive features in NestJS, Spring Boot, or Go services.
metadata:
  origin: ECC
---

# Security Review (Backend APIs)

Checklist for server-side code. Every finding should name the OWASP API risk it
maps to, the file/line, and a concrete fix.

## When to Activate

- New or changed API endpoints, auth, or permission logic
- Handling user input, file uploads, or webhooks
- Building queries from request data (SQL, JPQL, Mongo filters)
- Calling URLs that users can influence
- Working with secrets, PII, payments
- Adding or upgrading dependencies

## OWASP API Security Top 10 (2023) Map

| Risk | Look for | Section |
|------|----------|---------|
| API1 Broken Object Level Authorization | `findById(req.params.id)` without owner/tenant check | 4 |
| API2 Broken Authentication | Weak token validation, no lockout, long-lived tokens | 4 |
| API3 Broken Object Property Level Authorization | Mass assignment, returning whole entities | 2, 6 |
| API4 Unrestricted Resource Consumption | No rate limit, unbounded `limit`, huge uploads | 5, 7 |
| API5 Broken Function Level Authorization | Admin routes guarded only by "hidden" URLs | 4 |
| API6 Unrestricted Access to Sensitive Business Flows | Signup/checkout/OTP abuse by bots | 5 |
| API7 Server Side Request Forgery | Fetching user-supplied URLs | 8 |
| API8 Security Misconfiguration | Debug endpoints, open actuator, permissive CORS, verbose errors | 6, 10 |
| API9 Improper Inventory Management | Old API versions still live, undocumented endpoints | 10 |
| API10 Unsafe Consumption of APIs | Trusting third-party responses/webhooks unvalidated | 2, 8 |

## 1. Secrets Management

```typescript
// FAIL
const apiKey = 'sk-live-xxxxx';

// PASS: from env/secret manager, validated at boot (fail fast)
const apiKey = config.getOrThrow<string>('PAYMENT_API_KEY');
```

- [ ] No secrets in source, tests, Dockerfiles, compose files, or git history (`gitleaks`/`trufflehog` in CI)
- [ ] Secrets injected at runtime (K8s Secret via External Secrets/Vault, cloud secret manager)
- [ ] Config validated at startup (Nest `@nestjs/config` schema, Spring `@ConfigurationProperties` + `@Validated`, Go explicit check)
- [ ] Separate credentials per environment; rotation possible without redeploy
- [ ] DB users least-privilege (app user cannot `DROP`/`ALTER`; migrations use a separate role)

## 2. Input Validation (API3, API10)

Validate at the trust boundary with an allowlist schema; reject unknown fields.

```typescript
// NestJS: global pipe; whitelist strips unknown props, forbidNonWhitelisted rejects them
app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
```

```java
// Spring: Bean Validation on a dedicated request record, never the JPA entity
public record CreateUserRequest(@Email @NotBlank String email,
                                @Size(min = 1, max = 100) String name) {}

@PostMapping("/users")
UserResponse create(@Valid @RequestBody CreateUserRequest req) { ... }
```

```go
// Go: reject unknown fields and bound the body
r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
dec := json.NewDecoder(r.Body)
dec.DisallowUnknownFields()
if err := dec.Decode(&req); err != nil { /* 400 */ }
// Gin: binding tags + c.ShouldBindJSON(&req)
```

- [ ] Request DTOs separate from persistence entities (prevents mass assignment of `role`, `ownerId`, `balance`)
- [ ] Bounds on strings, arrays, page size (`limit <= 100`), numeric ranges
- [ ] Body size limits configured
- [ ] Third-party API responses and webhook payloads validated too; webhook signatures verified (HMAC, constant-time compare)
- [ ] Validation errors return 400 without echoing internals

## 3. Injection

Values go in bind parameters, never in the query string. Identifiers (sort
column, table) come from an allowlist map, never from the request directly.

<!-- Do not write a literal dollar-sign-N placeholder anywhere in this file.
     Invoking this skill with arguments substitutes it away, and the examples
     then render as concatenated SQL. Use "?" / named params in examples. -->

**TypeScript (Prisma / TypeORM / pg)**
```typescript
// FAIL
await prisma.$queryRawUnsafe(`SELECT * FROM users WHERE email = '${email}'`);
await repo.query(`SELECT * FROM users WHERE email = '${email}'`);

// PASS: tagged template binds values
await prisma.$queryRaw`SELECT * FROM users WHERE email = ${email}`;
// TypeORM query builder with named params
await repo.createQueryBuilder('u').where('u.email = :email', { email }).getOne();
```

**Java (JPA / JDBC)**
```java
// FAIL: JPQL/SQL concatenation is still injection
em.createQuery("SELECT u FROM User u WHERE u.email = '" + email + "'");

// PASS
em.createQuery("SELECT u FROM User u WHERE u.email = :email", User.class)
  .setParameter("email", email);
jdbcClient.sql("SELECT * FROM users WHERE email = ?").param(email).query(User.class).optional();
// Spring Data derived queries / @Query with :params are safe
```

**Go (pgx / database/sql)**
```go
// FAIL
db.QueryContext(ctx, "SELECT id FROM users WHERE email = '"+email+"'")
db.QueryContext(ctx, fmt.Sprintf("... ORDER BY %s", r.URL.Query().Get("sort")))

// PASS: database/sql with MySQL "?" placeholders (Postgres drivers use numbered placeholders)
db.QueryRowContext(ctx, "SELECT id FROM users WHERE email = ?", email)
// pgx named args
pool.QueryRow(ctx, "SELECT id FROM users WHERE email = @email", pgx.NamedArgs{"email": email})
// sqlc-generated queries are parameterized by construction

// Dynamic sort: allowlist
cols := map[string]string{"created": "created_at", "name": "name"}
col, ok := cols[sort]; if !ok { col = "created_at" }
```

**MongoDB (operator injection)**
```typescript
// FAIL: body {"email": {"$ne": null}} matches the first user
await users.findOne({ email: req.body.email, password: req.body.password });

// PASS: force scalar types before building the filter
const email = z.string().email().parse(req.body.email);
await users.findOne({ email: { $eq: email } });
```
Also reject keys starting with `$` or containing `.` in user-supplied objects,
and never pass user input to `$where`, `$function`, or `$accumulator`.

- [ ] No string-built SQL/JPQL/HQL; `$queryRawUnsafe` / native queries reviewed line by line
- [ ] Dynamic identifiers via allowlist
- [ ] Mongo filters built from typed scalars; no raw request objects as filters
- [ ] No shell execution with user input (`exec.Command("sh", "-c", ...)`, `Runtime.exec(String)`, `child_process.exec`)

## 4. Authentication and Authorization (API1, API2, API5)

**Object-level (IDOR/BOLA)**: scope every lookup by the caller, not just by id.

```typescript
// FAIL: any authenticated user can read any order
const order = await prisma.order.findUnique({ where: { id } });

// PASS: ownership in the query; 404 (not 403) to avoid leaking existence
const order = await prisma.order.findFirst({ where: { id, userId: user.id } });
if (!order) throw new NotFoundException();
```
```java
Order order = orders.findByIdAndOwnerId(id, currentUser.id())
    .orElseThrow(NotFoundException::new);
```
```go
// sqlc query: ... WHERE id = @id AND user_id = @user_id
order, err := q.GetOrderForUser(ctx, store.GetOrderForUserParams{ID: id, UserID: userID})
```

- [ ] Every handler that takes an id checks ownership/tenant in the query
- [ ] Function-level: deny by default (global guard / `anyRequest().authenticated()`), admin routes require explicit role
- [ ] Tokens: verify signature with pinned algorithm, `exp`, `iss`, `aud`; reject `alg: none`; short access-token TTL; refresh tokens rotated and revocable
- [ ] Passwords hashed with Argon2id or bcrypt; constant-time comparison; login/OTP endpoints rate-limited with lockout/backoff
- [ ] Cookie sessions (if used): `HttpOnly; Secure; SameSite`, plus CSRF protection on state-changing routes
- [ ] Service-to-service calls authenticated (mTLS or signed tokens), not trusted by network location
- [ ] Authorization tests: user A cannot read/modify user B's resources

Stack detail: `nestjs-auth`, `springboot-security`.

## 5. Rate Limiting and Resource Consumption (API4, API6)

- [ ] Per-user and per-IP limits on all public endpoints; stricter on login, signup, OTP, password reset, search, export
- [ ] Limits backed by shared state (Redis) when running multiple replicas
- [ ] Pagination enforced with max page size; no unbounded `findAll`
- [ ] Timeouts on DB queries (`statement_timeout`), outbound HTTP, and request handling
- [ ] Business-flow abuse considered: idempotency keys on payments, per-account quotas, bot protection on signup/checkout
- [ ] Return `429` with `Retry-After`

NestJS: `@nestjs/throttler` with Redis storage. Spring: Bucket4j or gateway limits. Go: `golang.org/x/time/rate` per key, or Redis-based limiter.

## 6. Sensitive Data Exposure (API3, API8)

```typescript
// FAIL: leaks passwordHash, internal flags
return this.prisma.user.findUniqueOrThrow({ where: { id } });

// PASS: explicit response DTO
const u = await this.prisma.user.findUniqueOrThrow({ where: { id } });
return { id: u.id, name: u.name, email: u.email };
```

- [ ] Responses mapped to DTOs; never serialize entities directly
- [ ] No passwords, tokens, full card numbers, or secrets in logs; structured logs with redaction
- [ ] Errors: generic message + correlation id to client; stack traces only in server logs
- [ ] PII encrypted at rest where required; TLS everywhere including DB connections
- [ ] Spring Actuator: only `health`/`info` exposed publicly; Go `pprof` and Nest debug routes not on the public port

## 7. File Upload

- [ ] Size limit enforced by the server/framework before buffering (multer `limits`, `spring.servlet.multipart.max-file-size`, `http.MaxBytesReader`)
- [ ] Type detected from content (magic bytes), not client `Content-Type` or extension alone
- [ ] Stored outside the web root under a generated name; user filename never used as a path (path traversal)
- [ ] Stored in object storage with private ACL; served via short-lived signed URLs
- [ ] Archives: limit entry count and total uncompressed size (zip bombs), reject `../` entries
- [ ] Malware scanning when files are shared with other users

## 8. SSRF (API7, API10)

Any outbound request whose URL, host, or redirect target a user influences
(webhooks, URL previews, image fetch, import-from-URL).

- [ ] Allowlist of schemes (`https`) and hosts where possible
- [ ] Resolve DNS and reject private, loopback, link-local (`169.254.169.254` cloud metadata), and IPv6 equivalents; re-check on each redirect or disable redirects
- [ ] Pin the resolved IP for the connection (prevents DNS rebinding) — e.g. custom `DialContext` in Go
- [ ] Timeouts and response size caps on outbound calls
- [ ] Egress network policy restricting what the service can reach

## 9. Dependency and Supply Chain

```bash
pnpm audit --prod                       # or npm audit --omit=dev
./mvnw org.owasp:dependency-check-maven:check   # Gradle: dependencyCheckAnalyze
govulncheck ./...                       # reports only vulnerabilities your code reaches
```

- [ ] Lockfiles committed; CI installs with `pnpm install --frozen-lockfile` / `npm ci`
- [ ] Dependabot or Renovate enabled; audit runs in CI and fails on high/critical
- [ ] Base images pinned and scanned (Trivy/Grype)
- [ ] New dependencies reviewed for maintenance status and install scripts

## 10. Configuration and Inventory (API8, API9)

- [ ] CORS: explicit origin allowlist; never `*` with credentials
- [ ] Security headers on API responses where relevant (`Strict-Transport-Security`, `X-Content-Type-Options: nosniff`)
- [ ] Debug mode, stack traces, Swagger UI disabled or protected in production
- [ ] Old API versions have an owner and a sunset date; OpenAPI spec matches what is deployed
- [ ] Containers run as non-root (see `docker-patterns`, `kubernetes-patterns`)

## Security Tests

Write tests for the negative paths, not just the happy path:

- unauthenticated request → 401
- authenticated user B requesting user A's resource → 404/403
- non-admin calling admin endpoint → 403
- unknown/extra fields (`role: "admin"`) → rejected or ignored
- oversized body / page size → 400/413
- burst beyond limit → 429

Stack detail: `nestjs-testing`, `springboot-tdd`, `golang-testing`.

## Pre-Deployment Checklist

- [ ] Secrets: none in code/images; runtime injection; least-privilege DB users
- [ ] Input: schema validation, unknown fields rejected, size limits
- [ ] Injection: parameterized SQL/JPQL, typed Mongo filters, no shell with input
- [ ] AuthZ: object-level ownership checks on every id; deny-by-default routes
- [ ] AuthN: token validation complete; login rate-limited
- [ ] Resource limits: rate limits, max page size, timeouts
- [ ] Data exposure: DTOs, redacted logs, generic errors
- [ ] Uploads and SSRF: validated per sections 7-8
- [ ] Dependencies: audit clean (pnpm audit / dependency-check / govulncheck)
- [ ] Config: CORS allowlist, actuator/pprof/Swagger locked down, HTTPS only

## Related

- Skills: `springboot-security`, `nestjs-auth`, `golang-safety`, `postgres-best-practices`, `mongodb-connection`
- Agents: `security-reviewer`, `code-reviewer`, `silent-failure-hunter`
- Infra companion: [cloud-infrastructure-security.md](cloud-infrastructure-security.md)
- [OWASP API Security Top 10 (2023)](https://owasp.org/API-Security/editions/2023/en/0x11-t10/)
- [OWASP Cheat Sheet Series](https://cheatsheetseries.owasp.org/)
