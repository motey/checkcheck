# Indent and outdent with the drag handle

Status: chunks 1 to 5 are done on `feat/drag-to-indent`, the phone check by Tim is open.
He tried the spike on his phone on 2026-12-26 ("works very well"), without the feedback
from chunks 2 to 4. Builds on
[subitems](ISSUE_48_SUBITEMS.md) and [headings](ISSUE_45_HEADINGS.md).

## Starting point

* `feat/heading-drag`: fold animation, single heading, drag start on touch, ids without
  https. Finished and independent of this plan.
* `feat/drag-to-indent` (was `spike/drag-to-indent`), on top of it: the gesture with its
  tests. The code of the spike stayed and was built on.

What Tim missed on the phone: the row snaps to the second level right under the finger,
so one hardly sees what happens. And nothing says that there are exactly two levels.
Two levels stay, that is decided.

## Rules

* Dragging a row 24 px (one indentation step) to the right asks for a subitem, 24 px to
  the left for a normal item. It falls back at 12 px, so it does not flicker. Dragging
  only up or down asks for the level the row already has.
* It works in place and while moving the row. The row shows the result before the drop.
* First in the list or in a section: always a normal item. Headings are never indented.
* In the middle of a group there are only subitems: a single item dropped there joins
  the group. Before the spike it landed behind the group.
* The exception is a subitem dragged left in its place: it becomes a normal item, and the
  subitems below it then belong to it, as with "Outdent" in the menu. If only hidden
  subitems follow, it does not adopt them and lands behind them.
* An item with subitems dropped there lands behind the group as before. Dragged to the
  right it joins, and its subitems become subitems of the same group.
* At the end of a group and below a normal item the pointer decides.
* The entries in the row menu stay, also for the keyboard.

## How it works (built in the spike)

* `dropLevel()` in `utils/itemTree.ts` decides the level. The preview (`ItemList.vue`)
  and the drop (`planDrop`) both use it, so they cannot disagree.
* `gestureLevel()` turns the sideways distance into the wanted level.
* `ItemList.vue` follows the pointer on `document`: `dragover` for the mouse (the
  browser drags, there are no pointer events), `pointermove` for touch.
* No change to the backend, the data or the outbox. An indent in place is the same
  single position write as the menu entry.
* A drop where the item came from writes nothing any more. Before, with separated
  checked items, it could move past hidden items or into another section.

## Chunks

One local commit each.

### 1. Outdent in the middle of a group (done)

*Confirmed by Tim on 2026-12-26.* A subitem in the middle of its group, dragged
left **in its place**, becomes a normal item, and the subitems below it then belong to
it. That is what "Outdent" in the menu does. In the spike the gesture did nothing there. At any
other place in the middle of a group it stays a subitem, or it would take subitems from
an item it has nothing to do with.

Changed in `dropLevel()` (the `inPlace` branch) and `planDrop()`. At the end of the shown
group the item still does not adopt hidden checked subitems. Hidden ones between it and the
next shown subitem do go along, as in the menu.

### 2. Highlight the item it will belong to (done)

While the dragged row is a subitem, the row of its item is highlighted. It lies above the
finger, and it says what the indentation means.

* A pure function next to `dropLevel()` gives the item for the current place, so that
  highlight, preview and drop cannot disagree. Unit test it.
* The item can be hidden in the checked list: then highlight the dimmed context line
  (`CardParts/SubitemContext.vue`).
* It has to be readable on every card color, light and dark: derive it from
  `currentColor`, not from a fixed color. No layout change, or the drag gets confused.
* FormKit puts its own classes on the `<li>`, and a class binding would wipe them. Use a
  data attribute, or style the row inside.

Built as `dropParent()` in `utils/itemTree.ts` and `data-drop-parent` in `ItemList.vue`, on
the `<li>` of the item or on the context line. A unit test compares it with the real drop
for every card of up to four rows. It found one bug of the spike, fixed in `planDrop()`: an
item with subitems, moved away and back, showed the indent but the drop wrote nothing.

The context line sits in the `<li>` of the first shown subitem. If that row is dragged, the
line moves along, right above the finger, and is highlighted there.

### 3. Guide lines for the two levels (done)

While an item is dragged, two thin vertical lines run through the list, one per level.
The active one is strong, the other one faint. A level that is not possible at the current
place has no line: ask `dropLevel()` with 0 and with 1. Not for headings, they have no
level.

