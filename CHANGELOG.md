# Changelog

All notable changes to CheckCheck are recorded here. The format is loosely based
on [Keep a Changelog](https://keepachangelog.com/); dates are ISO-8601.

## [Unreleased]

## [1.2.0-beta.6] - 2026-12-27

### Changed

- Items below a heading are slightly indented, so it is easier to see which section they
  belong to. While an item is dragged, it and the lines for the levels follow the
  indentation of each section.

## [1.2.0-beta.5] - 2026-12-27

### Fixed

- On phones, items, cards and images can be picked up reliably again. Press and hold often
  did nothing, or the next touch started a drag at once.
- On phones, the new order of the cards on the board is saved after dragging a card.

## [1.2.0-beta.4] - 2026-12-27

### Fixed

- The buttons at the bottom of a card fit in one row again. With the new image button they
  took two rows on narrow cards.

## [1.2.0-beta.3] - 2026-12-27

Cards can have images. There is one database migration, which runs by itself at the first
start. **To switch images on, add a volume for them**, see the
[upgrade notes](docs/UPGRADING.md).

### Added

- **Images on cards.** One image becomes the cover of the card, several are shown as a
  gallery below the notes. (Migration `0023`.)
  - On a phone, take a photo or choose some from the gallery. On a computer, use the file
    dialog, drop files on a card, or paste an image into the open card.
  - Click an image to see it in full size. Go on with the arrow keys or by swiping, and
    download or delete it there. In the open card, drag the images to sort them.
  - It works offline: the photo is on the card at once and is uploaded later. Previews
    you have seen before are also shown offline.
  - JPEG, PNG, WebP, GIF, HEIC and AVIF can be added. Very large photos are scaled down,
    and location and camera data are removed.
  - People you share a card with see its images, and so do visitors of a public link.
    Copies of a card keep the images.
  - "Image storage" in the avatar menu shows how much of your storage is used.
- For administrators: the new settings `IMAGE_STORAGE_DIR`, `IMAGE_MAX_FILE_SIZE_MB`,
  `IMAGE_MAX_PER_CARD` and `IMAGE_QUOTA_PER_USER_MB`. Images belong in the backup, and a
  reverse proxy has to allow uploads of this size. See
  [Images](docs/deployment.md#images).

### Fixed

- Folding the checked items of a card in and out is always quick. It used to take longer
  the more checked items the card had.

## [1.2.0-beta.2] - 2026-12-26

Items can be indented by dragging, and dragging headings and items is easier to follow,
above all on phones. No database migration and no configuration changes since
1.2.0-beta.1.

### Added

- **Indent and outdent items by dragging.** Drag the handle of an item to the right to
  make it a subitem, or to the left to make it a normal item again, in place or while
  moving it up or down. "Indent" and "Outdent" in the ⋮ menu are still there.
  - The item it will belong to is highlighted, and two lines show the two levels, with
    the current one stronger. The row shows the result before the drop.
  - On Android phones a short vibration tells when the level changes.
  - It works with the mouse and by touch, and on public links with edit rights.

### Changed

- **A single item dropped into a group of subitems joins it.** It used to land behind
  the group. An item that has subitems itself still lands behind it, unless it is
  dragged to the right.
- **Moving a section is easier to follow.** While you drag a heading, the items fold
  away smoothly and every heading shows how many items it has. After the drop they
  come back. The heading stays under the pointer.
- **A single heading can be moved between the items.** If a card has only one heading,
  dragging it moves just the heading, for example above items that were there before.

### Fixed

- A cancelled drag of an item or heading no longer changes the list. Pressing Escape, or
  the phone taking over the touch, used to save what was shown at that moment.
- On touch screens, dragging a heading or an item with subitems did not fold away the
  items that move along, and a change from another device could reset the list in the
  middle of a drag.
- Cards and items could not be added when CheckCheck is opened without https at another
  address than `localhost`, for example in the local network.

## [1.2.0-beta.1] - 2026-12-26

Labels can be shared, together with all the cards in them. Cards can be divided
into sections with headings, and items can have subitems. There are two database
migrations, which run by themselves at the first start, and no configuration
changes.

### Added

- **Share a label with people and groups.** Everybody the label is shared with sees
  all cards in it, also the ones added later, so a "Family" label no longer means
  sharing every card one by one. The share button is next to the label in the
  sidebar and in the label editor. (Migration `0022`.)
  - Each person or group gets view, check or edit rights on the cards. With edit
    they can also add their own cards to the label, and the owner of the label can
    edit those. If a card is shared with somebody in several ways, the highest level
    counts.
  - A card is in a shared label when the owner of the card put the label on it. A
    label you have on a card of somebody else stays private: only you see it, marked
    as "only visible to you", and the card is not shared.
  - Before you share a label, the dialog says how many cards become visible. The
    label picker of a card says so before you add the card to a shared label.
  - Recipients put a shared label where they like in their own list and can leave it
    again, until the owner shares it with them anew. Their own cards then leave the
    label. Only the owner can rename, recolor or delete it.
  - Access through a label is shown in the share dialog of a card and can only be
    changed on the label. Such a card cannot be left on its own, but it can be
    archived.
  - A copy of a card stays in the shared label if you may add cards to it. A card that
    gets a new owner stays in those shared labels the new owner has too.
  - If the server asks for invitations to be accepted, this applies to labels as
    well. The link in the notification shows the invitation in place of the cards.
  - Recipients get one notification per label, not one per card. The settings and
    defaults for shared cards apply to labels too.
  - Adding a card to a shared label works offline. Sharing, leaving and answering an
    invitation need a connection.
- **API for shared labels.** `GET /api/label/{id}/shares` and
  `GET /api/label/{id}/shares/group`, `PUT` and `DELETE` on
  `/api/label/{id}/shares/{user_id}` and `/api/label/{id}/shares/group/{group}`,
  `GET /api/user/me/label-invites`, and `POST /api/label/{id}/invites/accept` and
  `/decline`. Labels have the new fields `my_permission`, `is_shared` and
  `owner_name`, cards have `private_label_ids`, and the shares of a card have
  `via_label`.
- **Headings.** A card's list can have headings, for example "Bathroom" and
  "Clothes" on a packing list. Everything below a heading, up to the next one, is
  its section. (Migration `0021`.)
  - "Add heading" is next to "Add new item". Typing `# ` at the start of an item,
    or "Turn into heading" in its ⋮ menu, turns an item into a heading.
    Backspace in an empty heading, or "Turn into item", turns it back.
  - The arrow in front of a heading collapses its section and shows how many
    items are open. This is part of the card, so everybody who has it sees it. It
    needs permission to check items. Adding an item to a collapsed section
    expands it.
  - The + on a heading adds an item at the top of its section. Its ⋮ menu checks
    or unchecks all items of the section, deletes the checked ones, removes only
    the heading, or deletes it together with its items.
  - Dragging a heading moves the whole section.
  - With checked items separated, the checked ones are grouped by section. A
    heading whose items are all checked is dimmed and says "All done".
  - "Sort items by name" sorts within each section. "Copy list as text" writes
    headings as `# Bathroom`, and "Add items from text" reads such lines as
    headings.
  - It works offline, on the board and for public links.
- **Subitems.** An item can be indented one level to become a subitem of the
  item above it, for example "Toothbrush" and "Shampoo" below "Bathroom bag".
  Every item row in the open card has a new ⋮ menu with "Indent" and "Outdent".
  - Enter in a subitem, or in an item that has some, adds another subitem.
    Backspace in an empty subitem turns it back into a normal item.
  - Ticking or dragging an item takes its subitems along. Ticking a subitem
    changes only that one.
  - With checked items separated, a subitem whose item is in the other list is
    shown below a dimmed line with that item's text.
  - Deleting an item keeps its subitems as normal items.
  - "Sort items by name" keeps subitems with their item and sorts them within it.
  - It works offline, on the board and for public links.
- **Two API endpoints for several items at once:**
  `POST /api/checklist/{id}/items/set-checked` (items together with their
  subitems) and `POST /api/checklist/{id}/items/set-positions`.
- **API for headings.** Items have the new fields `kind` (`item` or `heading`) and
  `collapsed`. `POST /api/checklist/{id}/items/set-kind` converts an item,
  `POST /api/checklist/{id}/items/delete-section` deletes a heading with its
  items, and `check-all`, `uncheck-all` and `delete-checked` accept a `section_id`
  to act on one section only. The same calls exist for public links.

### Changed

- `GET /api/label` also returns labels that others share with you, and a card's
  `labels` also contain shared labels its owner attached. Changing a label of
  somebody else, or attaching a shared label where that is not allowed, is answered
  with `403`. Ending access to a single card that comes only from a label is answered
  with `409`.
- API clients that list a card's items also get its headings. They have
  `kind: "heading"`, are never checked and are not part of the item counts.
- A new card created while the board is filtered by a label gets that label. It
  used to disappear from the filtered board as soon as it was closed.
- The API accepts only `0` (item) and `1` (subitem) as `indentation` of an item
  and rejects higher values.
- On a public link, a card that does not separate checked items now shows them in
  their place in the list, as in the app. They used to be moved to the end.

### Fixed

- **A device could overwrite a newer text with an older one.** Every device with the
  card on screen sent a received item text, title or note back to the server half a
  second later, without anybody typing. If the text had changed again by then, above
  all when the device had been offline in between, the newer version was lost.
- Offline, a copy of a new card, or a card made with "Move checked items to new
  card", was lost if you deleted the original before the app was back online. An item
  you deleted from the original after copying it could be missing in the copy.
- If somebody else changed a card while you used "Delete checked", "Remove
  duplicates", "Sort by name" or another action for the whole list offline, your
  device could keep showing a different list than everybody else.
- A change the server refused, for example because you may only view the card by now,
  stayed visible on your device although it was never saved.
- Offline, ticking an item, then using "Check all" or "Uncheck all", then ticking
  the same item again could lose the last change once the app was back online.
- An item could not be dragged on the first try while a text field or a menu
  button in the same card still had the focus.
- Two people using "Move checked items to new card" on the same card at the same
  moment each got all the items. Now they are moved only once.
- Handing a card to a new owner twice at the same moment, for example with a double
  click, could answer with a server error. The transfer itself had worked.
- Reading a card at the very moment somebody added an item through a public link
  could fail with a server error.
- Right after "Check all" or "Uncheck all", for the whole card or a section, the
  check marks could briefly jump back. A click at that moment did the opposite.
- A card that had just arrived, for example a new copy or one from another device,
  could be missing after reloading the page at that very moment. It then stayed
  missing in this browser, and the app asked the server for the same page of cards
  over and over.
- With the app open in several tabs or windows, a tab could miss changes that
  another one had already received, and could keep them from showing up after a
  reload as well.
- The owner of a card could not end its share with a group after leaving that group
  themselves, if the login provider limits sharing to the own groups. The group
  kept its access.
- A card could not be shared with a group whose name contains a slash, such as the
  full group paths Keycloak can send.
- On PostgreSQL, a change to a card with about 200 or more people on it was saved,
  but the server answered with an error and the others got no live update.
- The bell and the list of invites showed times that were off by the time zone. A
  new notification could say "1h ago".

## [1.1.2] - 2026-11-27

The installed app on a phone no longer drops the login. There are no database
migrations and one new optional setting.

### Fixed

- **The installed app on a phone stays signed in.** Opening the app on a phone
  after a longer break could still show the login page for a moment before
  auto-login brought the board back. The phone closes an installed app in the
  background after a while and the browser then forgot the login, because the
  login cookie had no lifetime of its own. It now lasts 30 days and every use
  of the app renews it.

### Added

- **New setting `AUTH_SESSION_COOKIE_LIFETIME_DAYS`** (default `30`): how many
  days without any use the browser keeps the login. With an OIDC login the
  session still ends earlier when the identity provider no longer renews it.

## [1.1.1] - 2026-11-25

A security fix for self-hosters. There are no database migrations and no
configuration changes.

### Fixed

- **The database password no longer shows up in the server log.** At every
  start the server printed the full `SQL_DATABASE_URL`, password included, and
  with `LOG_LEVEL: DEBUG` (the setting of the beta and dev images) the config
  dump at startup contained it too. Both now show the address with the password
  replaced by `***`. If your container logs are kept or shipped somewhere,
  consider changing the database password.

## [1.1.0] - 2026-11-25

New card actions for recurring lists (duplicate a card, move what is done to a
new card), more item actions in the card menu, cards that only hold a note,
copying notes to the clipboard, and smoother board updates. There are no
database migrations. Self-hosters with an OIDC login should read the upgrade
notes at the end of this entry.

### Added

- **Duplicate a card.** A card's ⋮ menu has a new **Duplicate card** action for
  recurring lists such as a packing list or the weekly shopping. It creates a
  new card titled "*name* (copy)" with the same note, color, your labels and all
  items in the same order, all unchecked. Shares, public links and reminders are
  not copied. Anyone who can see a card can duplicate it; the copy is yours alone.
- **Move checked items to a new card.** The new ⋮ menu action **Move checked
  items to new card** moves every checked item into a new card titled "*name*
  (done)", for example to keep what is done as a log while the original card
  stays short. The items keep their order and stay checked, and the new card gets
  the note, color and your labels. The action asks for confirmation first and
  needs edit access to the card, like deleting checked items.
- Both actions work offline: the new card shows up at once and is created on the
  server when the connection returns. They are also available to API clients as
  `POST /api/checklist/{id}/duplicate` and
  `POST /api/checklist/{id}/items/move-checked`.
- The new card appears right after the original card instead of at the top of
  the board, so it stays where you were working, also on a long board. A copy
  of a pinned card is pinned as well and sits next to the original in the
  pinned section.
- On the board, the new card floats out of the original card to its own spot
  and the other cards slide aside, so it is easy to see where both cards are.
  With "reduce motion" turned on in the system settings, the board updates
  without animation.
- **More item actions in a card's ⋮ menu**, all of which also work offline:
  - **Check all items**, the counterpart of "Uncheck all items", for example to
    mark a finished list as done while keeping it.
  - **Sort items by name** sorts all items (checked and unchecked) A to Z once.
    Case, accents and extra spaces are ignored, and numbers sort by value ("Item 2"
    before "Item 10"). You can still reorder items by hand afterwards.
  - **Remove duplicates** merges items with the same text (ignoring case and
    spaces, the same rule as the item suggestions). An unchecked copy is kept if
    there is one, otherwise the topmost. It asks for confirmation first and says
    how many items will be deleted.
  - **Copy list as text** copies the items to the clipboard as a Markdown checklist
    (`- [ ] milk`, `- [x] eggs`), for example to send a list via a messenger.
  - **Add items from text** opens a box to paste or type a list: each line becomes
    one item, added in order after the existing items. List markers such as `-`,
    `*`, `•` or `1.` are removed, and `- [x]` adds a checked item, so a list copied
    with "Copy list as text" can be added to another card as is. The box shows how
    many items will be added before you confirm.
- New API endpoints for these: `POST /api/checklist/{id}/items/check-all`,
  `.../items/sort-by-name` and `.../items/remove-duplicates`.
- **Copy card notes.** In an open card, two small buttons under the notes copy
  them to the clipboard. **Copy notes** copies readable text without Markdown
  markers (`**bold**` becomes `bold`, a link becomes `label (address)`, lists keep
  their `-` and `1.`). Pasted into an email or a word processor, the notes keep
  their formatting; pasted into a plain text field, you get the plain text.
  **Copy as Markdown** copies the notes exactly as written and only shows when
  the notes use Markdown. The buttons are also there for people who can only
  view the card and on public links, and they work offline.
- **Cards leave the board smoothly.** When you archive or delete a card, restore
  it in the archive, or leave a card someone shared with you, it fades out where
  it was and the cards after it slide into the gap, so you can see what changed.
  Changes from other devices or other people, scrolling, filters and search
  still update the board at once. With "reduce motion" turned on in the system
  settings, the board updates without animation.

### Changed

- **Cards that only hold a note read better.** On the board, a card without
  items shows up to 12 lines of its note on a phone and 20 on a larger screen
  (instead of 2 and 3), and it no longer reserves room for an empty item list or
  a minimum height. Line breaks in a note now show on the board for every card,
  where the lines used to run together.
- **No more "0 checked items".** The checked items section of a card (and its
  separator on the board) only appears once at least one item is checked. This
  applies to the open card and to public share links alike, and a read-only
  share link to a card that only holds a note shows just the note.
- **Reminders take less room on phones.** In an open card on a phone, the
  reminders block is folded into a bell with a badge that counts the reminders
  you have set. Tap the bell to see and change them; "Set a reminder" in the
  card menu still opens the form directly.
- **Links in card notes need a scheme.** Only addresses that start with
  `https://` (or another scheme, or an email address) turn into links on their
  own. A bare `www.example.com` or `example.com/path` now stays plain text, and so
  do file names like `readme.md`, which used to become broken links. Write the
  full address, or use `[text](https://...)`, to get a link.
- **An enabled OIDC provider needs a client secret.** The server now refuses
  to start when an enabled entry of `AUTH_OIDC_PROVIDERS` has an empty
  `CLIENT_SECRET`, and the message names the entry and the variable to set.
  Before, an empty secret (for example from an unset variable in a compose
  file) only showed up later as failed logins. Disabled providers are not
  checked.

### Fixed

- **No more brief login page when opening the app after a break.** With an
  OIDC login, opening CheckCheck some time after the last visit could show the
  login page for a moment before auto-login brought the board back, because
  the server could end the session while it renewed the login with the
  provider. The renewal now keeps the session.
- **Environment variables can set single entries of list settings.** Names
  like `AUTH_OIDC_PROVIDERS__0__CLIENT_SECRET` or `NEW_USER_DEFAULT_LABELS__0`
  used to stop the server at startup with a validation error. They now set
  that entry, or that one field of it, and keep the rest of the entry that
  `config.yml` defines at the same position, so the OIDC client secret no
  longer has to live in the config file. The position one past the end adds
  an entry; a gap or a position that is not a number stops the server with an
  error that names the setting. A whole list as one JSON value still works,
  and indexed variables set next to it now change its entries instead of being
  ignored. See "List settings in environment variables" in
  `docs/configuration.md`.

### Upgrade notes

See [`docs/UPGRADING.md`](docs/UPGRADING.md). There are no database
migrations. A server with an enabled OIDC provider and an empty client secret
no longer starts: set the secret first, for example with
`AUTH_OIDC_PROVIDERS__0__CLIENT_SECRET`.

## [1.0.0] - 2026-09-19

The first stable release. This entry collects everything since the project
started, including the `0.x` pre-releases, which had no changelog entries of
their own. The headline is **offline / local-first**: CheckCheck works while
disconnected, applies edits locally, queues them, and syncs them back when the
connection returns, and it installs as a PWA.

Older planning documents under `docs/` call this milestone "2.0". That was an
internal working name; the released version is 1.0.0.

### Added

- **Local-first sync.** Each device keeps a local snapshot (IndexedDB), a
  pending-write **outbox**, and a single integer **cursor** (`server_seq`).
  Writes apply optimistically offline and replay on reconnect. This is now the
  **default** — see *Changed* below for the escape hatch.
- **Delta feed** — `GET /api/changes` returns everything that changed since a
  cursor; the existing SSE stream (`GET /api/sync`) is now a lightweight *poke*
  ("changes available, pull now") rather than a data channel. The full contract
  is documented in [`docs/SYNC_PROTOCOL.md`](docs/SYNC_PROTOCOL.md).
- **Conflict handling** — per-field Last-Writer-Wins by server-arrival order,
  with user-visible toasts when a local edit is superseded or a share is revoked
  while offline, plus a per-card "pending changes" indicator and a global sync
  status indicator (online / syncing / pending / last-synced) with a
  **Sync now** action.
- **PWA** — installable app shell via a service worker (the API is never
  cached), and an offline auth grace period so a disconnected reload does not
  bounce you to `/login`.
- **Soft delete (tombstones)** for checklists, items, and labels so deletions
  propagate correctly through the delta feed.
- **Bulk item actions** in a card's ⋮ menu — **Uncheck all items** and **Delete
  checked items** — each a single offline-safe operation (one dedicated endpoint,
  one outbox op) rather than a per-item fan-out, so they work on the whole card
  even when only a preview is loaded and reach collaborators through the normal
  delta feed. Deleting checked items asks for confirmation.
- **Markdown card notes.** The card description (the "notes" field) now renders
  as Markdown on the board preview, in the open card when you are not editing, on
  the public share page, and for view-only collaborators. Inside an open card the
  notes swap to a plain text editor on focus so you edit the raw source, and back
  to the rendered view on blur. A small "Markdown supported" hint opens a
  formatting cheat-sheet. Supported: bold, italic, strikethrough, inline and
  fenced code, links, lists, headings, blockquotes, and rules. All output is
  sanitized (images are intentionally not supported in this version). Existing
  plain-text notes render unchanged and no data migration is needed.
- **Markdown in item text (slim).** Checklist items now render an inline-only
  subset (bold, italic, strikethrough, inline code) so a single item label can be
  emphasized. Block syntax (headings, lists, quotes) and links stay plain, since
  items are single-line labels. Rendering is optimized for the board's hot path:
  plain items ("Buy milk") take a zero-cost fast path and formatted items are
  memoized, so search and reordering stay smooth.
- **Items edit on focus.** Inside an open card an item shows its rendered
  Markdown until you click or tab into it, at which point it swaps to the raw
  text so you edit the source, and swaps back on blur. Only the row you are
  editing is a text field. Adding items, Enter to add the next one, backspace to
  merge, and the uncheck suggestions all behave as before. View-only
  collaborators never get an edit surface at all.
- **Links in item text.** A URL typed into an item is detected and followed by a
  small boxed-arrow icon that opens it in a new tab. The URL text itself stays
  plain, so tapping the item still opens the card as before and only the icon
  opens the link.
- **Living group shares.** Sharing a card with an OIDC group is now a first-class,
  persistent share: the ShareModal lists the groups a card is shared with (each at
  its own permission), you can share with several groups and remove one as a unit,
  and membership is *living* — people who join a shared group gain access on their
  next sign-in, and leavers lose it. Revoking a group removes the access it
  granted while leaving individual shares intact; an explicit individual share
  always takes precedence over a group's level. Group members are represented by
  the group itself, not listed one-by-one under "Share with people", so the
  people list stays uncluttered. (Migration `0012`.)
- **Email notifications.** Off by default. Once an operator sets `EMAIL_ENABLED`
  and points the server at a mail server, CheckCheck can also email you about the
  things the bell already shows: a card shared with you, an invitation, and a
  public link being opened. Each user picks a delivery mode per notification type
  *and* per channel under "Notifications" in the avatar menu: `off`, `immediate`,
  an `hourly` digest, or a `daily` digest sent in the user's own timezone (the
  in-app channel is immediate or off). Every message carries an unsubscribe link
  that turns that type off without signing in, and the settings dialog has a
  "Send test email" button. Clicking a card link in a message opens the card and
  marks exactly that notification read. Mail is queued and sent by a background
  task inside the server process, so a slow or unreachable mail server never
  blocks a request; temporary failures retry with backoff and are then left in
  the outbox for an operator to inspect. Administrators can set the instance
  defaults (`NOTIFY_DEFAULT_MODES`), disable a type for everyone
  (`NOTIFY_DISABLED_TYPES`), keep card contents out of email entirely
  (`NOTIFY_EMAIL_CONTENT_MODE: minimal`), and cap volume per recipient
  (`NOTIFY_EMAIL_MAX_PER_USER_PER_HOUR`). For local testing, `EMAIL_TRANSPORT`
  can write `.eml` files to a directory or print to the console instead of
  sending. See [`docs/configuration.md`](docs/configuration.md).
  (Migrations `0013`, `0014`.)
- **Send a public link by email** (`SHARING_PUBLIC_LINK_EMAIL_ENABLED`, off by
  default). The owner of a card can mail an existing public link to someone who
  has no account, with an optional personal message. This is deliberately *not*
  a second way to add a collaborator: it sends an anonymous capability link, so
  anyone holding it gets in without signing in and revoking the link cuts off
  everyone. The UI is built around that distinction. The field lives inside the
  public-link block and only appears once a link exists, it is labelled by
  audience ("People outside CheckCheck") rather than by mechanism, it spells out
  the consequence difference against adding a collaborator, and it confirms the
  granted level in plain words before sending. Operators can list their own
  domains in `SHARING_INTERNAL_EMAIL_DOMAINS` to raise a soft "that address looks
  internal, add them as a collaborator instead" hint, which offers the
  collaborator box as its primary action but never blocks the send. A link's
  passphrase is never included in the mail. Sends are rate-limited per account
  (`SHARING_PUBLIC_LINK_EMAIL_MAX_PER_HOUR`) and the recipient address is never
  echoed back in an error, so the endpoint is neither an open relay nor an
  address oracle.
- **Named public links.** Every public link carries a short name, given when it
  is created or changed later by clicking it in the list, so several links on one
  card can be told apart. Leaving the field empty picks the next automatic name
  (`Link-1`, `Link-2`, and so on). The name is the owner's own label: it is shown
  in the link list, in the picker for mailing a link, and in the "your public link
  was opened" notification, and it never reaches an anonymous visitor or the
  person a link is mailed to. (Migration `0018`.)
- **A public link now shows the whole card**
  ([#11](https://github.com/motey/checkcheck/issues/11)). `/p/<token>` used to be a
  much smaller second implementation of the card, so features added to the card
  never reached it. It now renders from the same components the open card does, and
  gains everything that had drifted: the **"separate checked items" layout** with
  its collapsible checked section (the reported symptom: a visitor could neither
  see checked items grouped nor uncheck them), **Markdown-rendered item text**,
  the card's **colour theme**, and, on an `edit` link, **drag-reordering items**
  and editing the card's **title and notes**. Whether the checked section is
  collapsed is stored on the card, not per visitor, so a `check`-or-better link
  persists the toggle for everyone while a `view` link keeps it to its own browser
  session. The public surface stays online only: it has no outbox and is not in
  the delta feed. No migration.
- **Per-user webhooks** (`NOTIFY_WEBHOOK_ENABLED`, off by default). A third
  notification channel that POSTs a small JSON body to a URL each user saves in
  the notification settings, with a "Send test webhook" action. Because this lets
  signed-in users make the server issue outbound requests, target hosts are
  resolved and checked per attempt and anything on a loopback, link-local, or
  private range is refused unless `NOTIFY_WEBHOOK_ALLOW_PRIVATE_IPS` is set.
  Deliveries use the same retry and backoff policy as email.
- **Date reminders.** A card's ⋮ menu has "Set a reminder": pick a date and a
  time, optionally repeat it every day, week or month, and add a note to
  yourself. When it comes due you are notified through the channels you already
  chose for notifications, so a reminder can reach you by mail or webhook while
  the app is closed (this is the one notification type that ships with
  `immediate` email on by default, since a reminder you only see next time you
  open the app is not a reminder). The open card lists the reminders you have set
  on it, each removable in one click. Reminders are **personal**: they belong to
  whoever set them, only that person is notified, and collaborators on a shared
  card neither see nor are disturbed by each other's. A repeating reminder keeps
  its wall-clock time in the timezone from your notification settings, so it does
  not drift across a daylight-saving change, and a reminder on a card you can no
  longer open (deleted, or the share was revoked) is silently dropped when it
  would have fired rather than notifying you about something you cannot reach.
  Setting one needs a connection: unlike card edits, reminders are never queued
  offline, because a reminder whose time passes while it sits in a queue is worse
  than no reminder. Administrators can switch the whole feature off with
  `NOTIFY_DISABLED_TYPES: ["reminder_due"]`. (Migration `0015`.)

### Changed

- **Local-first is on by default.** Self-hosters who want the old online-only
  behaviour can opt out per-deploy with `NUXT_PUBLIC_LOCAL_FIRST=false`. A
  `?localFirst=0` query param / localStorage override also works for one-off
  debugging.
- **Online-only surfaces** (sharing, invitations, notifications) now clearly
  require connectivity and queue nothing while offline.
- **The in-app notification feed is pruned.** Notifications that have been read
  are removed after `NOTIFY_FEED_RETENTION_DAYS` (default 180; set it to 0 to
  keep everything). Unread notifications are never pruned.
- **The card editor on phones is full screen with a back button.** Below tablet
  width the open card fills the screen with a header bar: a back arrow on the
  left, the pin and sync state on the right, the title underneath. It stays
  usable while typing: the editor ends at the on-screen keyboard instead of
  sliding under it, so the back arrow and the title stay reachable. Item
  suggestions ("Uncheck ...") no longer hide behind the keyboard; the list
  scrolls into view as it appears. A very long title is capped at four lines
  and scrolls inside itself. The desktop editor is unchanged.

### Fixed

- **No more "also edited elsewhere" message for your own edits.** Your own save
  comes back to your device through the sync feed. If you kept typing in the
  meantime, the returning value no longer matched what was on screen, and the app
  reported it as someone else's edit. The client now remembers the values it
  sent and warns only about values it did not send.
- **Editing a card's notes no longer drops the title you just typed.** The open
  card sent both fields through one shared 500ms timer, so touching the notes
  within half a second of the title replaced the title's pending write and it
  never reached the server. The title stayed on screen until the next sync
  quietly restored the old one. Each field now has its own timer.
- **Environment variables can set a setting to `null`.** Before, `null` only
  worked in `config.yml`: `API_TOKEN_MANAGEMENT_OIDC_LOGIN_MAX_AGE_DAYS=null` and
  other number settings stopped the server at start, and
  `NEW_USER_DEFAULT_LABELS=null` silently kept the default labels. Now `VAR=null`
  means null. `EMAIL_TRANSPORT=null` still selects the transport that discards
  mail, and an unquoted `EMAIL_TRANSPORT: null` in `config.yml` now does the same
  instead of failing validation. The configuration reference marks nullable
  settings (`int or null`).

### Security

- **Secrets no longer end up in DEBUG logs.** With `LOG_LEVEL=DEBUG` the server
  wrote the full API key of every key-authenticated request, the OIDC token
  response (access, refresh and id token), the OIDC refresh token on every
  refresh, all request headers of `/api/auth/list` (session cookie and
  `Authorization` header included), and the plain password when an admin set a
  user's first password. These lines are gone, and a freshly generated API key is
  kept wrapped so it no longer shows up in a repr or traceback. **If your instance
  ever ran with `LOG_LEVEL=DEBUG`, treat the API keys, OIDC refresh tokens and
  passwords in those logs as leaked** (see `docs/UPGRADING.md`).
- **API keys can no longer manage API keys.** Listing, creating and deleting keys
  under `/api/user/me/api-keys` now needs a browser session. A request with an
  `Authorization: Bearer` header (an API key or a login token) gets `403`. Before,
  a leaked key could mint new keys that outlived its own revocation. The web app
  is unaffected. Scripts that managed keys with a token must use a session login
  instead. The admin endpoints under `/api/user/{id}/api-keys` are unchanged.
- **A login token whose source login is gone now gets `401`** instead of a `500`.
- **API keys of OIDC users follow the user's provider.** The
  `RESTRICT_USER_SEARCH_TO_OWN_GROUPS` rule of an OIDC provider is now decided by
  the user, not by how the request authenticates. Before, a key created in the
  token manager bypassed it in user search and group sharing.
- **API keys of OIDC users pause after a long time without OIDC login.** Groups
  and roles are only synced at OIDC login, so a user removed at the provider kept
  their old access through a key. A key from the token manager now gets `401` when
  its user's last OIDC login is older than the new setting
  `API_TOKEN_MANAGEMENT_OIDC_LOGIN_MAX_AGE_DAYS` (default `30`, `null` disables).
  The next OIDC login reactivates the key. Local users are not affected. The user
  records the provider and time of the last OIDC login (migration `0019`).
- **Stricter policy for API keys from the token manager.** Keys now have their
  own settings, separate from the lifetime of login tokens
  (`API_TOKEN_DEFAULT_EXPIRY_TIME_MINUTES` now only applies to those):
  `API_TOKEN_MANAGEMENT_DEFAULT_EXPIRY_DAYS` (default `30`),
  `API_TOKEN_MANAGEMENT_MAX_EXPIRY_DAYS` (default `365`, at most `3650`; a longer
  lifetime is refused with `422`) and `API_TOKEN_MANAGEMENT_MAX_TOKENS_PER_USER`
  (default `20` unexpired keys, `409` beyond it, `null` for no limit).
  **`API_TOKEN_ALLOW_NEVER_EXPIRE` now defaults to `false`.** Existing keys keep
  working, including never-expiring ones and ones above the new maximum. The token
  manager offers no lifetime above the maximum and shows the server's reason when
  the limit is reached. `/api/public-config` reports the new values
  (`api_token_max_expiry_days`, `api_token_max_keys_per_user`).
- **API key housekeeping.** `user_auth.api_token_id` gets a unique index
  (migration `0020`), so looking up a key no longer scans the table. A key's
  `last_used_at` is now written at most once per minute instead of on every
  request, so the shown value can lag by up to a minute. The unused
  `include_revoked` query parameter is gone from `GET /api/user/me/api-keys` and
  `GET /api/user/{user_id}/api-keys` (nothing ever marked a key as revoked). Admins
  can now list the keys of a deactivated user instead of getting `404`.

### Upgrade notes

See [`docs/UPGRADING.md`](docs/UPGRADING.md). In short: the early migration
history was squashed into baseline `0010`, so a **development database from
before that baseline must be recreated once** (the schema is built with
`create_all`, which does not alter existing tables). Every schema change after
it ships as a real Alembic revision and is applied at startup.

Email, the public-link invitation and webhooks are all **off by default**, so an
existing deployment behaves exactly as before until an operator turns them on.
Two things to know before enabling mail:

- `NOTIFY_EMAIL_REQUIRE_VERIFIED` must stay **false**. There is no address
  verification flow yet, so no address is ever marked verified and turning the
  setting on silently stops every outgoing message.
- `NOTIFY_DISPATCH_IN_PROCESS` (default true) makes the server itself drain the
  message queue, which is what a normal single-container deployment wants. Turn
  it off only if something else drains the queue, otherwise messages go out
  twice.
