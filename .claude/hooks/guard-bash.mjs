#!/usr/bin/env node
// PreToolUse (Bash): block commands that destroy data (DBs, caches, brokers, volumes).
// Exit 2 = blocked; Claude is told to ask the user to run it themselves if it's really intended.
// ponytail: regex denylist — catches the common footguns, not every possible spelling. Not a security boundary.
import { readFileSync } from 'node:fs'

const input = JSON.parse(readFileSync(0, 'utf8') || '{}')
const cmd = input.tool_input?.command
if (!cmd) process.exit(0)

const RULES = [
  [/\bprisma\s+migrate\s+reset\b|--force-reset\b|--accept-data-loss\b/, 'Prisma reset / data-loss push wipes the database.'],
  [/\bflyway\b[^\n]*\bclean\b|flyway:clean|flywayClean/, 'Flyway clean drops every object in the schema.'],
  [/\b(typeorm|typeorm-ts-node-\w+)\b[^\n]*schema:drop/, 'TypeORM schema:drop drops the schema.'],
  // golang-migrate is invoked as a bare `migrate` command; `prisma migrate … --name drop-x` must not match
  [/\bgoose\b[^\n]*\breset\b|(^|[;&|(]\s*)migrate\s[^\n]*\sdrop\b/m, 'Migration reset/drop removes all tables.'],
  [/\bdrop\s+(database|schema|table)\b|\btruncate\s+table\b/i, 'DROP/TRUNCATE destroys data.'],
  [/\bTRUNCATE\s+\w/, 'TRUNCATE destroys data.'], // uppercase SQL only — lowercase `truncate -s 0 file.log` is the unix tool
  [/\bdelete\s+from\s+\w+\s*(;|"|'|$)/im, 'DELETE without WHERE removes every row.'],
  [/\b(flushall|flushdb)\b/i, 'FLUSHALL/FLUSHDB wipes Redis.'],
  [/dropDatabase\s*\(|\.drop\s*\(\s*\)/, 'MongoDB drop destroys a database/collection.'],
  [/\bdocker(-|\s+)compose\b[^\n]*\bdown\b[^\n]*(\s-v\b|--volumes)/, 'compose down -v deletes the volumes (local DB data).'],
  [/\bdocker\s+(volume\s+(rm|prune)|system\s+prune)\b/, 'Removes Docker volumes/data.'],
  [/\bkafka-topics(\.sh)?\b[^\n]*--delete\b/, 'Deletes a Kafka topic and its data.'],
  [/\brabbitmqctl\b[^\n]*\b(delete_queue|purge_queue|reset|force_reset)\b|\brabbitmqadmin\b[^\n]*\b(delete|purge)\b/, 'Deletes/purges RabbitMQ queues or node state.'],
]

const hit = RULES.find(([re]) => re.test(cmd))
if (hit) {
  process.stderr.write(`Blocked: ${hit[1]} If this is really intended (e.g. a throwaway local DB), ask the user to run it themselves with \`! <command>\`.\n`)
  process.exit(2)
}
