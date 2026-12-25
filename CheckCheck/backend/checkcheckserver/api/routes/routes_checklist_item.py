from typing import Annotated, Sequence, List, Type, Optional, Dict
from datetime import datetime, timedelta, timezone
import uuid
from pydantic import PositiveInt
from fastapi import (
    Depends,
    Security,
    HTTPException,
    status,
    Query,
    Body,
    Form,
    Path,
    Response,
)
import decimal


from fastapi import Depends, APIRouter


from checkcheckserver.db.user import User

from checkcheckserver.model.checklist import (
    CheckListCreate,
    ChecklistColorScheme,
    CheckList,
    CheckListCreate,
    CheckListUpdate,
)
from checkcheckserver.db.checklist import CheckListCRUD
from checkcheckserver.db.checklist_position import (
    CheckListPosition,
    CheckListPositionCRUD,
)
from checkcheckserver.model.checklist_item_position import (
    CheckListItemPosition,
    CheckListItemPositionCreate,
    CheckListItemPositionUpdate,
    CheckListItemPositionApiCreate,
    CheckListItemPositionApiUpdate,
    CheckListItemPositionPublicWithoutChecklistID,
)
from checkcheckserver.model.checklist_item_state import (
    CheckListItemState,
    CheckListItemStateCreate,
    CheckListItemStateUpdate,
    CheckListItemStateWithoutChecklistID,
)
from checkcheckserver.db.checklist_collaborator import CheckListCollaboratorCRUD
from checkcheckserver.model.checklist_collaborator import CheckListCollaborator
from checkcheckserver.db.checklist_item_position import CheckListItemPositionCRUD
from checkcheckserver.db.checklist_item_state import CheckListItemStateCRUD
from checkcheckserver.db.checklist_item import CheckListItemCRUD
from checkcheckserver.model.checklist_item import (
    CheckListItem,
    CheckListItemCreateAPI,
    CheckListItemUpdate,
    CheckListItemCreate,
    CheckListItemRead,
    CheckListItemSetKind,
    CheckListSectionRef,
)

from checkcheckserver.config import Config
from checkcheckserver.api.auth.security import (
    user_is_admin,
    user_is_usermanager,
    get_current_user,
)

from checkcheckserver.api.access import (
    user_has_checklist_access,
    require_checklist_permission,
    ChecklistAccessLevel,
    checklist_ids_with_access,
    UserChecklistAccess,
    verify_item_belongs_to_checklist,
)
from checkcheckserver.api.paginator import (
    PaginatedResponse,
    create_query_params_class,
    QueryParamsInterface,
)

config = Config()

from checkcheckserver.log import get_logger
from checkcheckserver.model.checklist import CheckList
from checkcheckserver.db.sync_notification import SyncNotifiationCRUD
from checkcheckserver.model.sync_notifications import SyncNotification

log = get_logger()


fast_api_checklist_item_router: APIRouter = APIRouter()

CheckListItemQueryParams: Type[QueryParamsInterface] = create_query_params_class(
    CheckList, no_ordering=True
)


from pydantic import BaseModel, Field


class SectionCountsRead(BaseModel):
    """Item counts of one section over all its items, loaded or not."""

    model_config = {"from_attributes": True}

    item_count: int = Field(default=0)
    item_checked_count: int = Field(default=0)


class CheckListsItemPreview(BaseModel):
    items: List[CheckListItemRead] = Field(
        description="The first rows of the card, headings included. Can exceed the "
        "limit by the headings and items the shown rows belong to."
    )
    sections: Dict[uuid.UUID, SectionCountsRead] = Field(
        default_factory=dict,
        description="Counts per section, by the id of its heading.",
    )
    item_count: int = Field(
        default=0, description="Total count of checklist items in the backend."
    )
    item_checked_count: int = Field(
        default=0, description="Total count of checked checklist items in the backend."
    )
    item_unchecked_count: int = Field(
        default=0,
        description="Total count of unchecked checklist items in the backend.",
    )


class BulkItemOpResult(BaseModel):
    """Result of a bulk item operation (uncheck-all / delete-checked).

    Carries the fresh authoritative item counts so an online caller can reconcile
    immediately; an offline caller ignores the body and reconciles via the delta
    pull's preview-count refresh.
    """

    affected: int = Field(
        default=0, description="Number of items changed by the operation."
    )
    item_count: int = Field(
        default=0, description="Total count of live checklist items after the op."
    )
    item_checked_count: int = Field(
        default=0, description="Total count of checked items after the op."
    )
    item_unchecked_count: int = Field(
        default=0, description="Total count of unchecked items after the op."
    )


