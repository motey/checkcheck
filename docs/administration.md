# Administration

Day-to-day operation of a CheckCheck instance: the first admin, roles, how users
get in, sharing, API tokens, and the offline kill switch. For settings syntax
see [configuration.md](configuration.md); for running the server see
[deployment.md](deployment.md).

## The first administrator

On first start the server creates a single administrator account from config:

- `ADMIN_USER_NAME` (default `admin`)
- `ADMIN_USER_PW` (required, no default)
- `ADMIN_USER_EMAIL` (optional)

This is your way into a fresh instance. Log in, then change the password in the
app. The config value is only used to create or reset the admin account on
start, so leaving it set is how you recover a lost admin password: change
`ADMIN_USER_PW` and restart.

## Roles

There are two roles:

- **admin** (`ADMIN_ROLE_NAME`, default `admin`) has full administrative access.
- **usermanager** (`USERMANAGER_ROLE_NAME`, default `usermanager`) may manage
  other users without full admin rights.

Ordinary users have neither role. You rarely need to rename these.

## How users get accounts

CheckCheck delegates user management to an external identity provider. Onboarding
through OpenID Connect is the intended model; a built-in screen for managing
local users is not a goal right now, though it may come later. Today accounts
arrive one of two ways:

1. **An external OpenID Connect provider (the intended path).** With
   `AUTO_CREATE_AUTHORIZED_USER` set (the default) a local account is created the
   first time someone logs in through the provider, and `ROLE_MAPPING` can grant
   roles from provider groups. This is the way to onboard and manage a group. See
   the OIDC walkthrough in [configuration.md](configuration.md#logging-in-with-an-external-provider-oidc).
2. **Self-registration.** Set `AUTH_BASIC_USER_DB_REGISTER_ENABLED=true` to let
   people register a local account themselves. It is off by default and there is
   no email verification, so only enable it on a trusted network or behind other
   anti-abuse controls.

### Granting roles from your identity provider

With OIDC you can hand out roles automatically from provider groups using
`ROLE_MAPPING`, for example mapping an `sso-admins` group to the `admin` role.
Members of a mapped group get the roles on each login.

### Turning off local login

If you authenticate exclusively through OIDC, set
`AUTH_BASIC_LOGIN_IS_ENABLED=false` to remove the username/password form. Combine
with `AUTO_LOGIN: true` on a single provider to send users straight to it.

## Sharing

Sharing lets a user add collaborators to an individual card, share a label
together with all cards in it, or publish a public link. It is on by default;
the switches to narrow or disable it are in
[configuration.md](configuration.md#sharing-switches).

A few behaviours worth knowing when you support users:

- **A public link carries a permission level**, chosen when the link is created:
  `view` reads the card, `check` also checks and unchecks items, `edit` also adds,
  renames, deletes and reorders items and edits the card's title and notes.
  Whoever holds the URL has that level, with no account and no sign-in, which is
  what makes `SHARING_PUBLIC_LINKS_ENABLED` worth a deliberate decision.
- **A `check` link can also fold the checked section away for everyone.** Whether
  checked items are collapsed is stored on the card rather than per visitor, so
  when a `check`-or-better visitor collapses it, the owner and every other
  collaborator see it collapsed too. A `view` link cannot: its visitor may still
  expand and collapse, but only within their own browser session.
- **Labels are personal until they are shared.** The labels a user puts on a card
  are visible to that user only, also on a shared card. The exception is a shared
  label that the owner of the card put on it: everybody in the label sees it, and the
  card. Pin and archive are per-user in every case, not properties of the card.
- **"Why can this person see my card?"** Often because of a shared label. The share
  dialog of the card lists such access as coming from the label. It can only be
  changed or ended on the label, not on the card.
- **Leaving a shared label takes the user's own cards out of it.** The same happens
  when the owner ends the share or deletes the label, and when a user leaves the
  group the label is shared with. The cards themselves stay with their owners. A new
  share does not put them back into the label.
- **Groups work the same for labels and cards.** Current members get access at once,
  later ones at their next sign-in, and whoever left the group loses it at theirs.
- **Some actions require connectivity by design.** Sharing cards and labels,
  invitations, notifications, and creating, renaming, reordering and deleting labels
  do not work offline. This is not
  a bug; those surfaces queue nothing while disconnected.

## Notifications, email and webhooks

Notifications appear in the app's bell by default and go no further. Sending them
as email is opt-in per instance and takes a mail server: see
[configuration.md](configuration.md#email). Things to know when supporting users:

- **Users choose their own modes**, per notification type and per channel, under
  "Notifications" in the avatar menu, or straight at `/settings/notifications`
  (the API keys pane is `/settings/api-keys`), which is worth knowing when you
  are telling somebody where to click. You set the instance defaults with
  `NOTIFY_DEFAULT_MODES`, and you can take a type away from everybody with
  `NOTIFY_DISABLED_TYPES`, which the settings dialog then shows as locked by the
  administrator. Notifications about a shared label have no settings of their own,
  they follow `card_shared` and `card_invited`.
- **"No mail arrived" is usually one of three things**: `EMAIL_ENABLED` is off,
  `NOTIFY_EMAIL_REQUIRE_VERIFIED` is on (there is no verification flow yet, so it
  blocks everything), or the recipient hit `NOTIFY_EMAIL_MAX_PER_USER_PER_HOUR`.
  The user's own "Send test email" button separates a mail-server problem from a
  preference problem, and failed messages stay in the `notification_outbox` table
  with the reason in `last_error`.
- **Sending happens in a background task inside the server**
  (`NOTIFY_DISPATCH_IN_PROCESS`), not in the request, so a dead mail server slows
  nothing down. Digests are batched per user and sent in that user's timezone.
- **A user's timezone follows the device they sign in from.** The app stores the
  browser's own zone the first time it sees it, so a digest lands at the local
  hour without anyone visiting the settings dialog, and writes it again whenever
  that device reports a different zone (somebody who has travelled). A zone the
  user picks in the dialog is left alone until then, and existing reminders are
  unaffected in every case, since each keeps the timezone it was created with.
  Note that the "has this device moved" marker is per browser, so signing in on
  a second device in another zone does move the stored value.
- **Webhooks are off by default** and let a signed-in user make the server issue
  outbound HTTP requests, which is why the target is checked against private and
  loopback ranges on every attempt. Requests are not signed, so the URL itself is
  the credential: a user whose receiver needs to trust the request should put an
  unguessable token in the path. See
  [configuration.md](configuration.md#webhooks).
- **Date reminders are a notification type like any other** (`reminder_due`), so
  a user's own choices in that dialog decide whether a due reminder reaches them
  in the app, by mail, or by webhook. Two things about it differ from the rest:
  it is the one type whose instance default sends mail immediately (a reminder
  the user only sees next time they open the app is not a reminder), and it
  refuses the digest modes, since a reminder held back until tomorrow morning is
  not one either. Adding `reminder_due` to `NOTIFY_DISABLED_TYPES` is the whole
  off switch: it locks the type in the dialog, stops the loop that watches for
  due rows, and makes the app refuse to store new reminders. Existing rows are
  kept and resume if you switch it back on.
- **"My reminder never arrived" is usually one of four things**: the card was
  deleted or the share was revoked (a reminder is dropped silently at fire time
  when the user can no longer open the card), the type is in
  `NOTIFY_DISABLED_TYPES`, `NOTIFY_DISPATCH_IN_PROCESS` is off with nothing else
  draining the outbox, or the user set the reminder in a timezone they have since
  changed (the reminder keeps the timezone it was created with, on purpose, so
  that moving does not shift every existing repeat). Reminders are personal: only
  the user who set one is ever notified, so "my collaborator did not get it" is
  the feature working.
- **Mailing a public link** to someone without an account is a separate switch
  (`SHARING_PUBLIC_LINK_EMAIL_ENABLED`, off by default) and is rate-limited per
  sender, since it lets an account holder make your server mail an address of
  their choosing. See
  [configuration.md](configuration.md#sending-a-public-link-by-email).

## API tokens

Users can mint API tokens in the token manager. These settings govern them:

- `API_TOKEN_MANAGEMENT_DEFAULT_EXPIRY_DAYS` (default `30`) is the lifetime the
  token manager pre-selects.
- `API_TOKEN_MANAGEMENT_MAX_EXPIRY_DAYS` (default `365`, at most `3650`) is the
  longest lifetime a user may pick.
- `API_TOKEN_ALLOW_NEVER_EXPIRE` (default `false`) allows never-expiring tokens.
- `API_TOKEN_MANAGEMENT_MAX_TOKENS_PER_USER` (default `20`) limits the unexpired
  tokens a user may hold. `null` removes the limit.
- `API_TOKEN_DEFAULT_EXPIRY_TIME_MINUTES` (one week) only sets the lifetime of
  tokens from the token login endpoints, not of tokens from the token manager.
- `API_TOKEN_MANAGEMENT_OIDC_LOGIN_MAX_AGE_DAYS` (default `30`) pauses the tokens
  of an OIDC user whose last sign-in via the provider is older than that, because
  groups and roles are only refreshed at sign-in. The next sign-in reactivates
  them. `null` switches this off. Local users are not affected.

Tokens of OIDC users are restricted like their browser sessions, including a
provider's `RESTRICT_USER_SEARCH_TO_OWN_GROUPS`.

## The offline (local-first) kill switch

CheckCheck is local-first by default: the app keeps a local copy, queues writes
while offline, and syncs on reconnect. Two controls exist if you need to change
that:

- **Per deployment:** set `NUXT_PUBLIC_LOCAL_FIRST=false` to ship the older
  online-only behaviour to everyone.
- **Per browser (support kill switch):** appending `?localFirst=0` to the URL
  disables local-first for that one browser. It **persists** in that browser's
  local storage, so it is not undone by removing the query parameter. Undo it
  explicitly with `?localFirst=1`. Use this to isolate whether a user's problem
  is in the offline layer.

## Images on cards

Images are available as soon as the image folder is on a volume (see
[deployment.md](deployment.md#images)). Things to know when supporting users:

- **"I have no button for images."** Either the volume is missing (the log says so at
  startup), `IMAGE_MAX_PER_CARD` is `0`, or the user may not edit that card.
- **An image counts for the user who added it**, also on a card of somebody else. If a
  user copies a card, its images count for them too, but every file counts only once per
  user. Users see their usage under "Image storage" in the avatar menu
  (`/settings/images`).
- **Deleting an image or its card frees the storage of the user at once.** The file
  itself goes about an hour later.
- **Images are read only on public links**, also on links with the level `edit`.
- **Location and camera data are removed** from every image during the upload.
- **Files without an entry in the database are never deleted**, only named in the log.
  This protects the photos if the server is started with the wrong database.

## Backups and restores

Back up the database and the image folder regularly. Note that restoring a backup is not neutral for
connected clients: it can drop writes they had queued offline. The details and
the safe procedure are in [deployment.md](deployment.md#backups).
