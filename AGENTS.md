# AGENTS.md

Project guidelines for AI agents and contributors working on `hinews-cf`.

## Commit conventions

Use [Conventional Commits](https://www.conventionalcommits.org/) for every commit:

```
<type>(optional scope): <short imperative summary>
```

Allowed types:

- `feat` — a new feature
- `fix` — a bug fix
- `chore` — tooling, dependencies, configuration
- `docs` — documentation only
- `refactor` — code change that neither fixes a bug nor adds a feature
- `test` — adding or updating tests
- `style` — formatting, missing semicolons, etc. (no code change)
- `perf` — performance improvement
- `build` — build system or external dependency changes
- `ci` — CI configuration changes

Examples:

```
feat: return hello world greeting
fix: handle missing content-type header
docs: document local development commands
```

Rules:

- Write the summary in the imperative mood, lowercase, without a trailing period.
- Keep the summary short (prefer under 50 characters, max 72).
- Keep the body to one short line (max 72 characters); add it only when needed for context.
- Reference related issues in the footer (for example, `Closes #12`).

## Code style

Write clean, readable JavaScript as an experienced developer would:

- The codebase is TypeScript; keep new files as `.ts` and run `docker-compose run --rm test` (which uses `tsx`) before committing.
- Follow TS best practices: strict settings, avoid `any` (use `unknown` + narrowing), clear types, discriminated unions for states/outcomes, explicit error handling, and lint/typecheck in workflow.
- Use modern ES modules (`import`/`export`) and `const` by default; use `let` only when reassignment is needed.
- Prefer small, single-purpose functions with descriptive names.
- Extract magic values into named constants.
- Add JSDoc to exported functions and non-obvious helpers.
- Avoid dead code, unused parameters, and commented-out code.
- Keep the code self-explanatory; comment only the "why", not the "what".
- Keep the worker stateless and platform-native (Web APIs such as `Request`, `Response`,
  `fetch`).
- Do not add dependencies unless they clearly pay for themselves. Use the built-in
  `fetch` and Web APIs instead of adding HTTP or AI client libraries.

## Testing

- Every behavioral change needs a test.
- After changing source behavior, update the affected tests and run the full suite before committing.
- Run `docker-compose run --rm test` before committing; all tests must pass.
- Run `docker-compose run --rm tools npx tsc --noEmit` (or `make qa`, which also runs
  Prettier, ESLint, and the tests) before committing; the project must typecheck.
- Tests use the built-in `node:test` runner inside the container and live in `test/`.
- Mock remote HTTP (including the Gemini API) in tests; never depend on the network.
- Use the in-memory D1 stand-in (`test/fake-db.ts`) instead of a real database.
- Test behavior and observable output, not implementation details.

## Database

- The schema lives in `migrations/`; add a new numbered migration for every change.
- Never edit a migration that has already been applied.
- `items.url` is unique and writes use `INSERT OR IGNORE`; keep deduplication enforced by
  the database rather than application-side checks. Ingestion also skips articles whose
  URL is already stored.
- Keep SQL in `src/store.ts`; RSS feed parsing belongs in `src/rss.ts` and
  orchestration in `src/ingest.ts`.

## Infrastructure

All local infrastructure runs in Docker on Alpine:

- The `Dockerfile` lives in `docker/`; services are defined in `docker-compose.yml` at
  the repository root.
- `.dockerignore` also stays at the repository root because Docker resolves it against
  the build context. Keep it as the single source of build exclusions, including
  `.env`.
- The image is built from `frolvlad/alpine-glibc:alpine-3.21` (see
  `docker/Dockerfile`), because Wrangler's `workerd` runtime is glibc-linked and cannot
  run on musl-only Alpine.
- Keep `docker-compose.yml` compatible with `docker-compose` v1 (Compose file 3.8).
- Use the standalone `docker-compose` CLI for every command, run from the repository
  root. The equivalent `make` targets are fine too.
- The `app` service serves the worker on port `8787`, applies local D1 migrations, and
  enables `--test-scheduled`.
- Local development uses `wrangler.dev.toml`, which points the D1 binding at the
  local database. All Gemini configuration comes from the repository-root `.env`
  file (do not use `.dev.vars`).
- Deployment applies remote D1 migrations before `wrangler deploy`.
- The production cron trigger (`0 */4 * * *`) runs the ingestion handler every 4
  hours. Local testing uses `/__scheduled`.
- The `test` and `deploy` services run under their own profiles.
- Add new infrastructure as compose services rather than host-level tooling.
- Do not commit `node_modules`, `.wrangler`, `.env`, or other local runtime artifacts.
- Docker is the only supported runtime. Do not add host-level Node, Wrangler, or test
  scripts.
- Raw runtime commands (`npx wrangler`, `npx tsx --test`) live in `docker-compose.yml`.
- Package scripts, if present, must only forward to Compose; never run Wrangler or
  tests on the host.
- All documentation and automation must use Docker commands, never host commands.

## Secrets

- Credentials live only in the repository-root `.env` file, which is ignored by Git
  and Docker.
- Commit `.env.example` with empty values; never commit real credentials.
- Never hardcode secrets in `docker-compose.yml`, source files, or scripts.
- `docker-compose` loads `.env` automatically from the repository root.
- Local worker configuration comes solely from the repository-root `.env` file (do not
  use `.dev.vars`).
- Production secrets are set with `wrangler secret put` and read from `env`.
- AI scoring credentials (`GEMINI_API_KEY` or `OPENROUTER_API_KEY`) are configured via
  env/secrets; never hardcode them.

## Local development

- `docker-compose up -d --build app` — build and start the worker in the background on
  port `8787`; local D1 migrations are applied automatically.
- `docker-compose logs -f app` — follow the worker logs.
- `curl "http://localhost:8787/__scheduled?cron=0+*/4+*+*+*"` — run the cron ingestion
  handler locally.
- `docker-compose down` — stop and remove the containers.
- `docker-compose run --rm test` — run the test suite.
- `docker-compose run --rm tools npx tsc --noEmit` — typecheck the project.
- `docker-compose run --rm deploy` — apply remote migrations and deploy using
  `CLOUDFLARE_API_TOKEN`.

Common tasks are also available as Makefile targets that forward to the Compose commands
above: `make up`, `make down`, `make logs`, `make build`, `make test`,
`make typecheck`, `make qa`, `make re`, and `make deploy`.

## News source and scoring

Ingestion fetches and parses the configured RSS feeds listed in `sites.json` (or
overridden by `FEEDS`). Use RSS/JSON feed parsing libraries rather than hand-rolled
parsing where practical. New items are saved as `new`, scored by the configured AI
provider by title (1-100 for PC users, tech, AI, gamers, and phone enthusiasts, with gaming news weighted higher), then scheduled.

- The index page shows the last sync with the number of items added in that sync,
  for example `Last sync: 13 December 2026 12:02 (10 posts added) - success`. The count is
  stored in the `last_sync_item_count` meta key. If a sync fails, the last sync is
  marked as failed and the index shows `Last sync: <date> - failed`.
- The index page groups stored items into status sections labeled `New`,
  `Scheduled`, and `Published`; each section heading shows the item count,
  and each section lists its items in the usual order.
