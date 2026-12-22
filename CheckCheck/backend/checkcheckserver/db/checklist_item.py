from typing import (
    AsyncGenerator,
    List,
    Optional,
    Literal,
    Sequence,
    Annotated,
    Tuple,
    Dict,
    Any,
    Type,
)
from pydantic import StringConstraints, PositiveInt
from pydantic_core import PydanticCustomError
from fastapi import Depends
import contextlib
from typing import Optional
from sqlmodel.ext.asyncio.session import AsyncSession
from sqlmodel import (
    Field,
    select,
    delete,
    Column,
    JSON,
    SQLModel,
    func,
    col,
    desc,
    and_,
    or_,
)
from collections import defaultdict
from dataclasses import dataclass, field
from sqlalchemy import func
from sqlalchemy.orm import (
    contains_eager,
    joinedload,
    selectinload,
    with_loader_criteria,
)

import uuid


from collections import defaultdict


from checkcheckserver.config import Config
from checkcheckserver.log import get_logger
from checkcheckserver.model.checklist_item import (
    CheckListItem,
    CheckListItemCreate,
    CheckListItemUpdate,
)
from checkcheckserver.model.checklist_item_state import CheckListItemState
from checkcheckserver.model.checklist_item_position import (
    CheckListItemPosition,
    CheckListItemPositionBulkEntry,
)

from checkcheckserver.model.checklist import CheckList
from checkcheckserver.model.checklist_position import CheckListPosition

from checkcheckserver.db._base_crud import create_crud_base
from checkcheckserver.model._base_model import naive_utc_now
from checkcheckserver.item_text import item_sort_key, normalize_item_text
from checkcheckserver.item_tree import ItemTree, is_heading, preview_window
from checkcheckserver.api.paginator import QueryParamsInterface


log = get_logger()
config = Config()


@dataclass
class SectionCounts:
    """Item counts of one section; key is its heading's id."""

    item_count: int = 0
    item_checked_count: int = 0


@dataclass
class CheckListPreview:
    """A board card's first rows plus counts over all its items."""

    items: List[CheckListItem]
    item_count: int = 0
    item_checked_count: int = 0
    sections: Dict[uuid.UUID, SectionCounts] = field(default_factory=dict)


@dataclass
class _PreviewRow:
    """Just the columns the item list rules read, shaped like a CheckListItem."""

    id: uuid.UUID
    kind: str
    collapsed: bool
    index: float
    indentation: int
    checked: bool

    @property
    def position(self) -> "_PreviewRow":
        return self

    @property
    def state(self) -> "_PreviewRow":
        return self


# Rows fetched per query, well below the bind parameter limit of either database.
_ID_CHUNK = 5000


