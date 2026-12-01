# Security (baseline)

> Adapted from ECC `rules/common/security.md` (MIT). Backend specifics (authz, IDOR, SSRF, uploads…) are in `backend/security.md`.

- MUST NOT hardcode secrets (passwords, API keys, tokens, private keys, connection strings with credentials) in code, tests, fixtures, Dockerfiles, or CI files. Read them from env/secret manager; fail fast at startup if a required one is missing.
- MUST NOT commit `.env`, credentials, keystores, private keys, dumps of production data. Update `.env.example` with the variable *name* only.
- MUST treat every external input as untrusted: HTTP bodies/params/headers, message payloads, files, webhook calls, responses from other services.
- MUST use parameterized queries / the ORM's binding — never concatenate input into SQL, NoSQL filters, shell commands, file paths, or templates.
- MUST NOT log or return secrets, tokens, passwords, full card numbers, or unnecessary PII. Redact in logs.
- MUST NOT expose stack traces, SQL errors, internal hostnames, or library versions to clients.
- Authentication (who) and authorization (allowed to do *this* on *this resource*) are separate checks; both happen server-side.
- Least privilege: DB users, cloud roles, service tokens get only the permissions they need.
- No home-made crypto. Use vetted libraries and current algorithms (Argon2id/bcrypt for passwords, AES-GCM / libsodium for encryption, CSPRNG for tokens).
- New dependency → check it is maintained and has no known critical CVE; pin via the lockfile.

## If you find a vulnerability
1. Stop and tell the user (what, where, impact).
2. Fix CRITICAL issues before continuing the task, or get explicit approval to defer.
3. Exposed secret → it must be rotated; removing it from code is not enough.
4. Check for the same pattern elsewhere in the codebase. Use the `security-reviewer` agent for a full pass.