def require_item_update_permission(
    update: CheckListItemUpdate, checklist_access: UserChecklistAccess
) -> None:
    """Item PATCH, authed and public: the route lets 'check' in, because folding a
    section is a display flag on the card like ``checked_items_collapsed``. Any other
    field is content and needs 'edit'."""
    if update.model_fields_set == {"collapsed"}:
        return
    if not checklist_access.has_at_least(ChecklistAccessLevel.edit):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Editing an item requires 'edit' permission.",
        )


async def bulk_item_op_result(
    checklist_item_crud: CheckListItemCRUD, checklist_id: uuid.UUID, affected: int
) -> BulkItemOpResult:
    """The response of every bulk item endpoint: affected rows plus fresh counts."""
    return BulkItemOpResult(
        affected=affected,
        item_count=await checklist_item_crud.count(checklist_id),
        item_checked_count=await checklist_item_crud.count(
            checklist_id, checked=True
        ),
        item_unchecked_count=await checklist_item_crud.count(
            checklist_id, checked=False
        ),
    )


@fast_api_checklist_item_router.get(
    "/item",
    response_model=Dict[uuid.UUID, CheckListsItemPreview],
    description=f"List first items of all or certain checklists. This should only be used as a bootstrap endpoint to initaly create an overview panel of all checklists. Therefor the maximum items count per checklist is limited to 32.",
)
async def list_items(
    checklist_ids: Optional[List[uuid.UUID]] = Query(
        default_factory=list,
        description="Only return certain checklist items by id. If left empty all checklists will be returned.",
    ),
    checked: Optional[bool] = Query(None),
    limit_per_checklist: Annotated[int | None, Query(lt=24)] = 9,
    checklist_item_crud: CheckListItemCRUD = Depends(CheckListItemCRUD.get_crud),
    checklist_ids_with_user_access: List[uuid.UUID] = Depends(
        checklist_ids_with_access
    ),
    current_user: User = Depends(get_current_user),
) -> Dict[uuid.UUID, CheckListsItemPreview]:
    # This is the board's bootstrap overview: the client asks for previews of the
    # cards it currently holds, in batches. That set goes stale as a NORMAL event
    # in a shared app (a collaborator deletes a card, an owner revokes a share),
    # and 403ing the whole batch over one such id would blank the previews of
    # every other card in it. So filter to what the caller may see and silently
    # omit the rest: the response never mentions the omitted ids, so this leaks
    # nothing, and the client learns the card is gone from the delta feed.
    # The single-checklist routes below keep their hard 403 (that is the surface
    # an IDOR check cares about).
    if checklist_ids:
        accessible = set(checklist_ids_with_user_access)
        checklist_ids = [cl_id for cl_id in checklist_ids if cl_id in accessible]
        if not checklist_ids:
            return {}
    else:
        checklist_ids = checklist_ids_with_user_access
    preview_per_checklist = await checklist_item_crud.list_multiple_checklist_items(
        checklist_ids=checklist_ids,
        checked=checked,
        limit_per_checklist=limit_per_checklist,
    )
    result = {}
    for id, preview in preview_per_checklist.items():
        result[id] = CheckListsItemPreview(
            items=preview.items,
            sections=preview.sections,
            item_count=preview.item_count,
            item_checked_count=preview.item_checked_count,
            item_unchecked_count=preview.item_count - preview.item_checked_count,
        )
    return result


@fast_api_checklist_item_router.get(
    "/checklist/{checklist_id}/item",
    response_model=PaginatedResponse[CheckListItemRead],
    description=f"List all items of a certain checklist.",
)
async def list_checklist_items(
    checklist_id: uuid.UUID,
    checked: Optional[bool] = Query(None),
    checklist_access: UserChecklistAccess = Security(
        require_checklist_permission(ChecklistAccessLevel.view)
    ),
    checklist_item_crud: CheckListItemCRUD = Depends(CheckListItemCRUD.get_crud),
    pagination: QueryParamsInterface = Depends(CheckListItemQueryParams),
    current_user: User = Depends(get_current_user),
) -> PaginatedResponse[CheckListItemRead]:
    result_items = await checklist_item_crud.list(
        checklist_id=checklist_id,
        checked=checked,
        pagination=pagination,
    )
    return PaginatedResponse(
        total_count=await checklist_item_crud.count(
            checklist_id=checklist_id,
            checked=checked,
            include_headings=True,
        ),
        offset=pagination.offset,
        count=len(result_items),
        items=result_items,
    )


