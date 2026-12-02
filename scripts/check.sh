#!/usr/bin/env bash
# Kit self-check: rule frontmatter, skill names, dangling skill/agent references, install combos, hook smoke tests.
#   scripts/check.sh
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"; K="$ROOT/.claude"; fail=0
err() { echo "✗ $*"; fail=1; }

# 1. every non-common rule has paths: frontmatter
for f in $(find "$K/rules" -name '*.md' ! -path '*/common/*'); do
  head -3 "$f" | grep -q '^paths:' || err "no paths: frontmatter → ${f#"$ROOT"/}"
done

# 2. every skill has SKILL.md whose name: matches its directory
for d in "$K"/skills/*/; do
  s=$(basename "$d")
  [[ -f "$d/SKILL.md" ]] || { err "skill $s has no SKILL.md"; continue; }
  n=$(sed -n 's/^name: *//p' "$d/SKILL.md" | head -1 | tr -d '"'"'")
  [[ "$n" == "$s" ]] || err "skill dir $s has name: $n"
done

# 3. backticked references to skills/agents must exist (heuristic on kit-style names)
known=" $(ls "$K/skills" | tr '\n' ' ') $(ls "$K/agents" | sed 's/\.md$//' | tr '\n' ' ') "
# (README is excluded: its "Curation decisions" names dropped skills on purpose)
dangling=$(grep -rhoE '`[a-z0-9]+(-[a-z0-9]+)*-(patterns|reviewer|resolver|review|tdd|security|best-practices|table-design|optimizer|connection|connections|core|clustering|architect|loop|guide|hunter|migrations|handling|context|concurrency|testing|safety|lint|feature|data|production|auth|planner)`' \
  "$K/rules" "$K/skills" "$K/agents" 2>/dev/null | tr -d '`' | awk '!seen[$0]++' | grep -vxE 'golangci-lint|flyway-core' |
  while read -r ref; do [[ "$known" == *" $ref "* ]] || echo "$ref"; done)
[[ -z "$dangling" ]] || err "dangling references: $(echo $dangling)"

# 4. install combos
for combo in "nest postgres redis rabbitmq" "nest mysql typeorm kafka" "nest postgres mongo redis kafka" \
             "spring mysql kafka" "spring postgres mybatis rabbitmq redis docker k8s" \
             "gin mongo redis" "gin postgres gorm kafka" "gin postgres mongo rabbitmq"; do
  d=$(mktemp -d)
  out=$("$ROOT/install.sh" "$d" $combo 2>&1) || err "install [$combo] failed: $out"
  rm -rf "$d"
done

# 5. hook smoke tests (exit 2 = blocked)
hook() { printf '%s' "$2" | node "$K/hooks/$1" >/dev/null 2>&1; echo $?; }
[[ $(hook guard-files.mjs '{"tool_input":{"file_path":"/x/.env"}}') == 2 ]] || err "guard-files should block .env"
[[ $(hook guard-files.mjs '{"tool_input":{"file_path":"/x/.env.example"}}') == 0 ]] || err "guard-files should allow .env.example"
[[ $(hook guard-files.mjs '{"tool_input":{"file_path":"/x/go.sum"}}') == 2 ]] || err "guard-files should block go.sum"
for c in 'npx prisma migrate reset' 'psql -c "DROP TABLE users"' 'redis-cli FLUSHALL' 'docker compose down -v' \
         'migrate -path db -database $URL drop -f' './mvnw flyway:clean'; do
  [[ $(hook guard-bash.mjs "{\"tool_input\":{\"command\":$(printf '%s' "$c" | node -e 'process.stdout.write(JSON.stringify(require("fs").readFileSync(0,"utf8")))')}}") == 2 ]] || err "guard-bash should block: $c"
done
for c in 'npx prisma migrate dev --name drop-legacy-col' 'truncate -s 0 app.log' 'docker compose down' 'go test ./...'; do
  [[ $(hook guard-bash.mjs "{\"tool_input\":{\"command\":$(printf '%s' "$c" | node -e 'process.stdout.write(JSON.stringify(require("fs").readFileSync(0,"utf8")))')}}") == 0 ]] || err "guard-bash should allow: $c"
done

# review-gate: build fake transcripts (one JSONL line per assistant tool_use)
t=$(mktemp -d)
use() { printf '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"%s","input":%s}]}}\n' "$1" "$2"; }
big=$(node -e 'process.stdout.write(JSON.stringify("x\n".repeat(20)))')
gate() { printf '{"transcript_path":"%s"%s}' "$1" "${2:-}" | node "$K/hooks/review-gate.mjs" 2>"$t/err" >/dev/null; echo $?; }
use Write "{\"file_path\":\"/p/src/auth/auth.service.ts\",\"content\":$big}" >"$t/a.jsonl"
[[ $(gate "$t/a.jsonl") == 2 ]] && grep -q security-reviewer "$t/err" || err "review-gate should demand code+security review"
{ cat "$t/a.jsonl"; use Agent '{"subagent_type":"code-reviewer","prompt":"x"}'; use Agent '{"subagent_type":"ecc:security-reviewer","prompt":"x"}'; } >"$t/b.jsonl"
[[ $(gate "$t/b.jsonl") == 0 ]] || err "review-gate should pass after reviews"
{ cat "$t/b.jsonl"; use Write "{\"file_path\":\"/p/src/orders/orders.repository.ts\",\"content\":$big}"; } >"$t/c.jsonl"
[[ $(gate "$t/c.jsonl") == 2 ]] && grep -q database-reviewer "$t/err" && ! grep -q security-reviewer "$t/err" || err "review-gate should demand code+database review after new edit"
[[ $(gate "$t/a.jsonl" ',"stop_hook_active":true') == 0 ]] || err "review-gate must not block twice in a row"
use Write "{\"file_path\":\"/p/src/auth/auth.service.spec.ts\",\"content\":$big}" >"$t/d.jsonl"
[[ $(gate "$t/d.jsonl") == 0 ]] || err "review-gate should ignore test-only changes"
use Edit '{"file_path":"/p/src/x.ts","old_string":"a","new_string":"b"}' >"$t/e.jsonl"
[[ $(gate "$t/e.jsonl") == 0 ]] || err "review-gate should ignore trivial diffs"
rm -rf "$t"

[[ $fail -eq 0 ]] && echo "✓ kit checks passed" || { echo "kit checks FAILED"; exit 1; }
