# Issue #49: images on cards

Branch: `feat/issue-49-card-images`, based on `release/1.2.0-beta.2`. Started 2026-12-26.

| Package | Content | State |
|---|---|---|
| B1 | storage, processing, table, API, change feed, copy, quota, clean-up, backend tests | done 2026-12-26 |
| F1 | client: types, rules, image preparation, local blob store, outbox, delta | open |
| F2 | board: cover, gallery, viewer, public link, offline cache for previews | open |
| F3 | editor: add (picker, camera, drop, paste), reorder, remove, quota in the settings | open |
| R1 | E2E, user docs, changelog, screenshots, phone check by Tim | open |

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

**For R1:** the compose examples in `README.md`, `docs/deployment.md` and
`docs/production-stack.md` need the volume line, `docs/UPGRADING.md` the step for existing
installations, `docs/administration.md` the folder in the backup, and the proxy notes the
body size (nginx allows 1 MB by default). The development seed data has no images yet.

## Client

**F1**
* Types from `openapi.json`; `utils/cardImages.ts`: order, cover or gallery, tile layout,
  URLs (card and public link), limits, index between two images.
* `utils/imagePrepare.ts`: type from the header, HEIC/HEIF/AVIF to JPEG, long edge at most
  4096 px, one photo at a time. The browser decodes HEIC where it can (Safari); otherwise a
  library that is loaded on demand and is not part of the start bundle. Offline without
  the library: a clear message.
* Photo data in its own IndexedDB store, keyed by image id. The outbox op only names the id,
  so loading the queue does not load photos. Written before the op, removed after `op-done`
  and `op-dropped`, cleared on account switch and logout. If it cannot be stored: warning,
  and no card change.
* Outbox entity `image` with `create`, `position`, `delete`. To check in `utils/outbox.ts`:
  `coalesce` (create then delete cancels out and drops the photo), `isChecklistChild`,
  `cardIdOf`, `dependsOn` (copy of a card with queued images), `partitionResync`,
  `pendingChecklistIds`, `outboxFieldGuard` (`images` is protected like `labels`),
  `opOwnWrites`. After a refused op the card has to be read again, like for a refused label.
* `op-dropped` has to pass on `detail.code`, for the toast that says why.
* `planCardCopy`: images with `image_ids`; until the copy is on the server its images show
  the files of the source.

**F2**
* `CardParts/ImageArea.vue` for card and public link, viewer as an overlay. Exactly one
  image: cover above the title, aspect ratio limited. Two or more: gallery below the notes.
  `width` and `height` reserve the space, so the board does not jump while loading.
* The service worker keeps loaded previews (cache first, limited number). `/api` is excluded
  there today. The cache has to be cleared on account switch and logout.

**F3**
* Buttons in editor and card footer, hidden if `images_enabled` is false or the user may not
  edit. Touch devices get "Take photo" and "Choose from gallery".
* Drop onto the card must not collide with the drag and drop of cards and items (files only:
  `dataTransfer.types` contains `Files`). Paste only takes over when the clipboard holds an
  image and no text.
