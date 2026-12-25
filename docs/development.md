# Developer onboarding

Start here to hack on CheckCheck. This is the on-ramp: it orients you to the
codebase, gets a dev environment running, and points at the deeper docs for each
topic. It does not restate them. When a section links out, follow the link
before you start working in that area.

## What you are working on

CheckCheck is a collaborative, self-hostable checklist app. It ships as a single
container: a Nuxt web UI backed by a FastAPI REST API. Make lists, check things
off, organise with labels, and share single cards or whole labels. It is
local-first, so the app keeps working offline and syncs back up when the
connection returns, and it installs as a PWA. The root [README.md](../README.md)
has the user-facing pitch and the Docker quickstart.

The backend is Python 3.13 (FastAPI plus SQLModel/SQLAlchemy async and
pydantic-settings). The frontend is Nuxt 4 in SPA mode, run with
[bun](https://bun.sh). Production runs on PostgreSQL; SQLite is a dev-only
convenience on its way out.

## Repository layout

| Path | What lives here |
|---|---|
| [`CheckCheck/backend/`](../CheckCheck/backend/) | The FastAPI server package `checkcheckserver` plus its tests and Alembic migrations. Its [README.md](../CheckCheck/backend/README.md) is the backend setup doc. |
| [`CheckCheck/backend/checkcheckserver/api/`](../CheckCheck/backend/checkcheckserver/api/) | Routers and the access/permission helpers. |
| [`CheckCheck/backend/checkcheckserver/model/`](../CheckCheck/backend/checkcheckserver/model/) | SQLModel table definitions and API DTOs. |
| [`CheckCheck/backend/checkcheckserver/db/`](../CheckCheck/backend/checkcheckserver/db/) | The async engine, CRUD layer, mapper-event hooks, and migrations. |
| [`CheckCheck/frontend/`](../CheckCheck/frontend/) | The Nuxt app. Its [README.md](../CheckCheck/frontend/README.md) covers the stack and conventions. |
| [`CheckCheck/frontend/utils/`](../CheckCheck/frontend/utils/) | Framework-free local-first cores (outbox, delta apply, edit guard, connectivity). |
| [`CheckCheck/frontend/composables/`](../CheckCheck/frontend/composables/) | Nuxt-bound glue over those cores (`useOutbox`, `useSync`). |
| [`CheckCheck/frontend/stores/`](../CheckCheck/frontend/stores/) | Pinia stores, one per domain. |
| [`docs/`](.) | Cross-cutting docs. Start at [README.md](README.md), the documentation map. |
| [`scripts/`](../scripts/) | Repo tooling, currently the config-docs generator. |

The `*.sh` helpers in the repo root are the entry points for everything below
(building the dev env, running the servers, running the tests, building the
image). Read one before you run it; they are short.

## Getting a dev environment running

### One virtualenv

Everything Python runs on the pdm-managed
[`CheckCheck/backend/.venv`](../CheckCheck/backend/): the dev server, the backend
test runners, the E2E suite's backend and the `gen_*.sh` helpers. Bootstrap or
repair it by sourcing [`build_server_dev_env.sh`](../build_server_dev_env.sh)
from the repo root (source it, do not execute it, so the activation sticks in
your shell). The test runners call `CheckCheck/backend/.venv/bin/python`
directly, so they work without activating it.

Older checkouts also had a uv-managed `.venv` in the repo root for pytest. Nothing
uses it any more; delete it.

### The three secrets

A fresh instance needs three settings that have no default, or the server
refuses to start: `SERVER_SESSION_SECRET`, `AUTH_JWT_SECRET` (two long random
strings, 64+ chars, different from each other), and `ADMIN_USER_PW` (the first
admin's password). The convenient place to keep them during development is a
`.env` file next to `checkcheckserver/`. Generate the secrets with
`openssl rand -hex 32`. See [configuration.md](configuration.md) for the full
story.

### Start the servers

The backend and frontend run as two processes. Start the backend first; the
frontend dev server proxies `/api` to it on port 8181.

```bash
./run_dev_backend_server_with_oidc.sh              # dev backend on :8181 (SQLite) + a mock OIDC provider
./run_dev_backend_server_with_oidc_on_postgres.sh  # same, against PostgreSQL
```

Both also boot a local email sink so notification mail has somewhere to go, by
default a Mailpit container with a web inbox on <http://localhost:8025>. Pass
`--mail=file` to keep the SQLite script docker-free; see
[Reading the notification email you just triggered](#reading-the-notification-email-you-just-triggered).

```bash
./run_dev_frontend.sh          # dev frontend on :3000, proxying /api to :8181
./run_dev_frontend.sh --reset  # same, but wipe node_modules and .nuxt first
```

Open <http://localhost:3000>. On plain-HTTP localhost the session cookie is
derived non-Secure automatically from the `http://` `SERVER_PUBLIC_URL` (or the
bind-port fallback), so login works with no extra config. If you override
`SERVER_PUBLIC_URL` to an `https://` value locally, force
`SET_SESSION_COOKIE_SECURE=false` or the browser drops the cookie (see
[configuration.md](configuration.md#public-url-binding-and-the-session-cookie)).

### Prefill the DB with diverse test data

Both backend scripts take `--seed-data`, which fills the database with a diverse,
generated board before the server boots: long and short lists, every colour,
every settings combination, items that are one word / a paragraph / multi-line /
Markdown / emoji, lists you have shared out, lists shared *to* you (including a
still-pending invite), a living group share, a label shared with `user1` that holds
a card of each of you, and public links. Everything "you"
own is owned by the OIDC mock user **`admin`**, so log in as `admin` to see it.

```bash
./run_dev_backend_server_with_oidc.sh --seed-data                    # medium volume (default)
./run_dev_backend_server_with_oidc.sh --seed-data --profile large    # small | medium | large
./run_dev_backend_server_with_oidc_on_postgres.sh --reset --seed-data # fresh Postgres, then seed
./run_dev_backend_server_with_oidc.sh --seed-data --wipe             # regenerate the seed's data
```

Seeding is deterministic (a fixed `--seed`) and idempotent: a re-run without
`--wipe` detects its own data and does nothing, so leaving `--seed-data` on your
usual command is safe. The generator is a standalone, parameterizable helper
([`checkcheckserver/dev/seed_dev_data.py`](../CheckCheck/backend/checkcheckserver/dev/seed_dev_data.py)).
Run it directly for more knobs (`--seed`, `--owned-lists`, `--shared-with-me`,
`--max-items`, …):

```bash
cd CheckCheck/backend
pdm run python -m checkcheckserver.dev.seed_dev_data --help
```

### Reading the notification email you just triggered

Email is off in production defaults, so both backend scripts switch it on and
point it at a local sink. Pick one with `--mail`:

```bash
./run_dev_backend_server_with_oidc.sh                  # mailpit if docker is usable, else file
./run_dev_backend_server_with_oidc.sh --mail=file      # .eml files, no docker
./run_dev_backend_server_with_oidc.sh --mail=console   # messages logged by the server
./run_dev_backend_server_with_oidc.sh --mail=off       # production behaviour: no mail at all
```

| Sink | Where the mail lands | Notes |
|---|---|---|
| `mailpit` | web inbox on <http://localhost:8025> | Default. A `checkcheck-dev-mailpit` container, SMTP on 1025. The only sink that runs the real `smtp` transport, and the only one that shows you rendered HTML, threading and the unsubscribe header the way a mail client does. It also has a REST API (`curl localhost:8025/api/v1/messages`). Messages live in memory: `docker restart checkcheck-dev-mailpit` empties the inbox, and `--reset` on the Postgres script removes the container along with the database. |
| `file` | `dev_mail/` in the repo root | Docker-free fallback, one timestamped `.eml` per message, openable in any mail client. Gitignored. |
| `console` | the backend's own log | Nothing to set up, unreadable HTML, and it competes with the log you are watching. |
| `off` | nowhere | For checking that an instance without mail behaves (the settings dialog drops its email column). |

Alongside the sink, the scripts shorten the two timings that otherwise make a
hand-driven test look broken, and switch on two surfaces that ship off:

| Setting | Dev value | Production default |
|---|---|---|
| `NOTIFY_EMAIL_SUPPRESS_WINDOW_SECONDS` | 5 | 120 |
| `NOTIFY_DISPATCH_TICK_SECONDS` | 5 | 30 |
| `SHARING_PUBLIC_LINK_EMAIL_ENABLED` | true | false |
| `SHARING_INTERNAL_EMAIL_DOMAINS` | `["test.com"]` | empty |
| `NOTIFY_WEBHOOK_ENABLED` | true | false |
| `NOTIFY_WEBHOOK_ALLOW_PRIVATE_IPS` | true | false |

The suppress window is the one to know about: an `immediate` message waits that
long before going out and is **cancelled entirely** if you read the notification
in the app first. That is deliberate (nobody wants mail about what they are
looking at), and at the production default of two minutes it looks exactly like
mail being broken. Every value above is an `${VAR:-default}`, so exporting the
variable before you call the script wins:

```bash
NOTIFY_EMAIL_SUPPRESS_WINDOW_SECONDS=0 ./run_dev_backend_server_with_oidc.sh
MAILPIT_UI_PORT=8026 ./run_dev_backend_server_with_oidc.sh   # if 8025 is taken
```

All five OIDC mock users have addresses (`admin@test.com`, `user1@test.com`, …),
and `NOTIFY_EMAIL_REQUIRE_VERIFIED` is off, so every recipient resolves without
extra setup. Things to trigger, cheapest first:

1. **Avatar menu → Notifications → Send test email.** One click, no second user.
   Rate-limited to once a minute.
2. **Open a public link** in a private window: `public_link_opened` mail to the
   owner. The only multi-party notification you can trigger on your own.
3. **Send a public link by email** from the share modal (this is what
   `SHARING_PUBLIC_LINK_EMAIL_ENABLED` above turns on). Typing an `@test.com`
   address also shows the internal-domain hint.
4. **Share or invite a card** to `user1` for `card_shared` / `card_invited`; add
   `SHARING_REQUIRE_INVITE_ACCEPT=true` for the invite variant.
5. **Set a type to `hourly`** in the dialog, then fire two events, to watch
   coalescing. `daily` is not worth driving by hand: it goes out at 08:00 in the
   user's own time zone.
6. **The webhook channel**, pointing at any listener on this machine.

When something does *not* arrive, the sink is the wrong place to look. Read the
`notification_outbox` table instead: `status`, `attempts`, `next_attempt_at` and
`dedupe_key` are where suppression, coalescing, retries and dead-lettering are
visible, and no inbox can show you those.

## How a request flows

Keep this as a map, not a deep dive. Read the four files in order when you need
the detail:

1. [`main.py`](../CheckCheck/backend/checkcheckserver/main.py) `start()` is the
   entry point: it reads config, configures logging, and launches uvicorn.
2. [`app.py`](../CheckCheck/backend/checkcheckserver/app.py) builds the FastAPI
   container and its lifespan (DB init, migrations, router wiring).
3. [`api/`](../CheckCheck/backend/checkcheckserver/api/) holds the routers. Every
   write goes through a permission-checked endpoint; the single access choke
   point is `_add_user_has_access_query` in
   [`api/access.py`](../CheckCheck/backend/checkcheckserver/api/access.py).
4. [`model/`](../CheckCheck/backend/checkcheckserver/model/) defines the SQLModel
   tables and DTOs, and [`db/`](../CheckCheck/backend/checkcheckserver/db/) holds
   the engine, the CRUD layer, and the mapper-event hooks that stamp `server_seq`
   and `updated_at` (more on those in Gotchas).

## Configuration is generated

Configuration is one pydantic-settings model,
[`config.py`](../CheckCheck/backend/checkcheckserver/config.py), and it is the
single source of truth. Every field can be set through an environment variable, a
`.env` file, or a `config.yml`.

Two files are generated from that model and committed:
[`CONFIG_REFERENCE.md`](CONFIG_REFERENCE.md) and
[`config.example.yml`](../config.example.yml). Never hand-edit them. When you
change a field in `config.py`, regenerate them:

```bash
./gen_config_docs.sh          # rewrite both files
./gen_config_docs.sh --check  # verify they match the model (exit 1 on drift; CI/pre-commit)
```

The generator is [`scripts/gen_config_docs.py`](../scripts/gen_config_docs.py);
it uses psyplus, which is a docs-only dependency (the `docs` group in the backend
`pyproject.toml`), not part of the runtime image. The readable introduction to
configuring an instance is [configuration.md](configuration.md).

## The local-first architecture, briefly

CheckCheck syncs with a DIY delta-sync design: the server is authoritative, each
device keeps a single-integer cursor (`server_seq`) and pulls everything that
changed since it from `GET /api/changes`, and the SSE stream (`GET /api/sync`) is
only a poke that says "pull now". Conflict resolution is per-field
Last-Writer-Wins by server-arrival order. The full client contract is
[SYNC_PROTOCOL.md](SYNC_PROTOCOL.md); read it before touching sync code. What
follows is only enough orientation to find your way around the frontend.

The frontend is layered on purpose, and new offline work should respect the
layers:

- **Framework-free cores** in [`utils/`](../CheckCheck/frontend/utils/): the
  outbox ([`outbox.ts`](../CheckCheck/frontend/utils/outbox.ts)), delta
  application ([`deltaApply.ts`](../CheckCheck/frontend/utils/deltaApply.ts)), the
  focused-field guard
  ([`editGuard.ts`](../CheckCheck/frontend/utils/editGuard.ts)), and connectivity
  ([`connectivity.ts`](../CheckCheck/frontend/utils/connectivity.ts)). These are
  plain modules with plain vitest tests, no Nuxt.
- **Nuxt-bound glue** in [`composables/`](../CheckCheck/frontend/composables/):
  [`useOutbox`](../CheckCheck/frontend/composables/useOutbox.ts) and
  [`useSync`](../CheckCheck/frontend/composables/useSync.ts) wire the cores to the
  running app.
- **Stores** in [`stores/`](../CheckCheck/frontend/stores/) that fork on
  `isLocalFirstEnabled()`
  ([`utils/localFirst.ts`](../CheckCheck/frontend/utils/localFirst.ts)): the
  local-first path optimistically mutates the store and enqueues an op (built in
  [`outboxOps.ts`](../CheckCheck/frontend/utils/outboxOps.ts)); the flag-off path
  stays legacy.

There are **two IndexedDB databases with opposite lifecycles**, and it matters
which is which:

- the **snapshot** (`checkcheck-localfirst`,
  [`snapshotDb.ts`](../CheckCheck/frontend/utils/snapshotDb.ts)) is a disposable
  cache of the board. A schema version bump may drop it.
- the **outbox** (`checkcheck-outbox`,
  [`outboxDb.ts`](../CheckCheck/frontend/utils/outboxDb.ts)) is precious: it holds
  writes the user made offline that have not reached the server. A version bump
  must migrate it, never drop it.

With the flag on, the only trigger that reads the board is the
`changes_available` poke leading to a delta pull; the legacy per-entity SSE
payloads are frozen.

Local-first is the default deploy setting (`NUXT_PUBLIC_LOCAL_FIRST`). Per
browser, `?localFirst=0` is the kill switch; it persists in that browser's
localStorage, so you undo it with `?localFirst=1`, not by removing the param.

## Running the tests

### Backend

From the repo root:

```bash
./run_backend_tests_with_sqlite.sh      # quick, Docker-free
./run_backend_tests_with_postgres.sh    # the run that counts
```

The PostgreSQL run is authoritative; a change is not trusted until it passes
there. Pass a path or `-k` filter to narrow either, for example
`./run_backend_tests_with_sqlite.sh tests/tests_auth.py`. See the
[backend README](../CheckCheck/backend/README.md#tests) for more.

No setup is needed: the test server's config (throwaway secrets, port, log
level) lives in the tracked `CheckCheck/backend/tests/test_defaults.env`. To
change something for yourself, put it in `CheckCheck/backend/tests/.env`
(gitignored), or set it as an environment variable for one run, for example
`LOG_LEVEL=DEBUG ./run_backend_tests_with_sqlite.sh`. The environment wins
over `tests/.env`, which wins over the defaults. CI uses the defaults as they
are.

### End-to-end

E2E uses Playwright: the suite builds the frontend into a static bundle, boots
the real backend on port 8182 serving both the API and the static files, and
drives it.

```bash
./run_e2e_tests.sh            # SQLite (the default)
./run_e2e_tests_postgres.sh  # PostgreSQL (needs Docker)
```

Always invoke Playwright through the wrapper scripts or `bun run test:e2e`, which
resolve the **local** `@playwright/test` CLI. A bare `bunx playwright` can pull a
cached standalone package of a different version and abort at collection ("two
different versions", 0 tests found). The full how-to is
[testing/E2E_TESTING.md](testing/E2E_TESTING.md), and the selector/API reference
for writing tests is
[`tests/e2e/LLM_GUIDE.md`](../CheckCheck/frontend/tests/e2e/LLM_GUIDE.md).

Known-flake caveat: a few DnD/sharing/counts specs fail non-deterministically in
parallel (a different disjoint set each run). Re-run before blaming your change.

## Updating dependencies

### Backend

[`CheckCheck/backend/pyproject.toml`](../CheckCheck/backend/pyproject.toml)
declares the dependencies **loosely**: no version, or a bound only where a
comment next to the entry explains why (for example `fastapi>=0.157`). The exact
versions live in `pdm.lock`, and
[`build_requirement_files.sh`](../build_requirement_files.sh) exports them into
the pinned `requirements.txt` (what the Docker image installs),
`requirements_dev.txt` and `requirements_test.txt`. Never hand-edit the lock or
the requirements files; commit all four together with the `pyproject.toml`
change.

```bash
./build_requirement_files.sh            # after adding/removing a dep: keeps every other pin
./build_requirement_files.sh --upgrade  # update session: newest versions pyproject allows
```

Then install the result into the backend venv (see
[One virtualenv](#one-virtualenv)) and run both backend test suites:

```bash
(cd CheckCheck/backend && PDM_IGNORE_ACTIVE_VENV=1 pdm install -G dev -G test)
./run_backend_tests_with_sqlite.sh && ./run_backend_tests_with_postgres.sh
```

Things to know:

- Use the plain form in feature work. `--upgrade` re-resolves the whole tree and
  belongs in a dedicated update session, not hidden in a feature diff.
- `pdm install --dev` fails with "Requested groups not in lockfile: docs". The
  `docs` group (psyplus) is intentionally not locked; install it by hand with
  `pip` when you need `gen_config_docs.sh`. Use the `-G dev -G test` form above.
- `pdm install` does not remove a package you dropped from `pyproject.toml`;
  `CheckCheck/backend/.venv/bin/python -m pip uninstall` it.
- `cd CheckCheck/backend && pdm outdated` lists what is behind.
- Before lifting a documented upper bound, read the comment next to it and
  check that the reason is gone.

### Frontend

[`CheckCheck/frontend/package.json`](../CheckCheck/frontend/package.json) uses
caret ranges, and `bun.lock` holds the exact versions. A few packages are pinned
exactly (`@formkit/drag-and-drop`, `@nuxt/fonts`, `@nuxt/icon`) and the
`overrides` block forces some transitive versions; check `git log -S` on the
line before moving one of those. `@nuxt/ui` depends on `@nuxt/icon`,
`@nuxt/fonts` and `@nuxtjs/color-mode` itself, but Nuxt loads only the copy we
list in `package.json`, so keep those three inside the ranges the installed
`@nuxt/ui` declares (`jq .dependencies node_modules/@nuxt/ui/package.json`);
otherwise `@nuxt/ui` silently runs on versions it does not support. The same
holds for `vue-router` and Nuxt: Nuxt puts `vue-router` (and `vue`) into Vite's
`resolve.dedupe`, so its own runtime imports resolve to our root copy, not to a
copy bun nests under `nuxt/`. Keep `vue-router` in the range
`jq .dependencies node_modules/nuxt/package.json` shows. Other nested copies
(for example `@nuxt/ui`'s own `@vueuse/core`) are not deduped and are fine.
After an update that changes what is nested, run
`rm -rf node_modules && bun install --frozen-lockfile`: bun can leave a stale
nested folder behind that the lock no longer mentions. The `pathe`
override stays as long as anything still asks for `pathe@^1` (`@vite-pwa/nuxt`
does): without it bun hoists `pathe` 1.x to the top level, and that once broke
module loading when adding `@vite-pwa/nuxt` (1.x lacks `reverseResolveAlias`).
`jsdom` stays on 29.x for now: the unit suite runs on bun, not Node, and jsdom 30
does not work there (every `@vitest-environment jsdom` spec dies at startup with
"'addEventListener' called on an object that is not a valid instance of
EventTarget"; jsdom 30 also requires Node `^24.15`, and bun reports 24.3). Retry
when bun reports a newer Node version. `bun outdated` shows both the newest in-range version ("Update") and the
newest overall ("Latest"). `bun update` moves within the ranges; a major jump
means editing the range in `package.json` and running `bun install`. After any
change run `bun run postinstall`, `bunx vitest run` and the E2E suite
(`./run_e2e_tests.sh`).

### Other places with versions

The Docker base images in the [`Dockerfile`](../Dockerfile) (`oven/bun`,
`python:3.13`) and the action versions in
[`.github/workflows/`](../.github/workflows/) are updated by hand in the same
sessions. The Python minor version is pinned in three places that must agree:
`requires-python` in `pyproject.toml`, the `Dockerfile` base image and the CI
workflow.

## Database migrations

The schema is versioned with Alembic and migrated automatically on server start.
When you change a `table=True` model class under
[`model/`](../CheckCheck/backend/checkcheckserver/model/), generate a migration
from the repo root:

```bash
alembic revision --autogenerate -m "short description of the change"
```

Alembic reads the database URL and models from `checkcheckserver.config`, so the
same configuration drives migrations and the app. The
[backend README](../CheckCheck/backend/README.md#database-migrations-alembic) has
the details.

## The gotchas that cost a debugging session

Each of these bit someone once. They are collected, with more context, in the
archived trap list [archive/DOC_NOTES.md](archive/DOC_NOTES.md); this is the
short version.

- **`Field` in `model/_base_model.py` is pydantic's, not sqlmodel's.** So
  `index=` / `nullable=` / `primary_key=` silently no-op there. Real DB columns
  in that file need `SQLField` (sqlmodel's `Field`).
- **`updated_at` is stamped by a `before_update` mapper event, not column
  `onupdate`.** Reaching for `sa_column_kwargs` to do it instead leaks a callable
  into `json_schema_extra` and breaks OpenAPI and server boot.
- **`server_seq` allocation holds the counter-row lock until commit.** That is
  what makes cursors safe, but it serialises the commit tail and can deadlock
  under Postgres into a retryable 5xx by design. The outbox replays it; do not
  "fix" it.
- **Tombstone the parent only** (checklist / item / label); never hard-delete a
  child in the same session (cascade crash). Generic reads auto-mask
  `deleted_at`.
- **A hard delete leaves no seq trace.** Revoke and label-detach compensate by
  touching a position row so the SSE poke advances. Any new hard-delete path
  needs the same treatment, or offline clients miss the change.
- **Timestamp columns are `NaiveDatetime`, never a bare `datetime`.** Every
  timestamp is stored as naive UTC (`naive_utc_now()` in `model/_base_model.py`).
  Since sqlmodel 0.0.45 a bare `datetime` field becomes its tz-aware
  `UTCDateTime` column (`timestamptz` on Postgres), which rejects naive values on
  the first write and would also show up as a type change in an autogenerated
  migration. Declare new columns as pydantic's `NaiveDatetime` (or
  `Optional[NaiveDatetime]`). Pydantic then also rejects aware values for that
  field, so request bodies that accept client timestamps keep their own models
  and normalise to naive UTC first (see `routes_reminder.py`,
  `routes_checklist_share.py`). Plain response models (`BaseModel`) can keep
  `datetime`.
- **Tests run `create_all`, not migrations.** So model definitions must be
  correct for a fresh Postgres DB on their own: naive-UTC datetimes and FK
  `ondelete=CASCADE` on the model, not only in a migration.
- **`data-testid` attributes are load-bearing** for the E2E suite. Renaming one
  is a breaking change; treat it as an API.

## Contributing

- Branch off `main`.
- Tests must pass on **PostgreSQL** (`./run_backend_tests_with_postgres.sh`), not
  just SQLite.
- If you changed `config.py`, regenerate the config docs (`./gen_config_docs.sh`)
  and commit the result; CI checks for drift with `--check`.
- Keep `data-testid`s stable, and keep the SSE routing fields
  (`target_user_ids`, `target_tokens`) server-side only, since leaking them is a
  cross-user data leak.
- Update [CHANGELOG.md](../CHANGELOG.md) and, when a change needs operator
  action on upgrade, [UPGRADING.md](UPGRADING.md).
- Known rough edges live in [ISSUES.md](ISSUES.md); check it before filing or
  fixing something, and add to it when you find a bug that is out of scope for
  what you are working on.