@fast_api_checklist_item_router.get(
    "/checklist/{checklist_id}/item/{checklist_item_id}",
    response_model=CheckListItemRead,
    description=f"Get a certain checklist.",
    dependencies=[Depends(verify_item_belongs_to_checklist)],
)
async def get_checklist_item(
    checklist_item_id: uuid.UUID,
    checklist_access: UserChecklistAccess = Security(
        require_checklist_permission(ChecklistAccessLevel.view)
    ),
    checklist_item_crud: CheckListItemCRUD = Depends(CheckListItemCRUD.get_crud),
    current_user: User = Depends(get_current_user),
) -> CheckListItemRead:
    return await checklist_item_crud.get(
        id_=checklist_item_id,
        raise_exception_if_none=HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Item with id {checklist_item_id} does not exist.",
        ),
    )


@fast_api_checklist_item_router.post(
    "/checklist/{checklist_id}/item",
    response_model=CheckListItemRead,
    description=f"Create new item in existing checklist.",
)
async def create_checklist_item(
    checklist_item_create: CheckListItemCreateAPI,
    checklist_access: UserChecklistAccess = Security(
        require_checklist_permission(ChecklistAccessLevel.edit)
    ),
    checklist_item_crud: CheckListItemCRUD = Depends(CheckListItemCRUD.get_crud),
    checklist_item_pos_crud: CheckListItemPositionCRUD = Depends(
        CheckListItemPositionCRUD.get_crud
    ),
    checklist_item_state_crud: CheckListItemStateCRUD = Depends(
        CheckListItemStateCRUD.get_crud
    ),
    sync_crud: SyncNotifiationCRUD = Depends(SyncNotifiationCRUD.get_crud),
    current_user: User = Depends(get_current_user),
) -> CheckListItemRead:
    checklist_id = checklist_access.checklist.id
    # Idempotent create (WI-3): the client may supply the item's UUID so an outbox
    # replay doesn't duplicate it. If an item with that id already exists, don't
    # create a second one.
    if checklist_item_create.id is not None:
        existing = await checklist_item_crud.get(
            id_=checklist_item_create.id, include_deleted=True
        )
        if existing is not None:
            if existing.checklist_id != checklist_id:
                # The id is taken by an item in another card — a UUID collision,
                # not a replay. Terminal for the outbox.
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail=f"Item id '{checklist_item_create.id}' already exists.",
                )
            if existing.deleted_at is not None:
                # Re-creating a since-tombstoned item must not resurrect it.
                raise HTTPException(
                    status_code=status.HTTP_410_GONE,
                    detail=f"Item '{checklist_item_create.id}' has been deleted.",
                )
            # Same card, still live → replay. Return the existing item unchanged.
            return await checklist_item_crud.get(checklist_item_create.id)
    new_checklist_item_id = checklist_item_create.id or uuid.uuid4()
    if checklist_item_create.position is None:
        checklist_item_create.position = CheckListItemPositionApiCreate()
    if checklist_item_create.position.index is None:
        last_checklist_item_pos = await checklist_item_pos_crud.get_last(
            checklist_access.checklist.id
        )
        # https://0.30000000000000004.com/#python-3
        checklist_item_create.position.index = (
            float(
                decimal.Decimal(str(last_checklist_item_pos.index))
                + decimal.Decimal(str(0.4))
            )
            if last_checklist_item_pos is not None
            else 0.4
        )

    checklist_item_position = CheckListItemPositionCreate(
        checklist_item_id=new_checklist_item_id,
        **checklist_item_create.position.model_dump(),
    )
    if checklist_item_create.state is None:
        checklist_item_state = CheckListItemStateCreate(
            checklist_item_id=new_checklist_item_id, checked=False
        )
    else:
        checklist_item_state = CheckListItemStateCreate(
            checklist_item_id=new_checklist_item_id,
            **checklist_item_create.state.model_dump(),
        )

    checklist_item = CheckListItemCreate(
        id=new_checklist_item_id,
        checklist_id=checklist_id,
        **checklist_item_create.model_dump(exclude=["position", "state", "id"]),
    )

    # Stage the item + its position + its state and commit them in ONE transaction
    # (review finding 6). Committing each separately left a crash window where an
    # item existed with no position/state — invisible forever (every read path
    # inner-joins both) and un-replayable (the response model rejects a null
    # state/position). They share the same request-scoped session.
    checklist_item_crud.stage_create(checklist_item)
    checklist_item_pos_crud.stage_create(checklist_item_position)
    checklist_item_state_crud.stage_create(checklist_item_state)
    await checklist_item_crud.session.commit()
    await sync_crud.create(SyncNotification(
        cl_id=checklist_id, cli_id=new_checklist_item_id, upd_prop="item_created"
    ))
    return await checklist_item_crud.get(new_checklist_item_id)


