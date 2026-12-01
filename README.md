# be-setup — Claude Code kit for Backend

Rules + skills + agents + hooks for **NestJS, Spring Boot, Go/Gin** with **PostgreSQL, MySQL, MongoDB, Redis, Kafka, RabbitMQ**. Curated from ECC, official vendor skills (NestJS, MongoDB, Redis), and high-signal community repos — every source free for commercial use, de-duplicated, errata patched — plus in-house rules. Self-contained: no plugin needed in target projects. Sister kit: `../fe-setup`.

## Use
```bash
./install.sh ~/code/order-svc nest postgres redis rabbitmq
./install.sh ~/code/billing   spring mysql kafka
./install.sh ~/code/catalog   gin postgres mongo redis kafka     # SQL + NoSQL together is fine
```
| Group | Tokens | Notes |
|---|---|---|
| Framework | `nest` `spring` `gin` | several allowed (monorepo) |
| Database | `postgres` `mysql` `mongo` | any mix; each store owns different data (see `backend/architecture.md`) |
| Cache / MQ | `redis` `kafka` `rabbitmq` | `kafka`/`rabbitmq` also install the shared `messaging/` rules |
| Data library | `prisma` `typeorm` `jpa` `mybatis` `gorm` | defaults with SQL: nest→prisma, spring→jpa, gin→pgx+sqlc (in `gin/` rules) |
| Infra | `docker` `k8s` | skills only |

Copies the matching subset into `<project>/.claude/{rules,skills,agents,hooks}`, creates `settings.json` (hooks) and `CLAUDE.md` from `templates/` if missing. Re-run to update. Needs only `bash cp sed tr sort` + Node for hooks — macOS, Ubuntu, Windows via **Git Bash**/WSL.

## How it loads
- **Rules** (`.claude/rules/**`) — `paths:` frontmatter → load only when Claude touches matching files. `common/` (no paths) always loads. Priority on conflict: **Security → Correctness → Project constraints → Maintainability → Performance → Style** (`common/agent-workflow.md`).
- **Skills** — only the description is in context; the body loads when the task matches.
- **Agents** — reviewers/resolvers referenced by rules.
- **Hooks** (Node-only, wired by `templates/settings.json`):
  - `guard-files.mjs` (PreToolUse edit) — blocks `.env*` (not `.env.example`), lockfiles incl. `go.sum`, `node_modules/ vendor/ target/`, generated Go code (`// Code generated … DO NOT EDIT.` — sqlc/protoc/mockgen), and **migrations that already exist on the default branch** (write a new migration instead).
  - `guard-bash.mjs` (PreToolUse Bash) — blocks data-destroying commands: `prisma migrate reset`, `flyway clean`, `DROP/TRUNCATE`, `DELETE` without `WHERE`, `FLUSHALL`, Mongo `drop`, `compose down -v`, topic/queue deletion. Claude asks you to run them with `! cmd` if intended.
  - `format-lint.mjs` (PostToolUse edit) — on the one edited file, with tools the project already has: TS → Biome / oxfmt|Prettier + oxlint/ESLint; Go → gofmt|goimports + `golangci-lint run --fast-only <pkg>`; Java → google-java-format; Kotlin → ktlint. Lint errors go back to Claude. Build/test is left to `verification-loop` (too slow per edit).
  - `review-gate.mjs` (Stop) — Claude can't finish while backend code it edited this session (≥ 10 changed lines, not tests/docs) has no later review: always `code-reviewer`; + `security-reviewer` for auth/guard/controller/handler/middleware/token/upload/webhook/payment paths; + `database-reviewer` for migrations/SQL/repositories/schema/entities. Blocks once per stop (no loops); disable per session with `BE_REVIEW_GATE=off`. Limits: doesn't see edits made via Bash or inside subagents. Policy lives in `common/agent-workflow.md`.
  - If the project already has `.claude/settings.json`, merge the `hooks` block from `templates/settings.json` by hand.

## What's inside
| Layer | Rules | Skills | Agents |
|---|---|---|---|
| Common (always) | `common/` agent-workflow, coding-style, security, testing, git-workflow | `security-review` (BE, OWASP API 2023), `verification-loop` (stack-detecting), `microservices-architect` | `planner code-reviewer security-reviewer silent-failure-hunter tdd-guide database-reviewer` |
| Backend core | `backend/` architecture, api-design, data-access, security, resilience, observability · `team/stack-defaults.md` | — | — |
| NestJS | `typescript/`, `nestjs/` | `nestjs nestjs-feature nestjs-data nestjs-testing nestjs-production nestjs-auth` (official, Nest 12) | `typescript-reviewer build-error-resolver` |
| Spring Boot | `java/`, `springboot/` (spring-boot, flyway) | `springboot-security springboot-tdd` (Boot 4) | `java-reviewer java-build-resolver` |
| Go / Gin | `golang/`, `gin/` | `golang-error-handling -context -concurrency -testing -safety -lint` | `go-reviewer go-build-resolver` |
| Data libs | `prisma/ typeorm/ gorm/` | `prisma-patterns jpa-patterns mybatis-patterns` | |
| PostgreSQL | `postgres/` | `postgres-best-practices postgresql-table-design database-migrations` | |
| MySQL | `mysql/` | `mysql database-migrations` | |
| MongoDB | `mongodb/` | `mongodb-schema-design mongodb-query-optimizer mongodb-connection` (official) | |
| Redis | `redis/` | `redis-core redis-connections redis-clustering` (official) | |
| Kafka | `messaging/ kafka/` | `kafka-patterns` (in-house: Spring Kafka, confluent-kafka-javascript, franz-go) | |
| RabbitMQ | `messaging/ rabbitmq/` | `rabbitmq-patterns` (in-house: Spring AMQP, amqplib/Nest, amqp091-go) | |
| Infra | — | `docker-patterns kubernetes-patterns` | |

