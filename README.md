# CheckCheck

[![tests](https://github.com/motey/checkcheck/actions/workflows/tests.yml/badge.svg?branch=main)](https://github.com/motey/checkcheck/actions/workflows/tests.yml?query=branch%3Amain)
[![tests passing](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/motey/checkcheck/badges/tests.json)](https://github.com/motey/checkcheck/actions/workflows/tests.yml?query=branch%3Amain)
[![release](https://img.shields.io/github/v/release/motey/checkcheck?include_prereleases&sort=semver)](https://github.com/motey/checkcheck/releases)
[![Docker image](https://img.shields.io/docker/pulls/motey/checkcheck?logo=docker&label=docker%20pulls)](https://hub.docker.com/r/motey/checkcheck)
[![license](https://img.shields.io/github/license/motey/checkcheck)](LICENSE)

A collaborative, self-hostable, offline-capable checklist app, inspired by Google Keep.

> Not affiliated with, endorsed by, or sponsored by Google. Google Keep is a trademark of Google LLC.

Think of CheckCheck as a shared home for all your lists: the shopping list your
family keeps updating together, the packing list you and your friends check
off while planning a holiday, or the to-dos for a move that everyone chips
in on. Everyone sees the same up-to-date list on their own device, online or
offline.

It ships as a single container: a web UI backed by a REST API. Make lists, check things off,
organise with labels, and share single cards or whole labels with other people. Because it
is local-first, the app keeps working while you are offline and syncs back up when the
connection returns, and it installs as a PWA.

**Status: stable (1.x).** The feature set I set out to build is in place, and I run it
for my own lists. From here on, breaking changes and database migrations are
announced in the [changelog](CHANGELOG.md) and the
[upgrade notes](docs/UPGRADING.md). It is still a hobby project with a single
maintainer, so read [Limitations](#limitations) before you rely on it.

![Screenshot](docs/screenshots/desktopDarkLightMix.png)

See more in the [screenshot gallery](docs/screenshots.md).

## Features

- **Checklists.** Make lists and check things off.
- **Headings**. Divide a list into sections that can be collapsed, moved and checked
  off as a whole.
- **Subitems**. Indent items below another one, by dragging the handle to the right or
  in the item's menu. Ticking or moving an item takes its subitems along.
- **Drag and Drop**. Sort your cards and the items by drag and drop.
- **Card actions.** Duplicate a card for a recurring list, move the checked
  items to a new card, check or uncheck all items, sort items by name, remove
  duplicate items, copy a list as text, or paste a list to add each line as an
  item. All of them also work offline.
- **Markdown notes**. Card notes support Markdown, and a card can hold just a
  note. Notes can be copied to the clipboard as formatted text or as Markdown.
- **Images.** Put photos on a card: from the camera or gallery on a phone, or by file
  dialog, drag and drop or paste on a computer. One image becomes the cover of the card,
  several a gallery. This works offline too, the upload follows later.
- **Labels.** Organise cards with labels. A label can be shared, and all cards in it
  with it.
- **Sharing.** Share single cards or whole labels with people or groups. View, check
  and edit rights decide what each of them can do.
- **Real-time collaboration.** Shared cards update live across devices as
  people edit them.
- **Public share links.** Publish a card to a link (optionally
  passphrase-protected). Viewers need no account. The owner can also mail such a
  link straight to someone without an account.
- **Email notifications.** Optional and off until an admin configures a mail
  server. Each user chooses per notification type whether to get a mail
  immediately, in an hourly or daily digest, or not at all. A per-user webhook
  can carry the same events into your own tooling.
- **Device notifications.** Push notifications to phones and desktops via Web
  Push. Deliberately conservative: nothing is sent until a user enables push
  on a device and grants the browser permission, and even then only for the
  notification types they switch on. Lock-screen content stays minimal by
  default, and no admin setup is needed (the instance generates its own
  VAPID keys).
- **Offline-capable.** Local-first, so it keeps working while you are offline
  and syncs back up when the connection returns.
- **Installable PWA.** Add it to your device like a native app. See
  [docs/pwa-install.md](docs/pwa-install.md).
- **SSO / OpenID Connect.** Bring your own identity provider (Authentik,
  Keycloak, …).
- **Light & dark themes.** Follows your system, or pick one.
- **Self-hostable.** Ships as a single container: a web UI backed by a REST API.

## Run it (Docker)

The published image is [`motey/checkcheck`](https://hub.docker.com/r/motey/checkcheck).
It runs against PostgreSQL and needs three secrets from you: two long random
strings and the first admin password. Save this as `docker-compose.yml`:

```yaml
services:
  checkcheck:
    image: motey/checkcheck:latest
    restart: unless-stopped
    ports:
      - "8181:8181"
    depends_on:
      - db
    environment:
      SERVER_SESSION_SECRET: "replace-with-64+-random-chars"
      AUTH_JWT_SECRET: "replace-with-a-different-64+-random-string"
      ADMIN_USER_PW: "pick-a-strong-password"
      SQL_DATABASE_URL: "postgresql+asyncpg://checkcheck:secret@db:5432/checkcheck"
      SERVER_PUBLIC_URL: "http://localhost:8181"   # plain-HTTP localhost; see below
    volumes:
      - checkcheck-images:/data/images

  db:
    image: postgres:16
    restart: unless-stopped
    environment:
      POSTGRES_USER: checkcheck
      POSTGRES_PASSWORD: secret
      POSTGRES_DB: checkcheck
    volumes:
      - checkcheck-db:/var/lib/postgresql/data

volumes:
  checkcheck-db:
  checkcheck-images:
```

Fill in the two secrets (`openssl rand -hex 32` gives you one each), run
`docker compose up -d`, then open <http://localhost:8181> and log in as `admin`
with the password you set.

The `checkcheck-images` volume holds the images users put on cards. Without a volume at
`/data/images` the app runs, but images stay switched off.

`SERVER_PUBLIC_URL` is the external URL users reach the app on. Here it is
plain-HTTP localhost, which makes the session cookie non-Secure automatically so
login works. Behind an HTTPS reverse proxy, set it to your real URL
(`SERVER_PUBLIC_URL=https://your.domain`): the cookie then becomes Secure on its
own. See [docs/deployment.md](docs/deployment.md) for the production setup and
reverse proxy notes.

CheckCheck ships as the app itself: HTTPS termination, single sign-on, and
scheduled backups are not built in. For a complete, opinionated production
setup with all the trimmings (Traefik for TLS, Keycloak for OIDC login,
backup containers for PostgreSQL), see
[docs/production-stack.md](docs/production-stack.md).

## Configuration

Every setting can come from an environment variable or a mounted `config.yml`
(env wins). Two documents cover it:

- [docs/configuration.md](docs/configuration.md) is the readable introduction:
  the handful of things you must set and the common scenarios.
- [docs/CONFIG_REFERENCE.md](docs/CONFIG_REFERENCE.md) is the exhaustive,
  generated reference for every field, and [config.example.yml](config.example.yml)
  is a fillable template.

## Limitations

CheckCheck has a deliberately narrow scope. Know these before deploying:

- **Not built for a large user base.** It targets personal use and small,
  trusted groups, running on PostgreSQL (see [docs/deployment.md](docs/deployment.md)).
- **User management is delegated to an identity provider.** Onboarding through
  an external OpenID Connect provider (Authentik, Keycloak, and so on) is the
  intended way to manage accounts. A single admin is bootstrapped from config,
  and optional self-registration exists (off by default). A built-in local
  user-management UI is not a goal right now but may come later.
- **No email verification for self-registration.** So it is off by default;
  enable it only on a trusted network or behind other anti-abuse controls, or
  use OIDC instead.
- **Some features require connectivity by design.** Sharing cards and labels,
  invitations, notifications, and creating, renaming, reordering and deleting labels
  do not work offline and queue nothing while disconnected. Putting a label on a card
  or taking it off works offline.
- **The offline snapshot is stored unencrypted on the device.** Treat shared or
  public machines accordingly.
- **Bugs still happen.** There are backend, frontend and end-to-end test
  suites, but the app has one maintainer and a small number of real-world
  users so far. Read [docs/UPGRADING.md](docs/UPGRADING.md) before upgrading
  and keep backups.
- **LLMs.** For finishing the project I made heavy usage of Claude code. The core, base design and first prototypes are handwritten. Later stuff is mostly LLM generated. Do whatever you want with this information.

> [!IMPORTANT]  
> CheckCheck is a personal and opinionated hobby project maintained by a solo developer with limited time and resources. I built this app to meet my own needs.
>
> If you find a bug or have an idea for an improvement, I'd appreciate it if you opened an issue or even submitted a pull request. That said, please don't expect quick support or assume that every suggestion will be implemented.
>
> I also don't expect to have the time to build or manage a community around the project in the future. However, if a group of volunteers ever forms around the project, I'd certainly consider handing it over to the community.

## Documentation

| Document | What it covers |
|---|---|
| [docs/configuration.md](docs/configuration.md) | Readable intro to configuring an instance: precedence, required secrets, common scenarios, OIDC. |
| [docs/CONFIG_REFERENCE.md](docs/CONFIG_REFERENCE.md) | Generated reference for every config field (type, default, env var, description). |
| [docs/deployment.md](docs/deployment.md) | Running with Docker and compose, PostgreSQL vs SQLite, reverse proxies, backups. |
| [docs/production-stack.md](docs/production-stack.md) | A complete opinionated production setup: Traefik for TLS, Keycloak for OIDC, scheduled PostgreSQL backups. |
| [docs/administration.md](docs/administration.md) | Day-to-day admin: the first admin, roles, adding users, sharing switches, the offline kill switch. |
| [docs/pwa-install.md](docs/pwa-install.md) | Installing CheckCheck as an app: per-platform user steps and the HTTPS/serving requirements admins must meet. |
| [docs/UPGRADING.md](docs/UPGRADING.md) | Per-release upgrade notes; pairs with [CHANGELOG.md](CHANGELOG.md). |
| [docs/SYNC_PROTOCOL.md](docs/SYNC_PROTOCOL.md) | The local-first delta-sync contract, for developers and integrators. |
| [docs/](docs/) | Everything else: testing guides, the known-issues log, and historical plans. |

## Building from source

See [docs/deployment.md](docs/deployment.md) for building the image yourself and
[CheckCheck/backend/README.md](CheckCheck/backend/README.md) /
[CheckCheck/frontend/README.md](CheckCheck/frontend/README.md) for the
component-level developer setup.

Every push runs the backend suite (pytest against PostgreSQL) and the frontend
unit suite (vitest) in CI; that combined number is what the test badge above
counts. The Playwright end-to-end suite needs a full stack and runs locally via
[run_e2e_tests.sh](run_e2e_tests.sh).


## Roadmap

### Ideas

Maybe some day...

* Android native client

## License

MIT, see [LICENSE](LICENSE).

The web app contains [heic-to](https://github.com/hoppergee/heic-to), which is based on
libheif and licensed under the LGPL-3.0. It converts HEIC photos in browsers that cannot
read them. It is a file of its own (`heic-converter.*.js`), loaded only when needed.
