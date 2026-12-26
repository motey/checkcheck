# Issue #49: images on cards

Branch: `feat/issue-49-card-images`, based on `release/1.2.0-beta.2`. Started 2026-12-26.

| Package | Content | State |
|---|---|---|
| B1 | storage, processing, table, API, change feed, copy, quota, clean-up, backend tests | done 2026-12-26 |
| F1 | client: types, rules, image preparation, local photo store, outbox, delta, store actions, unit tests | done 2026-12-26 |
| F2 | board: cover, gallery, viewer, public link, offline cache for previews | done |
| F3 | editor: add (picker, camera, drop, paste), reorder, remove, quota in the settings | done |
| R1 | E2E, user docs, changelog, screenshots, phone check by Tim | done |

One local commit per package, never push without an order from Tim.

## Decisions

Tim, 2026-12-26:

1. **Images are off until the storage is set up.** In the Docker image the folder is
   `/data/images`. If neither it nor a parent folder is a mount, uploads are off, the buttons
   stay hidden and the log names the missing volume line. Outside Docker the folder is created
   and used directly.
2. **A copy counts once per user.** Original and copy share one file. The quota counts each
   file once per user. For a copy of somebody else's card the images count for the person
   copying. Copying is never refused because of the quota or the card limit.

Taken from the issue or made while planning:

3. Cards have no trash. "Finally purged" therefore means deleted: the quota is free at once,
   the files go about an hour later (see clean-up).
4. The app has no export yet, so there is nothing to extend. An export has to add images when
   it is built.
5. Kept is AGPL. Only the behaviour is a model, no code is taken over.
6. Images are read only on public links, also on links with `edit`.
7. The body of an upload is the plain file, not a form. FastAPI reads a form completely
   before it checks the login, a plain body can be cut off at the size limit.
8. Images travel inside the card (`images`), not as a list of their own in the feed. Older
   app versions ignore the field.

## Backend

**Table `checklist_image`** (migration `0023`): `id`, `checklist_id`, `uploader_id`,
`storage_key`, `mime_type`, `size`, `width`, `height`, `index`, timestamps, `server_seq`,
`deleted_at`. `storage_key` is shared by copies.

**Files:** `<dir>/<first two characters>/<key>/original` and `160.webp` to `960.webp`. The
folder is written under a temporary name and renamed when complete.

**Processing** (`checkcheckserver/images/processing.py`): type by content (PNG, JPEG, WebP,
GIF), pixel limit before decoding, orientation applied, everything encoded again without
metadata, previews in sRGB. Animations are kept, their previews show the first frame.

**API**

| Route | Right | |
|---|---|---|
| `POST /checklist/{id}/image?id=&index=` | edit | body = the file; replay with the same `id` returns the image |
| `PATCH /checklist/{id}/image/{image_id}` | edit | `{index}` |
| `DELETE /checklist/{id}/image/{image_id}` | edit | repeatable |
| `GET /checklist/{id}/image/{image_id}` | view | the image itself |
| `GET /checklist/{id}/image/{image_id}/preview/{size}` | view | 160, 320, 480, 640, 960 |
| `GET /public/checklist/{token}/image/...` | link | both reads, `?share_grant=` for a passphrase |
| `GET /user/me/image-storage` | | `used`, `quota` in bytes |
| `GET /public-config` | | `images_enabled`, `image_max_file_size`, `image_max_per_card` |

Refused uploads carry `detail: {code, message}`. All are final for the outbox:

| Code | HTTP |
|---|---|
| `images_disabled` | 409 |
| `image_card_limit` | 409 |
| `image_too_large` | 413 |
| `image_quota_exceeded` | 413 |
| `image_unsupported` (type, damaged, too many pixels) | 422 |

A 413 without a code comes from a reverse proxy.

**Copies:** both copy routes copy the image rows. The body takes `image_ids` (source id to
new id), like `item_ids`.

**Clean-up** (hourly, `checkcheckserver/images/cleanup.py`): a file goes when every row that
uses it, or the card of that row, was deleted more than an hour ago. The hour covers a copy
running at the same moment. A file without any row is only reported in the log, never
deleted: a wrong or empty database next to the right folder must not cost any photo.

**Tests:** `tests/tests_images.py`. The test instance runs with small limits (2 MB per file,
4 images per card, 1 MB per user) and a folder of its own.

## Client

**F1** (done)
* `utils/cardImages.ts`: order, cover or gallery, tiles, preview size, URLs (card and public
  link), room on the card, `planImageMove`. Two devices can pick the same index offline, then
  a move numbers all images again.