Sources per file: `.claude/THIRD_PARTY_NOTICES.md`.

### Curation decisions
Each candidate was read in full and compared; one home per topic.
- **Rules are rewritten for BE**, not copied: ECC `common/` was absolutist for BE ("NEVER mutate" vs JPA/Go, "TDD + 80% mandatory", "rate-limit all endpoints", "cache expensive operations"), had model-selection/TodoWrite filler, and `typescript/` was React-oriented. The user-supplied BE guidelines were tightened into MUST/SHOULD and merged in (OWASP API 2023, outbox, keyset pagination, zero-downtime migrations, polyglot persistence).
- **NestJS:** official `nestjs/agent-skills` (verified on Nest 12.5) beat ECC `nestjs-patterns` (shallow) and Jeffallan `nestjs-expert` (bugs: `reflector.get` ignores class `@Public()`, shared access/refresh secret). Patched: NestJS Observe (hosted APM) demoted to optional — no "link your project" prompts; team default is OpenTelemetry. `nestjs-auth` needs Nest 12.
- **Spring:** ECC skills kept but rewritten for Boot 4 (`@MockitoBean`, `@ServiceConnection`/Testcontainers 2, `oauth2ResourceServer` instead of a hand-rolled JWT filter, SEQUENCE ids for batching). Dropped `springboot-patterns` (restates rules), `java-coding-standards` (half Quarkus), Jeffallan Spring skills (Boot 3, non-compiling code, jjwt 0.11), Confluent Java client (Confluent-Cloud-tilted).
- **Go:** samber subset kept (modern: `wg.Go`, `b.Loop`, `synctest`, golangci v2); dropped ECC golang skills (pre-1.22 loop copies, golangci v1 config, `b.N`), samber library-promoting parts (`oops`, `samber/ro`), `golang-database` (anti-ORM, sqlx-only, no sqlc). No licensed Gin/GORM/sqlc skill worth vendoring → `gin/`, `gorm/` rules in-house (verified vs gin v1.12 source).
- **SQL:** Supabase Postgres rules (generic parts; RLS/`auth.uid` + 4 schema files dropped) + wshobson table design; PlanetScale MySQL (promo stripped, `LOCK=NONE`-with-INSTANT error fixed); ECC migrations (fixed CIC-in-transaction and infinite backfill loop). Dropped ECC postgres/mysql-patterns (thin summaries), PlanetScale Postgres (promo, ops-heavy), Jeffallan DB skills (outdated MySQL advice), wshobson migration (unsafe patterns).
- **Mongo/Redis:** official skills, MCP/Atlas-only ones dropped. ECC `redis-patterns` dropped (Python-only, process-local stampede lock, unqualified Redlock).
- **Kafka/RabbitMQ:** no usable free skill (Confluent = Cloud-specific; community RabbitMQ skills recommend `ha-mode` mirroring removed in 4.0) → in-house.
- **Dropped cross-cutting:** ECC `api-design` (conflicting envelope), `backend-patterns` (Next.js/Supabase), `error-handling` (React/Python), `deployment-patterns` (dup), `tdd-workflow` (React/Playwright) → testing lives in framework skills; `hexagonal-architecture` (contradicts "don't force Clean Architecture").

## Update
| Part | How |
|---|---|
| Vendored skills | `scripts/sync-vendor.sh` (pinned SHAs in `vendor.lock`, re-applies `patches/*.patch`); `--latest` bumps to HEAD — if a patch no longer applies, regenerate it (script header). Review `git diff .claude/skills`. |
| ECC-derived files | Forks of ECC 2.2.3 — compare with `~/.claude/plugins/cache/ecc/ecc/<ver>/` or github.com/affaan-m/ECC and port fixes by hand. |
| Kit check | `scripts/check.sh` — rule frontmatter, skill names, dangling references, install combos, hook smoke tests. |

## Licenses
All bundled third-party material is MIT or Apache-2.0; texts + file mapping in `.claude/THIRD_PARTY_NOTICES.md`, which `install.sh` copies into every project. Keep it there. Adding a source → license must allow commercial use (MIT/Apache/BSD/ISC/CC-BY; no NC, no GPL, no missing license) → add its row + license text.