@fast_api_checklist_item_router.patch(
    "/checklist/{checklist_id}/item/{checklist_item_id}",
    response_model=CheckListItemRead,
    description=(
        "Update an existing item in a checklist. 'collapsed' requires 'check', "
        "everything else 'edit'."
    ),
)
async def update_checklist_item(
    checklist_item_id: uuid.UUID,
    checklist_item_update: CheckListItemUpdate,
    checklist_access: UserChecklistAccess = Security(
        require_checklist_permission(ChecklistAccessLevel.check)
    ),
    checklist_item_crud: CheckListItemCRUD = Depends(CheckListItemCRUD.get_crud),
    sync_crud: SyncNotifiationCRUD = Depends(SyncNotifiationCRUD.get_crud),
    current_user: User = Depends(get_current_user),
) -> CheckListItemRead:
    require_item_update_permission(checklist_item_update, checklist_access)
    checklist_id = checklist_access.checklist.id
    checklist_item_not_exists_error = HTTPException(
        status_code=status.HTTP_404_NOT_FOUND,
        detail="Item with id {checklist_item_id} does not exist.",
    )
    db_item: CheckListItem = await checklist_item_crud.get(
        id_=checklist_item_id,
        raise_exception_if_none=checklist_item_not_exists_error,
        include_deleted=True,
    )
    if db_item.checklist_id != checklist_id:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Item with id {checklist_item_id} not existing in checklist with id {checklist_id}",
        )
    if db_item.deleted_at is not None:
        # A stale edit must not resurrect a tombstoned item (WI-2). 410 Gone is
        # terminal for the outbox.
        raise HTTPException(
            status_code=status.HTTP_410_GONE,
            detail=f"Item '{checklist_item_id}' has been deleted.",
        )
    db_item: CheckListItem = await checklist_item_crud.update(
        checklist_item_update,
        id_=checklist_item_id,
        raise_exception_if_not_exists=checklist_item_not_exists_error,
    )
    await sync_crud.create(SyncNotification(
        cl_id=checklist_id, cli_id=checklist_item_id, upd_prop="item_text"
    ))
    return db_item


@fast_api_checklist_item_router.delete(
    "/checklist/{checklist_id}/item/{checklist_item_id}",
    description="Delete an existing item from a checklist. Its subitems stay and become normal items.",
    response_model=bool,
)
async def delete_checklist_item(
    checklist_item_id: uuid.UUID,
    checklist_access: UserChecklistAccess = Security(
        require_checklist_permission(ChecklistAccessLevel.edit)
    ),
    checklist_item_crud: CheckListItemCRUD = Depends(CheckListItemCRUD.get_crud),
    sync_crud: SyncNotifiationCRUD = Depends(SyncNotifiationCRUD.get_crud),
    current_user: User = Depends(get_current_user),
) -> bool:
    checklist_id = checklist_access.checklist.id
    checklist_item_not_exists_error = HTTPException(
        status_code=status.HTTP_404_NOT_FOUND,
        detail="Item with id {checklist_item_id} does not exist.",
    )
    # Fetch tombstone-aware: a re-delete (outbox replay) of an already-deleted
    # item is idempotent success, not an error.
    db_item: CheckListItem = await checklist_item_crud.get(
        id_=checklist_item_id,
        raise_exception_if_none=checklist_item_not_exists_error,
        include_deleted=True,
    )
    if db_item.checklist_id != checklist_id:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Item with id {checklist_item_id} not existing in checklist with id {checklist_id}",
        )
    if db_item.deleted_at is not None:
        # Already tombstoned — nothing to do, no duplicate sync poke.
        return True
    # Soft delete (WI-2): tombstone the item so the removal reaches offline
    # clients and cannot be resurrected by a stale edit. State/position children
    # are left in place, masked by this tombstone.
    # Its subitems stay and become normal items.
    await checklist_item_crud.delete_item(
        checklist_id=checklist_id, item_id=checklist_item_id
    )
    await sync_crud.create(SyncNotification(
        cl_id=checklist_id, cli_id=checklist_item_id, upd_prop="item_deleted"
    ))
    return True