class CheckListItemCRUD(
    create_crud_base(
        table_model=CheckListItem,
        read_model=CheckListItem,
        create_model=CheckListItemCreate,
        update_model=CheckListItemUpdate,
    )
):

    async def count(
        self,
        checklist_id: Optional[uuid.UUID] = None,
        checked: Optional[bool] = None,
        include_headings: bool = False,
    ) -> int:
        query = select(func.count()).select_from(CheckListItem)
        if not include_headings:
            query = query.where(CheckListItem.kind == "item")
        query = query.where(col(CheckListItem.deleted_at).is_(None))
        if checklist_id is not None:
            query = query.where(CheckListItem.checklist_id == checklist_id)
        if checked is not None:
            query = query.join(CheckListItemState).where(
                CheckListItemState.checked == checked
            )

        results = await self.session.exec(statement=query)
        return results.first()

    async def list(
        self,
        checklist_id: uuid.UUID,
        checked: Optional[bool] = None,
        pagination: QueryParamsInterface = None,
    ) -> List[CheckListItem]:
        query = (
            select(CheckListItem)
            .options(
                joinedload(CheckListItem.position), joinedload(CheckListItem.state)
            )
            .join(CheckListItemPosition)
            .where(CheckListItem.checklist_id == checklist_id)
            .where(col(CheckListItem.deleted_at).is_(None))
            .order_by(CheckListItemPosition.index)
        )
        if checked is not None:
            query = query.join(
                CheckListItemState,
                CheckListItemState.checklist_item_id == CheckListItem.id,
            ).where(CheckListItemState.checked == checked)
        if pagination:
            query = pagination.append_to_query(query)
        results = await self.session.exec(statement=query)
        return results.all()

    async def get(
        self,
        id_: uuid.UUID,
        raise_exception_if_none: Exception = None,
        include_deleted: bool = False,
    ) -> CheckListItem:
        query = (
            select(CheckListItem)
            .options(
                joinedload(CheckListItem.state),
                joinedload(CheckListItem.position),
            )
            .where(CheckListItem.id == id_)
        )
        results = await self.session.exec(statement=query)
        obj = results.one_or_none()
        # Mask tombstoned items (WI-2) unless a tombstone-aware caller asks for
        # them (the 410 guards in the item routes).
        if obj is not None and not include_deleted and obj.deleted_at is not None:
            obj = None
        if raise_exception_if_none and obj is None:
            raise raise_exception_if_none
        return obj

    async def delete_checked_items(
        self, checklist_id: uuid.UUID, section_id: Optional[uuid.UUID] = None
    ) -> int:
        """Bulk "delete checked": soft-delete (tombstone) every checked, live item
        of this checklist (or of one of its sections) in a single transaction.

        MUST mutate ORM objects in a loop (not a Core ``DELETE`` / bulk
        ``UPDATE``): ``server_seq`` is stamped by the ``before_update`` mapper
        event, which fires only for dirtied ORM instances at flush — a bulk
        statement would tombstone the rows without bumping ``server_seq``, so the
        removals would never reach offline clients through the delta feed (see the
        bulk-op plan §1.2).

        Only the parent ``CheckListItem`` row is tombstoned; its state/position
        children are left in place and masked by the tombstone — hard-deleting a
        child in the same session would trip the cascade crash (see the
        tombstone-cascade gotcha). Idempotent: already-tombstoned items are
        excluded by the ``deleted_at IS NULL`` filter, so a replay only tombstones
        whatever is checked *now*.

        Unchecked subitems of a deleted item stay and become normal items.

        Returns the number of items tombstoned.
        """
        tree = ItemTree(await self._list_live_items_in_position_order(checklist_id))
        items = tree.items if section_id is None else tree.section_items(section_id)
        checked = [it for it in items if not is_heading(it) and it.state.checked]
        return await self._tombstone_items(tree, checked)

    async def delete_section(
        self, checklist_id: uuid.UUID, section_id: uuid.UUID
    ) -> int:
        """Soft-delete a heading together with every item of its section. Returns the
        number of rows tombstoned, 0 when the heading is already gone."""
        tree = ItemTree(await self._list_live_items_in_position_order(checklist_id))
        heading = [it for it in tree.items if it.id == section_id and is_heading(it)]
        return await self._tombstone_items(
            tree, heading + tree.section_items(section_id)
        )

    async def set_item_kind(
        self,
        checklist_id: uuid.UUID,
        item_id: uuid.UUID,
        kind: str,
        text: Optional[str] = None,
    ) -> int:
        """Turn an item into a heading or back, in one transaction with the levels of
        the items below it (see ``ItemTree.outdented_by_kind``). A new heading loses
        its tick. Repeating the call changes nothing.

        ORM-object mutation (see ``delete_checked_items``). Returns 1 if the item was
        changed, 0 if not or if it is gone.
        """
        tree = ItemTree(await self._list_live_items_in_position_order(checklist_id))
        item = next((it for it in tree.items if it.id == item_id), None)
        if item is None:
            return 0
        text_changed = text is not None and item.text != text
        if text_changed:
            item.text = text
        if item.kind != kind:
            self.stage_outdent([item, *tree.outdented_by_kind(item_id, kind)])
            item.kind = kind
            item.collapsed = False
            item.state.checked = False
            self.session.add(item.state)
        elif not text_changed:
            return 0
        self.session.add(item)
        await self.session.commit()
        return 1

    async def delete_item(self, checklist_id: uuid.UUID, item_id: uuid.UUID) -> None:
        """Soft-delete one item. Its subitems stay and become normal items (issue
        #48), in the same transaction. A no-op for an item that is already gone."""
        tree = ItemTree(await self._list_live_items_in_position_order(checklist_id))
        await self._tombstone_items(tree, [it for it in tree.items if it.id == item_id])

    async def _tombstone_items(
        self, tree: ItemTree, items: Sequence[CheckListItem]
    ) -> int:
        """Tombstone ``items`` and outdent what they leave behind; one
        commit. ORM-object mutation, see ``delete_checked_items``."""
        if not items:
            return 0
        self.stage_outdent(tree.outdented_by({it.id for it in items}))
        now = naive_utc_now()
        for item in items:
            item.deleted_at = now
            self.session.add(item)
        await self.session.commit()
        return len(items)

    def stage_outdent(self, items: Sequence[CheckListItem]) -> None:
        """Turn subitems into normal items; staged only, the caller commits."""
        for item in items:
            item.position.indentation = 0
            self.session.add(item.position)

    async def set_items_checked(
        self, checklist_id: uuid.UUID, item_ids: Sequence[uuid.UUID], checked: bool
    ) -> int:
        """Set the checked state of the given items and of all their subitems, in
        one transaction. Ids that are not (or no longer) live in this card are
        skipped, so an outbox replay never fails on a since-deleted item.

        ORM-object mutation (see ``delete_checked_items``). Returns the number of
        items flipped.
        """
        tree = ItemTree(await self._list_live_items_in_position_order(checklist_id))
        return await self._flip_checked(tree.with_subitems(item_ids), checked)

    async def set_section_checked(
        self, checklist_id: uuid.UUID, section_id: uuid.UUID, checked: bool
    ) -> int:
        """Set the checked state of every item of one section. Does nothing when the
        heading is gone."""
        tree = ItemTree(await self._list_live_items_in_position_order(checklist_id))
        return await self._flip_checked(tree.section_items(section_id), checked)

    async def _flip_checked(self, items: Sequence[CheckListItem], checked: bool) -> int:
        flipped = 0
        for item in items:
            if item.state.checked != checked:
                item.state.checked = checked
                self.session.add(item.state)
                flipped += 1
        if flipped:
            await self.session.commit()
        return flipped

    async def set_item_positions(
        self,
        checklist_id: uuid.UUID,
        entries: Sequence[CheckListItemPositionBulkEntry],
    ) -> int:
        """Write several item positions (index and/or indentation) in one
        transaction, e.g. an item dragged together with its subitems. Values are
        stored verbatim (the client computed the fractional indices); items that
        are not live in this card are skipped.

        ORM-object mutation (see ``delete_checked_items``). Returns the number of
        positions changed.
        """
        items = {
            it.id: it
            for it in await self._list_live_items_in_position_order(checklist_id)
        }
        changed = 0
        for entry in entries:
            item = items.get(entry.id)
            if item is None:
                continue
            values = {
                key: value
                for key, value in (
                    ("index", entry.index),
                    ("indentation", entry.indentation),
                )
                if value is not None and getattr(item.position, key) != value
            }
            if not values:
                continue
            for key, value in values.items():
                setattr(item.position, key, value)
            self.session.add(item.position)
            changed += 1
        if changed:
            await self.session.commit()
        return changed

    async def _list_live_items_in_position_order(
        self, checklist_id: uuid.UUID
    ) -> List[CheckListItem]:
        """All live items of a checklist with state + position loaded, in display
        order: ``(position.index, id)``, the same tiebreak the client sorts by."""
        query = (
            select(CheckListItem)
            .join(
                CheckListItemPosition,
                CheckListItemPosition.checklist_item_id == CheckListItem.id,
            )
            .options(
                contains_eager(CheckListItem.position),
                joinedload(CheckListItem.state),
            )
            .where(CheckListItem.checklist_id == checklist_id)
            .where(col(CheckListItem.deleted_at).is_(None))
        )
        result = await self.session.exec(query)
        items = list(result.unique().all())
        items.sort(key=lambda it: (it.position.index, str(it.id)))
        return items

    async def sort_items_by_name(self, checklist_id: uuid.UUID) -> int:
        """Bulk "sort by name": rewrite the positions of all live items (checked
        and unchecked) so each section reads A to Z by ``item_sort_key``. Headings
        keep their order. Subitems stay with their item and are sorted within it. Ties keep their current relative
        order. The new indices are ``1, 2, 3, ...`` so a client
        holding the whole card computes the very same values offline, and a later
        offline drag lands between the right neighbours on replay.

        ORM-object mutation (see ``delete_checked_items``) so every rewritten
        position row gets a fresh ``server_seq``. Only rows whose index actually
        changes are written. Idempotent: a replay over an already sorted card
        writes nothing.

        Returns the number of positions changed.
        """
        tree = ItemTree(await self._list_live_items_in_position_order(checklist_id))

        def sort_key(item: CheckListItem):
            return (item_sort_key(item.text), item.text or "")

        # Stable sorts: equal keys keep their (index, id) order.
        ordered: List[CheckListItem] = []
        for section in tree.sections():
            if section and is_heading(section[0]):
                ordered.append(section[0])
                section = section[1:]
            for group in sorted(tree.groups(section), key=lambda g: sort_key(g[0])):
                ordered.append(group[0])
                ordered.extend(sorted(group[1:], key=sort_key))
        changed = 0
        for rank, item in enumerate(ordered):
            new_index = float(rank + 1)
            # The first item of a section counts as level 0 even with a stored
            # indentation; it may not be the first any more, so make it explicit.
            level = tree.level(item.id)
            if (item.position.index, item.position.indentation) != (new_index, level):
                item.position.index = new_index
                item.position.indentation = level
                self.session.add(item.position)
                changed += 1
        if changed:
            await self.session.commit()
        return changed

    async def remove_duplicate_items(self, checklist_id: uuid.UUID) -> int:
        """Bulk "remove duplicates": items whose text matches by
        ``normalize_item_text`` (the item-suggestion rule) count as duplicates.
        Per group the topmost unchecked copy stays, or the topmost copy when all
        are checked; the others are tombstoned. The whole card is compared, across
        sections. Headings and items with empty text are never duplicates. Subitems of a removed item stay and become normal items.

        ORM-object soft delete, parent row only (see ``delete_checked_items``).
        Idempotent: a replay finds no duplicates left.

        Returns the number of items tombstoned.
        """
        tree = ItemTree(await self._list_live_items_in_position_order(checklist_id))
        groups: Dict[str, List[CheckListItem]] = defaultdict(list)
        for item in tree.items:
            key = normalize_item_text(item.text)
            if not key or is_heading(item):
                continue
            groups[key].append(item)
        to_delete: List[CheckListItem] = []
        for key, group in groups.items():
            if len(group) < 2:
                continue
            unchecked = [it for it in group if not (it.state and it.state.checked)]
            keeper = unchecked[0] if unchecked else group[0]
            to_delete.extend(it for it in group if it is not keeper)
        return await self._tombstone_items(tree, to_delete)

    async def list_changed_items(
        self,
        since: int,
        changed_checklist_ids: List[uuid.UUID],
        full_checklist_ids: List[uuid.UUID],
    ) -> List[CheckListItem]:
        """Live items to ship in a delta pull (WI-4), with state + position eager
        loaded.

        Two scopes, OR-ed:
        * ``changed_checklist_ids`` — cards the caller already has; return only the
          items whose own row, ``state`` (checked) or ``position`` changed after
          ``since``.
        * ``full_checklist_ids`` — cards the caller just gained access to; their
          whole tree predates the access grant (lower ``server_seq``), so return
          *all* live items regardless of ``since``.
        The two sets are disjoint at the call site; overlap would merely OR to the
        same rows."""
        conditions = []
        if full_checklist_ids:
            conditions.append(
                col(CheckListItem.checklist_id).in_(full_checklist_ids)
            )
        if changed_checklist_ids:
            conditions.append(
                and_(
                    col(CheckListItem.checklist_id).in_(changed_checklist_ids),
                    or_(
                        col(CheckListItem.server_seq) > since,
                        col(CheckListItemState.server_seq) > since,
                        col(CheckListItemPosition.server_seq) > since,
                    ),
                )
            )
        if not conditions:
            return []
        query = (
            select(CheckListItem)
            .join(
                CheckListItemState,
                CheckListItem.id == CheckListItemState.checklist_item_id,
            )
            .join(
                CheckListItemPosition,
                CheckListItem.id == CheckListItemPosition.checklist_item_id,
            )
            .where(col(CheckListItem.deleted_at).is_(None))
            .where(or_(*conditions))
            .options(
                contains_eager(CheckListItem.state),
                contains_eager(CheckListItem.position),
            )
        )
        results = await self.session.exec(statement=query)
        return list(results.unique().all())

    async def list_tombstoned_item_ids(
        self,
        checklist_ids: List[uuid.UUID],
        since: int,
    ) -> List[uuid.UUID]:
        """Ids of items tombstoned after ``since`` within the given (currently
        accessible) cards. Items of a *tombstoned card* are intentionally excluded
        — the client drops the whole card via ``checklist_tombstones`` — so callers
        pass only live-accessible checklist ids."""
        if not checklist_ids:
            return []
        query = select(CheckListItem.id).where(
            col(CheckListItem.checklist_id).in_(checklist_ids),
            col(CheckListItem.deleted_at).is_not(None),
            col(CheckListItem.server_seq) > since,
        )
        results = await self.session.exec(statement=query)
        return list(results.all())

    async def list_multiple_checklist_items_old(
        self,
        checklist_ids: List[uuid.UUID],
        limit_per_checklist: Optional[PositiveInt] = 12,
        checked: Optional[bool] = None,
    ) -> Dict[uuid.UUID, List[CheckListItem]]:
        # Step 1: Fetch all relevant CheckLists first
        checklist_query = select(CheckList).where(CheckList.id.in_(checklist_ids))
        checklist_result = await self.session.exec(checklist_query)
        checklist_map = {c.id: c for c in checklist_result.unique().all()}

        # Step 2: One query to get all items matching the filter
        query = (
            select(CheckListItem)
            .join(CheckListItemState)
            .join(CheckListItemPosition)
            .where(col(CheckListItem.checklist_id).in_(checklist_ids))
            .where(col(CheckListItem.deleted_at).is_(None))
            .options(
                contains_eager(CheckListItem.state),
                contains_eager(CheckListItem.position),
            )
        )

        if checked is not None:
            query = query.where(CheckListItemState.checked == checked)

        # Fetch all items
        query_result = await self.session.exec(query)
        all_items = query_result.all()

        # Step 3: Group and sort items in Python
        grouped_items: Dict[uuid.UUID, List[CheckListItem]] = defaultdict(list)
        for item in all_items:
            grouped_items[item.checklist_id].append(item)

        # Step 4: Sort and limit
        result: Dict[uuid.UUID, List[CheckListItem]] = {}
        for checklist_id, items in grouped_items.items():
            checklist = checklist_map[checklist_id]
            if checklist.checked_items_seperated:
                # First sort by checked state, then by index
                items.sort(key=lambda item: (item.state.checked, item.position.index))
            else:
                items.sort(key=lambda item: item.position.index)
            result[checklist_id] = items[:limit_per_checklist]

        return result

    async def list_multiple_checklist_items(
        self,
        checklist_ids: List[uuid.UUID],
        limit_per_checklist: PositiveInt = 12,
        checked: Optional[bool] = None,
    ) -> Dict[uuid.UUID, CheckListPreview]:
        """The board previews of several cards. Cards without items are left out.

        Which rows a preview shows depends on the item list rules (subitems, collapsed
        sections), so only the few columns those rules read are loaded for every item,
        ``preview_window`` picks, and just the picked items are loaded in full.
        """
        query = (
            select(
                CheckListItem.checklist_id,
                CheckList.checked_items_seperated,
                CheckListItem.id,
                CheckListItem.kind,
                CheckListItem.collapsed,
                CheckListItemPosition.index,
                CheckListItemPosition.indentation,
                CheckListItemState.checked,
            )
            .select_from(CheckListItem)
            .join(CheckList, CheckList.id == CheckListItem.checklist_id)
            .join(
                CheckListItemPosition,
                CheckListItemPosition.checklist_item_id == CheckListItem.id,
            )
            .join(
                CheckListItemState,
                CheckListItemState.checklist_item_id == CheckListItem.id,
            )
            .where(col(CheckListItem.checklist_id).in_(checklist_ids))
            .where(col(CheckListItem.deleted_at).is_(None))
        )
        separated: Dict[uuid.UUID, bool] = {}
        rows: Dict[uuid.UUID, List[_PreviewRow]] = defaultdict(list)
        for cl_id, is_separated, *columns in (await self.session.execute(query)).all():
            separated[cl_id] = bool(is_separated)
            rows[cl_id].append(_PreviewRow(*columns))

        picked: Dict[uuid.UUID, List[uuid.UUID]] = {}
        result: Dict[uuid.UUID, CheckListPreview] = {}
        for cl_id, card_rows in rows.items():
            tree = ItemTree(card_rows)
            window = preview_window(
                tree, limit_per_checklist, separated[cl_id], checked
            )
            if not window:
                continue
            picked[cl_id] = [row.id for row in window]
            result[cl_id] = preview = CheckListPreview(items=[])
            for row in tree.items:
                heading = tree.heading[row.id]
                counts = [preview]
                if heading is not None:
                    counts.append(
                        preview.sections.setdefault(heading.id, SectionCounts())
                    )
                if is_heading(row):
                    continue
                for count in counts:
                    count.item_count += 1
                    count.item_checked_count += int(row.checked)

        items: Dict[uuid.UUID, CheckListItem] = {}
        ids = [item_id for card_ids in picked.values() for item_id in card_ids]
        for start in range(0, len(ids), _ID_CHUNK):
            chunk = await self.session.exec(
                select(CheckListItem).where(
                    col(CheckListItem.id).in_(ids[start : start + _ID_CHUNK])
                )
            )
            items.update((item.id, item) for item in chunk.unique().all())
        for cl_id, card_ids in picked.items():
            result[cl_id].items = [items[i] for i in card_ids if i in items]
        return result
