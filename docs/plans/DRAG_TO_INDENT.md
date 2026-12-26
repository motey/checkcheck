# Spike: indent and outdent with the drag handle

Status: spike on branch `spike/drag-to-indent`, on top of `feat/heading-drag`. Not
decided yet, no changelog entry. Builds on [subitems](ISSUE_48_SUBITEMS.md) and
[headings](ISSUE_45_HEADINGS.md).

## Rules

* Dragging a row 24 px (one indentation step) to the right asks for a subitem, 24 px to
  the left for a normal item. It falls back at 12 px, so it does not flicker. Dragging
  only up or down asks for the level the row already has.
* It works in place and while moving the row. The row shows the result before the drop.
* First in the list or in a section: always a normal item. Headings are never indented.
* In the middle of a group there are only subitems: a single item dropped there joins
  the group. **This is new**, before it landed behind the group.
* An item with subitems dropped there lands behind the group as before. Dragged to the
  right it joins, and its subitems become subitems of the same group.
* At the end of a group and below a normal item the pointer decides.
* The entries in the row menu stay, also for the keyboard.

## How it works

* `dropLevel()` in `utils/itemTree.ts` decides the level. The preview (`ItemList.vue`)
  and the drop (`planDrop`) both use it, so they cannot disagree.
* `gestureLevel()` turns the sideways distance into the wanted level.
* `ItemList.vue` follows the pointer on `document`: `dragover` for the mouse (the
  browser drags, there are no pointer events), `pointermove` for touch.
* No change to the backend, the data or the outbox. An indent in place is the same
  single position write as the menu entry.
* A drop where the item came from writes nothing any more. Before, with separated
  checked items, it could move past hidden items or into another section.

## Findings

* Reordering by touch can be tested automatically after all: synthetic pointer events
  sent to the element under the finger, about 30 ms apart. Faster ones are lost.
* The floating copy of the row (mouse and touch) does not shift, only the row in the
  list does.

## Open decisions

1. **A subitem in the middle of its group, dragged left,** stays a subitem. "Outdent" in
   the menu moves it out, and the subitems below it then belong to it. Should the
   gesture do the same when the row stays in its place?
2. **A single item dropped into a group** joins it. Fine, or should it land behind the
   group unless it is dragged to the right?
3. **An item with subitems indented by dragging** gives up its own group, because there
   is only one level. The menu does the same. Is that too easy to do by accident?
4. Is 24 px right for a thumb?

## To check on a phone

* Hold the handle, then drag sideways: does the row indent, does the page stay still?
* Drag up and down with a thumb: does it indent by accident?
* Move and indent in one go, also in a long card that scrolls while dragging.
* Drag a heading in a card with several sections: do the rows fold smoothly?
