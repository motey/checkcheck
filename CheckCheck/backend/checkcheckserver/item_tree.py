"""Subitem rules (issue #48): who belongs to whom in a card's flat item list.

A card is one flat list ordered by ``(position.index, id)``. ``indentation`` 1
marks a subitem, which belongs to the nearest level 0 item above it. The first
item of a card has nothing above it, so it always counts as level 0, whatever its
stored indentation says. There is no parent id anywhere.

Exact twin of the frontend's ``utils/itemTree.ts``: the client applies the same
rules optimistically (offline included). Change one side only together with the
other.
"""

import uuid
from typing import Dict, Iterable, List, Optional, Set

from checkcheckserver.model.checklist_item import CheckListItem


class ItemTree:
    """The resolved levels and parents of ALL live items of one card."""

    def __init__(self, items: Iterable[CheckListItem]):
        self.items: List[CheckListItem] = sorted(
            items, key=lambda it: (it.position.index, str(it.id))
        )
        # item id -> parent item id, None for a level 0 item.
        self.parent: Dict[uuid.UUID, Optional[uuid.UUID]] = {}
        current: Optional[uuid.UUID] = None
        for item in self.items:
            if current is None or not item.position.indentation:
                current = item.id
                self.parent[item.id] = None
            else:
                self.parent[item.id] = current

    def level(self, item_id: uuid.UUID) -> int:
        return 0 if self.parent[item_id] is None else 1

    def groups(self) -> List[List[CheckListItem]]:
        """Each level 0 item followed by its subitems, in list order."""
        result: List[List[CheckListItem]] = []
        for item in self.items:
            if self.parent[item.id] is None:
                result.append([item])
            else:
                result[-1].append(item)
        return result

    def with_subitems(self, item_ids: Iterable[uuid.UUID]) -> List[CheckListItem]:
        """The given items plus the subitems of those that have some. Ids that are
        not in the card are ignored."""
        wanted = set(item_ids)
        return [
            it for it in self.items if it.id in wanted or self.parent[it.id] in wanted
        ]

    def orphaned_by(self, removed_ids: Set[uuid.UUID]) -> List[CheckListItem]:
        """The remaining subitems whose parent is among ``removed_ids``: they
        become normal items when it goes."""
        return [
            it
            for it in self.items
            if it.id not in removed_ids and self.parent[it.id] in removed_ids
        ]
