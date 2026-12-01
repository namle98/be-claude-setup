# be-setup

This repo *is* a Claude Code kit (rules/skills/agents/hooks for backend projects: NestJS, Spring Boot, Go/Gin + PostgreSQL/MySQL/MongoDB, Redis, Kafka/RabbitMQ), not an app. See README.md for layout and sources.

## When editing the kit
- Vendored skills (listed in `vendor.lock`) are never edited without capturing the change: edit, then regenerate `patches/<dest>.patch` (header of `scripts/sync-vendor.sh`). `sync-vendor.sh` must reproduce `.claude/skills` exactly.
- ECC-derived files (rules marked "Adapted from ECC", ECC skills/agents) are edited in place — they're forks, not vendored.
- Every rule file needs `paths:` frontmatter unless it truly applies to all files (`common/` only). Rules = short MUST/SHOULD; depth goes in skills.
- No overlap: before adding a rule/skill, check README "What's inside" — one home per topic. Cross-references may only name skills/agents/rules that exist in the kit.
- Verify framework/library APIs against official docs or source before writing them (versions in `rules/team/stack-defaults.md`).
- New third-party source → license must be free for commercial use (MIT/Apache/BSD/ISC/CC-BY; CC-BY-SA only as an unmodified separate file; no NC/GPL/no-license) → add it to `.claude/THIRD_PARTY_NOTICES.md`.
- After changes: `./install.sh <scratch-dir> <tokens>` for each touched token, and `scripts/check.sh`.
