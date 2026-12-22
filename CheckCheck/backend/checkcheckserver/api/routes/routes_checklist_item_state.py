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
    CheckListItemsSetChecked,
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
    CheckListSectionRef,
)

from checkcheckserver.api.routes.routes_checklist_item import (
    BulkItemOpResult,
    bulk_item_op_result,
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
from checkcheckserver.log import get_logger
from checkcheckserver.db.sync_notification import SyncNotifiationCRUD
from checkcheckserver.model.sync_notifications import SyncNotification

config = Config()


log = get_logger()


fast_api_checklist_item_state_router: APIRouter = APIRouter()


@fast_api_checklist_item_state_router.get(
    "/checklist/{checklist_id}/item/{checklist_item_id}/state",
    response_model=CheckListItemStateWithoutChecklistID,
    description=f"Get the checked value for a specific checklist item",
    dependencies=[Depends(verify_item_belongs_to_checklist)],
)
async def get_checklist_item_checked_state(
    checklist_item_id: uuid.UUID,
    checklist_access: UserChecklistAccess = Security(
        require_checklist_permission(ChecklistAccessLevel.view)
    ),
    checklist_item_state_crud: CheckListItemStateCRUD = Depends(
        CheckListItemStateCRUD.get_crud
    ),
) -> CheckListItemStateWithoutChecklistID:
    return await checklist_item_state_crud.get_checklist_item_state(
        checklist_item_id=checklist_item_id,
        raise_if_checklist_item_does_not_exists=HTTPException(status_code=status.HTTP_404_NOT_FOUND),
    )


@fast_api_checklist_item_state_router.patch(
    "/checklist/{checklist_id}/item/{checklist_item_id}/state",
    response_model=CheckListItemStateWithoutChecklistID,
    description=(
        "Set the checked value for a specific checklist item. Has no effect on a "
        "heading."
    ),
)
async def set_checklist_item_checked_state(
    val: CheckListItemStateUpdate,
    checklist_item_id: uuid.UUID,
    item: CheckListItem = Depends(verify_item_belongs_to_checklist),
    checklist_access: UserChecklistAccess = Security(
        require_checklist_permission(ChecklistAccessLevel.check)
    ),
    checklist_item_state_crud: CheckListItemStateCRUD = Depends(
        CheckListItemStateCRUD.get_crud
    ),
    sync_crud: SyncNotifiationCRUD = Depends(SyncNotifiationCRUD.get_crud),
) -> CheckListItemStateWithoutChecklistID:
    if item.kind == "heading":
        # Not an error: a tick queued offline may meet an item that has become a
        # heading in the meantime.
        return item.state
    result = await checklist_item_state_crud.update(update_obj=val, id_=checklist_item_id)
    await sync_crud.create(SyncNotification(
        cl_id=checklist_access.checklist.id,
        cli_id=checklist_item_id,
        upd_prop="item_state",
    ))
    return result


@fast_api_checklist_item_state_router.post(
    "/checklist/{checklist_id}/items/uncheck-all",
    response_model=BulkItemOpResult,
    description=(
        "Uncheck every currently-checked item of a checklist in a single "
        "operation, or only those of one section. Requires 'check'. "
        "Offline-safe (one outbox op) and trivially "
        "idempotent on replay."
    ),
)
async def uncheck_all_items(
    section: Optional[CheckListSectionRef] = Body(default=None),
    checklist_access: UserChecklistAccess = Security(
        require_checklist_permission(ChecklistAccessLevel.check)
    ),
    checklist_item_state_crud: CheckListItemStateCRUD = Depends(
        CheckListItemStateCRUD.get_crud
    ),
    checklist_item_crud: CheckListItemCRUD = Depends(CheckListItemCRUD.get_crud),
    sync_crud: SyncNotifiationCRUD = Depends(SyncNotifiationCRUD.get_crud),
) -> BulkItemOpResult:
    return await apply_set_all_items_checked(
        False,
        checklist_access.checklist.id,
        section,
        checklist_item_state_crud,
        checklist_item_crud,
        sync_crud,
    )


@fast_api_checklist_item_state_router.post(
    "/checklist/{checklist_id}/items/check-all",
    response_model=BulkItemOpResult,
    description=(
        "Check every currently-unchecked item of a checklist in a single "
        "operation, or only those of one section. Requires 'check'. "
        "Offline-safe (one outbox op) and trivially "
        "idempotent on replay."
    ),
)
async def check_all_items(
    section: Optional[CheckListSectionRef] = Body(default=None),
    checklist_access: UserChecklistAccess = Security(
        require_checklist_permission(ChecklistAccessLevel.check)
    ),
    checklist_item_state_crud: CheckListItemStateCRUD = Depends(
        CheckListItemStateCRUD.get_crud
    ),
    checklist_item_crud: CheckListItemCRUD = Depends(CheckListItemCRUD.get_crud),
    sync_crud: SyncNotifiationCRUD = Depends(SyncNotifiationCRUD.get_crud),
) -> BulkItemOpResult:
    return await apply_set_all_items_checked(
        True,
        checklist_access.checklist.id,
        section,
        checklist_item_state_crud,
        checklist_item_crud,
        sync_crud,
    )


@fast_api_checklist_item_state_router.post(
    "/checklist/{checklist_id}/items/set-checked",
    response_model=BulkItemOpResult,
    description=(
        "Check or uncheck certain items together with all their subitems in a "
        "single operation. Requires 'check'. Offline-safe (one outbox op); "
        "idempotent on replay, items that no longer exist are skipped."
    ),
)
async def set_items_checked(
    body: CheckListItemsSetChecked,
    checklist_access: UserChecklistAccess = Security(
        require_checklist_permission(ChecklistAccessLevel.check)
    ),
    checklist_item_crud: CheckListItemCRUD = Depends(CheckListItemCRUD.get_crud),
    sync_crud: SyncNotifiationCRUD = Depends(SyncNotifiationCRUD.get_crud),
) -> BulkItemOpResult:
    return await apply_set_items_checked(
        checklist_access.checklist.id, body, checklist_item_crud, sync_crud
    )


async def apply_set_items_checked(
    checklist_id: uuid.UUID,
    body: CheckListItemsSetChecked,
    checklist_item_crud: CheckListItemCRUD,
    sync_crud: SyncNotifiationCRUD,
) -> BulkItemOpResult:
    """Shared by the authed route and its public link twin."""
    affected = await checklist_item_crud.set_items_checked(
        checklist_id=checklist_id, item_ids=body.item_ids, checked=body.checked
    )
    if affected:
        # One card-level poke for the whole batch (cli_id None).
        await sync_crud.create(SyncNotification(
            cl_id=checklist_id, cli_id=None, upd_prop="item_state"
        ))
    return await bulk_item_op_result(checklist_item_crud, checklist_id, affected)


async def apply_set_all_items_checked(
    checked: bool,
    checklist_id: uuid.UUID,
    section: Optional[CheckListSectionRef],
    checklist_item_state_crud: CheckListItemStateCRUD,
    checklist_item_crud: CheckListItemCRUD,
    sync_crud: SyncNotifiationCRUD,
) -> BulkItemOpResult:
    """All items of the card, or of one section. Shared by the authed routes and their
    public link twins."""
    if section is None:
        affected = await checklist_item_state_crud.set_all_items_checked(
            checklist_id=checklist_id, checked=checked
        )
    else:
        affected = await checklist_item_crud.set_section_checked(
            checklist_id=checklist_id, section_id=section.section_id, checked=checked
        )
    if affected:
        # One poke for the whole batch; the auto-appended `changes_available`
        # frame carries the current server_seq for local-first clients. `cli_id`
        # is None (card-level, not one item).
        await sync_crud.create(SyncNotification(
            cl_id=checklist_id, cli_id=None, upd_prop="item_state"
        ))
    return await bulk_item_op_result(checklist_item_crud, checklist_id, affected)
