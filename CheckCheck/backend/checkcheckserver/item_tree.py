"""Item list rules (issues #48, #45): subitems and sections of a card's flat list.

A card is one flat list ordered by ``(position.index, id)``. There is no parent id
and no section id anywhere.

* ``kind`` "heading" marks a heading. Its section is everything below it up to the
  next heading; items above the first heading form the unnamed section.
* ``indentation`` 1 marks a subitem, which belongs to the nearest level 0 item above
  it in the same section. A heading is always level 0 and never has subitems.
* The first item of a section has nothing above it to belong to, so it always counts
  as level 0, whatever its stored indentation says.

Exact twin of the frontend's ``utils/itemTree.ts``: the client applies the same
rules optimistically (offline included). Change one side only together with the
other.
"""

import uuid
from typing import Dict, Iterable, List, Optional, Set

from checkcheckserver.model.checklist_item import CheckListItem


def is_heading(item: CheckListItem) -> bool:
    return item.kind == "heading"


class ItemTree:
    """The resolved levels, parents and sections of ALL live items of one card."""

    def __init__(self, items: Iterable[CheckListItem]):
        self.items: List[CheckListItem] = sorted(
            items, key=lambda it: (it.position.index, str(it.id))
        )
        # item id -> parent item id, None for a level 0 item.
        self.parent: Dict[uuid.UUID, Optional[uuid.UUID]] = {}
        # item id -> its heading, None in the unnamed section. A heading maps to
        # itself.
        self.heading: Dict[uuid.UUID, Optional[CheckListItem]] = {}
        current: Optional[uuid.UUID] = None
        heading: Optional[CheckListItem] = None
        for item in self.items:
            if is_heading(item):
                heading, current = item, None
                self.parent[item.id] = None
            elif current is None or not item.position.indentation:
                current = item.id
                self.parent[item.id] = None
            else:
                self.parent[item.id] = current
            self.heading[item.id] = heading

    def level(self, item_id: uuid.UUID) -> int:
        return 0 if self.parent[item_id] is None else 1

    def sections(self) -> List[List[CheckListItem]]:
        """The card split before every heading, in list order. The first entry is the
        unnamed section (possibly empty), every other one starts with its heading."""
        result: List[List[CheckListItem]] = [[]]
        for item in self.items:
            if is_heading(item):
                result.append([])
            result[-1].append(item)
        return result

    def section_items(self, heading_id: uuid.UUID) -> List[CheckListItem]:
        """The items of a section without its heading. Empty when there is no such
        heading (any more), never the whole card."""
        return [
            it
            for it in self.items
            if not is_heading(it)
            and self.heading[it.id] is not None
            and self.heading[it.id].id == heading_id
        ]

    def groups(self, items: Iterable[CheckListItem]) -> List[List[CheckListItem]]:
        """``items`` (whole groups, in list order) as groups: each level 0 item
        followed by its subitems."""
        result: List[List[CheckListItem]] = []
        for item in items:
            if self.parent[item.id] is None:
                result.append([item])
            else:
                result[-1].append(item)
        return result

    def with_subitems(self, item_ids: Iterable[uuid.UUID]) -> List[CheckListItem]:
        """The given items plus the subitems of those that have some. Headings and
        ids that are not in the card are ignored."""
        wanted = set(item_ids)
        return [
            it
            for it in self.items
            if not is_heading(it) and (it.id in wanted or self.parent[it.id] in wanted)
        ]

    def outdented_by(self, removed_ids: Set[uuid.UUID]) -> List[CheckListItem]:
        """The remaining items that need indentation 0 written when ``removed_ids``
        go: the subitems of a removed item become normal items, and an item that only
        counts as level 0 because it is first in its section must not become a
        subitem when the heading above it goes."""
        result: List[CheckListItem] = []
        first_in_section = True
        for item in self.items:
            if item.id in removed_ids:
                continue
            if is_heading(item):
                first_in_section = True
                continue
            if self.parent[item.id] in removed_ids or (
                self.parent[item.id] is None
                and item.position.indentation
                and not first_in_section
            ):
                result.append(item)
            first_in_section = False
        return result

    def outdented_by_kind(self, item_id: uuid.UUID, kind: str) -> List[CheckListItem]:
        """The items below ``item_id`` that need indentation 0 written when it is
        turned into ``kind``. As a new heading it ends the group it is in, and the
        subitems below it become normal items. As a new item it must not adopt the
        first item of its old section."""
        at = next(i for i, it in enumerate(self.items) if it.id == item_id)
        below = self.items[at + 1 :]
        if kind == "heading":
            result = []
            for item in below:
                if self.parent[item.id] is None:
                    break
                result.append(item)
            return result
        first = below[0] if below else None
        if first is None or is_heading(first) or not first.position.indentation:
            return []
        return [first]


def preview_window(
    tree: ItemTree, limit: int, separated: bool, checked: Optional[bool] = None
) -> List[CheckListItem]:
    """The first ``limit`` rows a board preview shows, in list order: open rows before
    checked ones when the card separates them, and what a collapsed section hides
    last. Without a ``checked`` filter the item and the heading a row belongs to come
    along (so the result can be longer), or the client would attach the row to the
    wrong one."""

    def priority(item: CheckListItem) -> int:
        apart = separated and item.state.checked
        heading = tree.heading[item.id]
        if heading is not None and heading.collapsed and not is_heading(item) and not apart:
            return 2
        return 1 if apart else 0

    rows = [it for it in tree.items if checked is None or it.state.checked == checked]
    wanted = {it.id for it in sorted(rows, key=priority)[:limit]}
    if checked is None:
        for item_id in list(wanted):
            wanted.add(tree.parent[item_id] or item_id)
            heading = tree.heading[item_id]
            if heading is not None:
                wanted.add(heading.id)
    return [it for it in tree.items if it.id in wanted]