* No extra element inside the `<ul>`: FormKit treats its children as items. A background
  gradient on the `<ul>`, controlled by data attributes, needs none.
* The lines belong where the checkboxes of the two levels start. Take the position from
  the real row, the handle has another width on a phone than on the desktop.
* The list has padding while rows are folded away (`useDragFold.ts`). Lines through it
  are fine, but look at it.
* Fade in shortly, not with reduced motion.

Built as `dropLevels()` in `utils/itemTree.ts` and a background on the `<ul>` in
`ItemList.vue`, switched by `data-guide-0` and `data-guide-1` ("active" or "possible"). The
strength is a registered custom property (`@property`), because gradients do not animate.

The lines sit 7 px left of the checkboxes, not on them: the line of the subitems then runs
in the gap between checkbox and text of the normal items instead of through the first
letter. They leave out the "Add new item" row and the padding from `useDragFold.ts`. Section
titles and context lines in the list have no such gap, there a line runs behind the text.

### 4. Short vibration when it snaps (done)

`navigator.vibrate?.(10)` when the level that results changes during a touch drag, not at
the start and not for the mouse. Android only: iPhones do not have it in the browser, so
nothing may depend on it.

Built as a watcher in `ItemList.vue` on the level that `dropLevel()` gives, so it also buzzes
when the row moves to a place where another level applies, and not when the finger asks for
a level the item cannot get. The press decides between mouse and touch, a pen counts as
touch, as in the library. Chrome ignores the call until the page was tapped once.

### Cancelled drags (added, done)

The library reports a cancelled drag like a drop, so Escape or a touch the system takes away
saved what was shown. Decided by Tim on 2026-12-26 to fix it here: `ItemList.vue` notes which
event ended the drag, and `dragend` without `drop` or `pointercancel` changes nothing. A
release beside the list still counts, one outside the browser window does not. The board has
its own drag handling and is not changed.

### 5. Finish (done, except the phone check)

* Public link viewer: check that it has all of it, it shares `ItemList.vue`.
* E2E for mouse and touch: highlight on the right item, lines there and gone after the
  drop and after a cancelled drag, `navigator.vibrate` called (stub it).
* Screenshots during a drag: light and dark, a colored card, desktop and phone width.
* Full E2E suite. Only the specs around items were run on the spike.
* Changelog for end users, including the new rule that a single item dropped into a group
  joins it. Documentation of subitems, if it describes the menu as the only way.
* Phone check by Tim. **Open.**

Found on the screenshots: on a phone the row under the finger sticks out on the right when
it is dragged that way, and Chromium made the whole page up to 20 px wider, under the
finger. Fixed with `minimum-scale=1` in the viewport meta tag (`nuxt.config.ts`).

## Not now

* **The floating row itself snaps to the two levels.** The clearest form of feedback, but
  touch only (for the mouse the browser draws the picture), and the library positions the
  row. Only if chunks 2 to 4 are not enough on the phone.
* No hint texts and no tutorial.
* An item with subitems that is indented gives up its own group, as in the menu. Stays:
  the highlight shows it before the drop. Look again if it happens by accident.

## Good to know

* Reordering by touch can be tested automatically: synthetic pointer events sent to the
  element under the finger, about 30 ms apart. Faster ones are lost.
* The library calls `onDragstart` for mouse drags only. `ItemList.vue` listens to its
  `dragStarted` event.
* Never change the layout in the same tick as the start of the drag, the browser cancels
  it.
* An E2E run and the dev server change the version stamp in `CheckCheck/openapi.json`:
  revert it.

## Try it on a phone

From the repo root, with the IP of the workstation:

    cd CheckCheck/frontend && bunx nuxt generate && cd ../..
    SERVER_BIND_HOST=0.0.0.0 SERVER_PUBLIC_URL=http://<ip>:8181 ./run_dev_backend_server_with_oidc.sh

Log in with the local user, "LocalDevLogin" points to `localhost`. The dev database
`muchdata.sqlite` has three cards for this, "DnD 1" to "DnD 3".

* Does one see what happens without looking under the finger?
* Is it clear that there are two levels?
* Drag up and down with a thumb: does it indent by accident?
* Move and indent in one go, also in a long card that scrolls while dragging.
