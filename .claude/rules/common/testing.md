# Testing

> Adapted from ECC `rules/common/testing.md` (MIT), softened from "80% + TDD mandatory" to risk-based. Language/framework test tooling is in each language/framework rule.

## What MUST have tests
- Business rules with branches (pricing, state transitions, eligibility, limits).
- Authentication & authorization paths, including the **denied** case (other user's resource → 403/404).
- Money, inventory, balances, anything with concurrency or idempotency requirements.
- Data mapping/transformation at boundaries (DTO ↔ domain ↔ persistence, event serialization).
- Every bug fix → a regression test that fails before the fix.

Trivial getters, framework wiring, and pass-through code don't need dedicated tests. Coverage is a signal, not a goal (team target ~80% on domain/service code, not a gate on everything).

## Test layers (backend)
| Layer | Tests | Real or fake? |
|---|---|---|
| Unit | domain logic, services with dependencies faked | fakes/mocks at boundaries only |
| Integration | repositories, queries, migrations, transactions, cache, broker clients | **real** DB/Redis/broker via Testcontainers (or the project's docker-compose) — not H2/sqlite/in-memory fakes for SQL behavior |
| API | routing, validation, authn/authz, status codes, response shape | app in-process (supertest / MockMvc / httptest) |
| E2E | a few critical business flows | deployed-like stack |

## How
- Test **behavior** through public interfaces, not private methods or call counts. Mock only what you don't own or what is slow/non-deterministic (external APIs, clock, random).
- Cover success, failure, and edge cases (empty, max size, duplicates, concurrent calls, unicode, timezone/DST for dates).
- Tests are independent: no order dependency, no shared mutable state, each test creates its own data. Deterministic: inject clock/ids, no `sleep` for synchronization.
- No production data or real credentials in tests/fixtures.
- Arrange–Act–Assert; name tests by behavior: `rejects_transfer_when_balance_insufficient`.
- Fix the implementation, not the test — unless the test is wrong; then say why.
- TDD (`tdd-workflow` skill) is the default for new business logic and bug fixes; not required for spikes or wiring.
