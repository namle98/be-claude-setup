#!/usr/bin/env bash
# Install the BE Claude kit into a project's .claude/ directory.
#   ./install.sh <target-project-dir> <token> [token...]
#   framework: nest | spring | gin                      (one per service; several allowed for monorepos)
#   database:  postgres | mysql | mongo                 (any mix — SQL + NoSQL together is fine)
#   cache/mq:  redis | kafka | rabbitmq
#   data lib:  prisma | typeorm | jpa | mybatis | gorm  (defaults: nest+SQL→prisma, spring+SQL→jpa, gin+SQL→pgx/sqlc)
#   infra:     docker | k8s
#   e.g.   ./install.sh ~/code/order-svc nest postgres mongo redis kafka
# Re-run any time to update: kit files are overwritten, files you added are kept.
set -euo pipefail
KIT="$(cd "$(dirname "$0")" && pwd)/.claude"
TARGET="${1:?usage: install.sh <target-dir> <token...>}"; shift
[[ $# -gt 0 ]] || { echo "need tokens, e.g.: nest postgres redis" >&2; exit 1; }
[[ -d "$TARGET" ]] || { echo "target not found: $TARGET" >&2; exit 1; }

RULES="common backend team"
SKILLS="security-review verification-loop microservices-architect"
AGENTS="planner code-reviewer security-reviewer silent-failure-hunter tdd-guide database-reviewer"
TOKENS=" $* "
want() { [[ "$TOKENS" == *" $1 "* ]]; }

FRAMEWORKS=0; SQL=0
for t in "$@"; do
  case "$t" in
    nest)     FRAMEWORKS=$((FRAMEWORKS+1)); RULES+=" typescript nestjs"; AGENTS+=" typescript-reviewer build-error-resolver"
              SKILLS+=" nestjs nestjs-feature nestjs-data nestjs-testing nestjs-production nestjs-auth" ;;
    spring)   FRAMEWORKS=$((FRAMEWORKS+1)); RULES+=" java springboot"; AGENTS+=" java-reviewer java-build-resolver"
              SKILLS+=" springboot-security springboot-tdd" ;;
    gin)      FRAMEWORKS=$((FRAMEWORKS+1)); RULES+=" golang gin"; AGENTS+=" go-reviewer go-build-resolver"
              SKILLS+=" golang-error-handling golang-context golang-concurrency golang-testing golang-safety golang-lint" ;;
    postgres) SQL=1; RULES+=" postgres"; SKILLS+=" postgres-best-practices postgresql-table-design database-migrations" ;;
    mysql)    SQL=1; RULES+=" mysql";    SKILLS+=" mysql database-migrations" ;;
    mongo)    RULES+=" mongodb"; SKILLS+=" mongodb-schema-design mongodb-query-optimizer mongodb-connection" ;;
    redis)    RULES+=" redis";   SKILLS+=" redis-core redis-connections redis-clustering" ;;
    kafka)    RULES+=" messaging kafka";    SKILLS+=" kafka-patterns" ;;
    rabbitmq) RULES+=" messaging rabbitmq"; SKILLS+=" rabbitmq-patterns" ;;
    prisma)   RULES+=" prisma";  SKILLS+=" prisma-patterns" ;;
    typeorm)  RULES+=" typeorm" ;;
    jpa)      SKILLS+=" jpa-patterns" ;;
    mybatis)  SKILLS+=" mybatis-patterns" ;;
    gorm)     RULES+=" gorm" ;;
    docker)   SKILLS+=" docker-patterns" ;;
    k8s)      SKILLS+=" kubernetes-patterns" ;;
    *) echo "unknown token: $t (see header of install.sh)" >&2; exit 1 ;;
  esac
done
[[ $FRAMEWORKS -gt 0 ]] || echo "!! no framework token (nest | spring | gin) — installing only common + data rules"

# Data-library defaults when SQL is used and none was named (team defaults, rules/team/stack-defaults.md)
if [[ $SQL -eq 1 ]]; then
  want nest   && ! want prisma && ! want typeorm && { RULES+=" prisma"; SKILLS+=" prisma-patterns"; echo "nest + SQL → prisma (pass typeorm to use TypeORM instead)"; }
  want spring && ! want jpa && ! want mybatis && { SKILLS+=" jpa-patterns"; echo "spring + SQL → jpa (pass mybatis to use MyBatis instead)"; }
fi

DEST="$TARGET/.claude"
mkdir -p "$DEST/rules" "$DEST/skills" "$DEST/agents" "$DEST/hooks"
# ponytail: no --delete, so files a project adds inside kit dirs survive; stale kit files must be removed by hand
# cp -R, not rsync: Git Bash (Windows) and minimal Ubuntu images ship without rsync
uniq_words() { tr ' ' '\n' <<<"$1" | sed '/^$/d' | sort -u; }
for r in $(uniq_words "$RULES");  do cp -R "$KIT/rules/$r"  "$DEST/rules/";  done
for s in $(uniq_words "$SKILLS"); do cp -R "$KIT/skills/$s" "$DEST/skills/"; done
for a in $(uniq_words "$AGENTS"); do cp "$KIT/agents/$a.md" "$DEST/agents/"; done
cp "$KIT/hooks/"*.mjs "$DEST/hooks/"
cp "$KIT/THIRD_PARTY_NOTICES.md" "$DEST/" # MIT/Apache: copies must carry the copyright + license notices

if [[ ! -f "$DEST/settings.json" ]]; then
  cp "$(dirname "$KIT")/templates/settings.json" "$DEST/settings.json"
  echo "created .claude/settings.json (guard-files, guard-bash, format-lint, review-gate hooks)"
elif ! grep -q "guard-bash.mjs" "$DEST/settings.json" || ! grep -q "review-gate.mjs" "$DEST/settings.json"; then
  # ponytail: no JSON merge in bash — print the block instead of risking the team's settings
  echo "!! .claude/settings.json exists — merge the \"hooks\" block from templates/settings.json by hand"
fi

if [[ ! -f "$TARGET/CLAUDE.md" ]]; then
  sed "s/{{STACKS}}/$*/" "$(dirname "$KIT")/templates/CLAUDE.project.md" >"$TARGET/CLAUDE.md"
  echo "created CLAUDE.md — fill in the TODOs"
else
  echo "CLAUDE.md exists — compare with templates/CLAUDE.project.md manually"
fi
echo "installed [$*] → $DEST: $(uniq_words "$RULES" | wc -l | tr -d ' ') rule sets, $(uniq_words "$SKILLS" | wc -l | tr -d ' ') skills, $(uniq_words "$AGENTS" | wc -l | tr -d ' ') agents"