@fast_api_checklist_item_router.post(
    "/checklist/{checklist_id}/items/delete-checked",
    response_model=BulkItemOpResult,
    description=(
        "Soft-delete every currently-checked item of a checklist in a single "
        "operation, or only those of one section. Headings stay. Unchecked subitems "
        "of a deleted item stay and become normal items. Requires 'edit'. Offline-safe (one outbox op); idempotent on "
        "replay (already-tombstoned items are skipped)."
    ),
)
async def delete_checked_items(
    section: Optional[CheckListSectionRef] = Body(default=None),
    checklist_access: UserChecklistAccess = Security(
        require_checklist_permission(ChecklistAccessLevel.edit)
    ),
    checklist_item_crud: CheckListItemCRUD = Depends(CheckListItemCRUD.get_crud),
    sync_crud: SyncNotifiationCRUD = Depends(SyncNotifiationCRUD.get_crud),
) -> BulkItemOpResult:
    return await apply_delete_checked_items(
        checklist_access.checklist.id, section, checklist_item_crud, sync_crud
    )


async def apply_delete_checked_items(
    checklist_id: uuid.UUID,
    section: Optional[CheckListSectionRef],
    checklist_item_crud: CheckListItemCRUD,
    sync_crud: SyncNotifiationCRUD,
) -> BulkItemOpResult:
    """Shared by the authed route and its public link twin."""
    affected = await checklist_item_crud.delete_checked_items(
        checklist_id=checklist_id, section_id=section.section_id if section else None
    )
    if affected:
        # One poke for the whole batch; the auto-appended `changes_available`
        # frame carries the current server_seq for local-first clients. `cli_id`
        # is None (card-level, not one item).
        await sync_crud.create(SyncNotification(
            cl_id=checklist_id, cli_id=None, upd_prop="item_deleted"
        ))
    return await bulk_item_op_result(checklist_item_crud, checklist_id, affected)


@fast_api_checklist_item_router.post(
    "/checklist/{checklist_id}/items/delete-section",
    response_model=BulkItemOpResult,
    description=(
        "Soft-delete a heading together with all items of its section, checked or "
        "not. To delete only the heading, delete it like an item: its items then "
        "join the section above. Requires 'edit'. Offline-safe (one outbox op); "
        "idempotent on replay."
    ),
)
async def delete_section(
    section: CheckListSectionRef,
    checklist_access: UserChecklistAccess = Security(
        require_checklist_permission(ChecklistAccessLevel.edit)
    ),
    checklist_item_crud: CheckListItemCRUD = Depends(CheckListItemCRUD.get_crud),
    sync_crud: SyncNotifiationCRUD = Depends(SyncNotifiationCRUD.get_crud),
) -> BulkItemOpResult:
    return await apply_delete_section(
        checklist_access.checklist.id, section, checklist_item_crud, sync_crud
    )


async def apply_delete_section(
    checklist_id: uuid.UUID,
    section: CheckListSectionRef,
    checklist_item_crud: CheckListItemCRUD,
    sync_crud: SyncNotifiationCRUD,
) -> BulkItemOpResult:
    """Shared by the authed route and its public link twin."""
    affected = await checklist_item_crud.delete_section(
        checklist_id=checklist_id, section_id=section.section_id
    )
    if affected:
        await sync_crud.create(SyncNotification(
            cl_id=checklist_id, cli_id=None, upd_prop="item_deleted"
        ))
    return await bulk_item_op_result(checklist_item_crud, checklist_id, affected)


