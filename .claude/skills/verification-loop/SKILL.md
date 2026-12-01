---
name: verification-loop
description: Detect the backend stack (Node/TypeScript via pnpm/npm/yarn, Maven, Gradle, Go) and run its build, type check, lint, tests, vulnerability scan, and diff review, then report what ran, passed, failed, and was not verified. Use after finishing a feature or refactor, before creating a PR, or when quality gates must pass.
license: MIT
metadata:
  origin: ECC
---

# Verification Loop

Run the project's own checks, in order, and report honestly what was and was
not verified. A step that did not run is "not verified", never "pass".

## When to Use

- After completing a feature, fix, or refactor
- Before creating a PR
- When asked whether the work is done

## 1. Detect the Stack

Check the repo root (and each service directory in a monorepo):

| Marker | Stack |
|--------|-------|
| `package.json` + `pnpm-lock.yaml` / `package-lock.json` / `yarn.lock` | Node: use `pnpm` / `npm` / `yarn` respectively |
| `pom.xml` | Maven: prefer `./mvnw` over `mvn` |
| `build.gradle` / `build.gradle.kts` | Gradle: prefer `./gradlew` over `gradle` |
| `go.mod` | Go |

Prefer scripts the project already defines (`package.json` scripts, Makefile,
CI workflow) over the defaults below; CI config is the best source of truth.

## 2. Run Checks

Use `set -o pipefail` when piping output so the tool's exit code is reported,
and trim with `sed -n '1,60p'` (consumes the stream; `head` can SIGPIPE).
If a step fails, fix it before moving on, then rerun from that step.

### Node / TypeScript (NestJS)

`<pm>` = `pnpm`, `npm`, or `yarn` per lockfile. Skip a script that doesn't exist and say so.

```bash
<pm> run build
<pm> exec tsc --noEmit          # npm: npx --no-install tsc --noEmit
<pm> run lint
<pm> test                       # add e2e (e.g. `test:e2e`) if defined and its deps are available
pnpm audit --prod               # npm audit --omit=dev / yarn npm audit
```

### Java: Maven

```bash
./mvnw -q verify                # compile, unit + integration tests, configured checks
```

### Java: Gradle

```bash
./gradlew check                 # compile, test, configured static analysis
```

Testcontainers-based tests need a running Docker daemon; if unavailable, report
those tests as not verified rather than skipping them silently.

### Go

```bash
go build ./...
go vet ./...
golangci-lint run               # if installed / configured (.golangci.yml)
go test -race ./...
govulncheck ./...               # if installed: go install golang.org/x/vuln/cmd/govulncheck@latest
```

## 3. Hygiene Scan (changed files only)

```bash
git diff --name-only HEAD
git diff HEAD | grep -nE '^\+.*(password|secret|api[_-]?key|token)\s*[:=]\s*["'\''][^"'\'' ]{8,}' || true
```

Review the added lines for:
- Hardcoded secrets or credentials
- Leftover debug prints (`console.log`, `System.out.println`, `printStackTrace`, `fmt.Println`, `log.Printf("DEBUG...`) outside intended logging
- Commented-out code, `TODO` added without a ticket
- Disabled/skipped tests (`.skip`, `@Disabled`, `t.Skip`) introduced by this change

## 4. Diff Review

```bash
git status --short
git diff --stat HEAD
```

For each changed file: is the change intended, are errors handled (not
swallowed), are edge cases covered by a test, did any migration get added
alongside the schema change?

## Target Acceptance

If the request needs deployment or target-environment verification, report it
separately from local checks: environment and version, evidence, and the next
permitted step. Local checks, review, or merge do not establish target
acceptance. Do not touch production or make external changes without
authorization. For local-only work, mark it not applicable.

## Report Format

```
VERIFICATION REPORT
Stack: <e.g. NestJS (pnpm) | Spring Boot (Maven) | Go>

Ran:
  build        PASS
  typecheck    PASS
  lint         FAIL  (3 errors in src/orders/orders.service.ts)
  tests        PASS  (142/142)
  vuln scan    PASS
  hygiene      PASS

Failed:
  1. lint: <rule> at <file:line> — <fix or status>

Not verified:
  - e2e tests (no database available)
  - golangci-lint (not installed)
  - target environment (no access)

Overall: READY / NOT READY for PR
```

Only claim READY when every check that applies ran and passed; list anything
skipped under "Not verified" with the reason.

## Related

- Agents: `build-error-resolver`, `java-build-resolver`, `go-build-resolver`, `code-reviewer`, `security-reviewer`
- Skills: `golang-lint`, `golang-testing`, `nestjs-testing`, `springboot-tdd`, `security-review`