* `utils/imagePrepare.ts`: type from the header, HEIC and AVIF to JPEG, long edge at most
  4096 px, one photo at a time. Files that fit are passed on unchanged, animations always.
  Checked in Chromium with real files, HEIC included.
* HEIC: the browser decodes it where it can (Safari), otherwise `heic-to` (libheif,
  LGPL-3.0, 3 MB). It is loaded on demand from a chunk of its own, `heic-converter.*.js`,
  which `nuxt.config.ts` keeps out of the service worker. Offline: a clear message.
* `utils/photoDb.ts`: photos in a database of their own, keyed by image id. Written before
  the op, removed after `op-done`, `op-dropped` and the new `op-discarded` (cancelled by a
  delete, or dropped by a resync), cleared on account switch and logout. Photos without an
  op are removed after a day.
* A photo that is missing here is sent as an empty upload: another tab may have been faster,
  and the server answers a known id before it reads the body. If not, the reason is
  `image_lost`.
* Outbox entity `image` with `create`, `position`, `delete`. `images` is protected like
  `labels` while an op is queued, but never reported as a conflict.
* `op-dropped` carries `code`. `utils/imageProblems.ts` has the text for each reason, also
  for those that come up on the device. A refused image leaves the card at once.
* `useOutbox().imageSources`: where images are that the server cannot deliver yet, a photo on
  this device or the source card of a queued copy. **F2 has to ask it before it uses
  `imageUrl`.**
* Store actions in `stores/checklist.ts`: `addImage`, `moveImage`, `removeImage`. `addImage`
  takes the result of `prepareImage` and throws an `ImageProblem`.

**F2** (done)
* `CardParts/ImageArea.vue` for card and public link. Exactly one image: cover above the
  title, aspect ratio limited. Two or more: gallery below the notes, four tiles at most.
  `width` and `height` reserve the space, so the board does not jump while loading.
* `CardParts/ImageTile.vue` is one preview. It picks the size for its box and falls back to
  other sizes, so offline an image seen on the board also shows in the open card.
* `CardParts/ImageViewer.vue`: arrow keys, Esc, swipe (sideways, down to close), download,
  delete with a question. Offline it shows the preview.
* `composables/useImageSrc.ts` decides between server, photo on this device and source card
  of a queued copy. `utils/photoUrls.ts` holds the object URLs of the photos.
* The service worker keeps previews of the own cards (cache first, 600 at most), never
  those of public links and never full images. `utils/previewCache.ts` clears them on
  account switch and logout.
* Tests: `card-images.spec.ts`, `touch-images.spec.ts` (E2E), `cardImagesStore.spec.ts`.

**F3** (done)
* `composables/useAddImages.ts` is the one way in for picker, camera, drop and paste: one
  photo after the other, one message per reason. `CheckListFooter/Button/AddImage.vue` is in
  the toolbar of the open card and of the board card, hidden if `images_enabled` is false or
  the user may not edit. Touch devices (`pointer: coarse`) get "Take photo" and "Choose from
  gallery", with a file input each, because `capture` sticks to the input.
* Drop: the card takes drags with `Files` in the capture phase, so FormKit never sees them.
  `pages/index.vue` swallows files dropped elsewhere, the browser would leave the app.
* Paste: only in the open card, and only without `text/plain` on the clipboard.
* `CardParts/ImageGrid.vue`: the open card shows all images, drag to move (press and hold on
  touch), a button to remove with a question. Board and public link keep the four tiles.
* Quota: `/settings/images`, "Image storage" in the user menu.
* Tests: `card-images-editor.spec.ts`, `touch-images.spec.ts`, `imageTransfer.spec.ts`. Not
  covered: moving a tile by touch, and the real camera. Both are for the phone check.

## Release (R1)

* Docs: volume line in all compose examples, section "Images" in `docs/deployment.md`
  (limits, body size of the proxy, backup), `docs/administration.md`, `docs/UPGRADING.md`,
  changelog, licence note for `heic-to` in `README.md`.
* The seeder draws its own pictures (`dev/_seed_images.py`) for two cards, "Hiking weekend"
  and "Places to visit". All docs screenshots are new, two of them show images.

**Phone check by Tim**, done 2026-12-26 on the dev server (plain http, so closing and
reopening the app offline in item 5 was not part of it, that needs https):
1. "Take photo" opens the back camera, "Choose from gallery" the photos, also right after a
   camera photo.
2. An iPhone photo (HEIC) and a photo in portrait arrive upright.
3. Press and hold on a tile in the open card, then move it.
4. Swipe in the viewer, down to close, and pinch to zoom.
5. Add a photo in flight mode, close the app, open it, switch flight mode off.