@fast_api_checklist_item_router.post(
    "/checklist/{checklist_id}/items/set-kind",
    response_model=BulkItemOpResult,
    description=(
        "Turn an item into a heading or a heading into an item, optionally with a new "
        "text. A new heading loses its tick, and subitems right below it become normal "
        "items. Requires 'edit'. Offline-safe (one outbox op); idempotent on replay, "
        "an item that no longer exists is skipped."
    ),
)
async def set_item_kind(
    body: CheckListItemSetKind,
    checklist_access: UserChecklistAccess = Security(
        require_checklist_permission(ChecklistAccessLevel.edit)
    ),
    checklist_item_crud: CheckListItemCRUD = Depends(CheckListItemCRUD.get_crud),
    sync_crud: SyncNotifiationCRUD = Depends(SyncNotifiationCRUD.get_crud),
) -> BulkItemOpResult:
    return await apply_set_item_kind(
        checklist_access.checklist.id, body, checklist_item_crud, sync_crud
    )


async def apply_set_item_kind(
    checklist_id: uuid.UUID,
    body: CheckListItemSetKind,
    checklist_item_crud: CheckListItemCRUD,
    sync_crud: SyncNotifiationCRUD,
) -> BulkItemOpResult:
    """Shared by the authed route and its public link twin."""
    affected = await checklist_item_crud.set_item_kind(
        checklist_id=checklist_id, item_id=body.item_id, kind=body.kind, text=body.text
    )
    if affected:
        # Card-level: the items below may have changed as well.
        await sync_crud.create(SyncNotification(
            cl_id=checklist_id, cli_id=None, upd_prop="item_position"
        ))
    return await bulk_item_op_result(checklist_item_crud, checklist_id, affected)


@fast_api_checklist_item_router.post(
    "/checklist/{checklist_id}/items/remove-duplicates",
    response_model=BulkItemOpResult,
    description=(
        "Soft-delete duplicate items of a checklist in a single operation. Items "
        "are duplicates when their text matches ignoring case and whitespace. Per "
        "group the topmost unchecked copy stays, otherwise the topmost copy. "
        "Sections are compared with each other, headings are ignored. "
        "Subitems of a removed item become normal items. "
        "Requires 'edit'. Offline-safe (one outbox op); idempotent on replay."
    ),
)
async def remove_duplicate_items(
    checklist_access: UserChecklistAccess = Security(
        require_checklist_permission(ChecklistAccessLevel.edit)
    ),
    checklist_item_crud: CheckListItemCRUD = Depends(CheckListItemCRUD.get_crud),
    sync_crud: SyncNotifiationCRUD = Depends(SyncNotifiationCRUD.get_crud),
) -> BulkItemOpResult:
    checklist_id = checklist_access.checklist.id
    affected = await checklist_item_crud.remove_duplicate_items(
        checklist_id=checklist_id
    )
    if affected:
        # One card-level poke for the whole batch (cli_id None).
        await sync_crud.create(SyncNotification(
            cl_id=checklist_id, cli_id=None, upd_prop="item_deleted"
        ))
    return await bulk_item_op_result(checklist_item_crud, checklist_id, affected)


@fast_api_checklist_item_router.post(
    "/checklist/{checklist_id}/items/sort-by-name",
    response_model=BulkItemOpResult,
    description=(
        "Sort all items of a checklist (checked and unchecked) A to Z once by "
        "rewriting their positions to 1, 2, 3, ... Each section is sorted on its "
        "own and headings keep their order. Subitems stay with their item "
        "and are sorted within it. Natural order, ignoring case, "
        "accents and whitespace; empty items go last. Manual reordering keeps "
        "working afterwards. Requires 'edit'. Offline-safe (one outbox op); "
        "idempotent on replay."
    ),
)
async def sort_items_by_name(
    checklist_access: UserChecklistAccess = Security(
        require_checklist_permission(ChecklistAccessLevel.edit)
    ),
    checklist_item_crud: CheckListItemCRUD = Depends(CheckListItemCRUD.get_crud),
    sync_crud: SyncNotifiationCRUD = Depends(SyncNotifiationCRUD.get_crud),
) -> BulkItemOpResult:
    checklist_id = checklist_access.checklist.id
    affected = await checklist_item_crud.sort_items_by_name(checklist_id=checklist_id)
    if affected:
        # One card-level poke for the whole batch (cli_id None); the legacy
        # client refetches the card on any item_position event.
        await sync_crud.create(SyncNotification(
            cl_id=checklist_id, cli_id=None, upd_prop="item_position"
        ))
    return await bulk_item_op_result(checklist_item_crud, checklist_id, affected)
