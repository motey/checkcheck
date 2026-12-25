"""Anonymous consumption surface for public URL shares (Phase 5 of card sharing).

These endpoints live under ``/public/checklist/{token}/...`` and are the *only*
routes reachable without a logged-in ``User``. Authentication is by capability:
``resolve_public_checklist_access`` turns the path ``token`` into a
``UserChecklistAccess`` carrying an anonymous principal and the link's level, so
the very same ``has_at_least`` guards used on the authed surface apply here. The
existing authed routes are untouched — ``get_current_user`` stays mandatory there.

Anonymous visitors render a card with the **owner's** per-user settings (position,
labels), since an anonymous visitor has no per-user rows of their own. Writes
(check/edit links) emit the normal sync notifications; the fan-out resolves owner
+ collaborators + active public tokens, so authed users and other anonymous
viewers all see the change live.
"""

import datetime
import uuid
import decimal
from typing import Type, Optional

from fastapi import APIRouter, Depends, Security, HTTPException, status, Query, Header
from pydantic import BaseModel, Field

from checkcheckserver.config import Config
from checkcheckserver.log import get_logger

from checkcheckserver.db.user import User
from checkcheckserver.api.auth.security import get_current_user
from checkcheckserver.api.access import (
    resolve_public_checklist_access,
    require_public_checklist_permission,
    verify_item_belongs_to_public_checklist,
    link_is_resolvable,
    attach_my_permission,
    scope_position_to_caller,
    ChecklistAccessLevel,
    UserChecklistAccess,
)
from checkcheckserver.api.share_password import (
    verify_share_password,
    verify_share_grant,
    make_share_grant,
    GRANT_TTL_SECONDS,
)
from checkcheckserver.api.routes.routes_checklist_share import (
    require_public_links_enabled,
)
from checkcheckserver.api.routes.routes_checklist_item import (
    BulkItemOpResult,
    apply_delete_checked_items,
    apply_delete_section,
    apply_set_item_kind,
    require_item_update_permission,
)
from checkcheckserver.api.routes.routes_checklist_item_pos import (
    apply_set_item_positions,
)
from checkcheckserver.api.routes.routes_checklist_item_state import (
    apply_set_all_items_checked,
    apply_set_items_checked,
)
from checkcheckserver.api.share_ops import ensure_position
from checkcheckserver.model.checklist import CheckListApiWithSubObj
from checkcheckserver.db.checklist import CheckListCRUD
from checkcheckserver.db.checklist_label import ChecklistLabelCRUD
from checkcheckserver.db.checklist_position import CheckListPositionCRUD
from checkcheckserver.db.checklist_collaborator import CheckListCollaboratorCRUD
from checkcheckserver.db.checklist_public_share import CheckListPublicShareCRUD
from checkcheckserver.db.checklist_item import CheckListItemCRUD
from checkcheckserver.db.checklist_item_state import CheckListItemStateCRUD
from checkcheckserver.db.checklist_item_position import CheckListItemPositionCRUD
from checkcheckserver.model.checklist_item import (
    CheckListItem,
    CheckListItemRead,
    CheckListItemCreateAPI,
    CheckListItemCreate,
    CheckListItemUpdate,
    CheckListItemSetKind,
    CheckListSectionRef,
)
from checkcheckserver.model.checklist_item_position import (
    CheckListItemPositionsBulkUpdate,
    CheckListItemPositionCreate,
    CheckListItemPositionApiCreate,
    CheckListItemPositionApiUpdate,
    CheckListItemPositionUpdate,
    CheckListItemPositionPublicWithoutChecklistID,
)
from checkcheckserver.model.checklist_item_state import (
    CheckListItemsSetChecked,
    CheckListItemStateCreate,
    CheckListItemStateUpdate,
    CheckListItemStateWithoutChecklistID,
)
from checkcheckserver.api.paginator import (
    PaginatedResponse,
    create_query_params_class,
    QueryParamsInterface,
)
from checkcheckserver.model.checklist import CheckList
from checkcheckserver.db.sync_notification import SyncNotifiationCRUD
from checkcheckserver.model.sync_notifications import SyncNotification

config = Config()
log = get_logger()

fast_api_checklist_public_router: APIRouter = APIRouter()

CheckListItemPublicQueryParams: Type[QueryParamsInterface] = create_query_params_class(
    CheckList, no_ordering=True
)


def _utcnow() -> datetime.datetime:
    return datetime.datetime.now(datetime.timezone.utc).replace(tzinfo=None)


async def _public_card_response(
    checklist: CheckList,
    scope_to_user_id: uuid.UUID,
    my_level: ChecklistAccessLevel,
    checklist_label_crud: ChecklistLabelCRUD,
    checklist_position_crud: CheckListPositionCRUD,
) -> CheckListApiWithSubObj:
    """Finish a checklist ORM object into the card DTO this surface returns.

    ``CheckList.position`` and ``CheckList.labels`` are both per-user, and the
    eager loads collapse every collaborator's rows into one arbitrary slot, so
    every route returning a card has to re-scope them. ``scope_to_user_id`` is the
    **owner** on the anonymous routes (an anonymous visitor has no per-user rows)
    and the joining user on ``join_public_checklist``.

    scope_position_to_caller uses set_committed_value rather than plain
    assignment: the position relationship has delete-orphan cascade, so
    re-pointing it would orphan the arbitrarily joined-loaded row, and the labels
    query's autoflush (or any later commit) would then DELETE another
    collaborator's position row.
    """
    owner_position = await checklist_position_crud.get(
        checklist_id=checklist.id, user_id=scope_to_user_id
    )
    scope_position_to_caller(checklist, owner_position)
    await checklist_label_crud.scope_labels_to_caller([checklist], scope_to_user_id)
    if my_level != ChecklistAccessLevel.owner and scope_to_user_id == checklist.owner_id:
        # Anonymous: a label somebody else shares with the owner is not theirs to publish.
        checklist.labels = [
            label for label in checklist.labels if label.owner_id == checklist.owner_id
        ]
    # For an anonymous caller this is the link's level and never "owner".
    attach_my_permission(checklist, my_level)
    return checklist


class UnlockRequest(BaseModel):
    password: str = Field(description="The link's passphrase.")


class PublicCheckListUpdate(BaseModel):
    """The fields an anonymous visitor may change on a publicly shared card.

    Deliberately narrower than ``CheckListUpdate``: a link is a capability handed
    to whoever holds the URL, so it may edit the content it exists to share
    (``name``, ``text``) and the one display flag that is stored on the card
    rather than per-user (``checked_items_collapsed``), and nothing else.
    ``color_id``, ``checked_items_seperated`` and ``suggest_existing_items`` are
    the owner's settings for the card and stay owner-only.
    """

    name: Optional[str] = None
    text: Optional[str] = None
    checked_items_collapsed: Optional[bool] = None


class UnlockResult(BaseModel):
    grant: str = Field(
        description=(
            "Short-lived signed grant. Replay it on subsequent calls via the "
            "'X-Share-Grant' header or '?share_grant=' query so you don't resend "
            "the passphrase."
        ),
    )
    expires_in: int = Field(description="Grant lifetime in seconds.")


@fast_api_checklist_public_router.get(
    "/public/checklist/{token}",
    response_model=CheckListApiWithSubObj,
    description="Open a publicly shared checklist (anonymous). Renders with the owner's per-user settings.",
)
async def get_public_checklist(
    checklist_access: UserChecklistAccess = Depends(resolve_public_checklist_access),
    checklist_crud: CheckListCRUD = Depends(CheckListCRUD.get_crud),
    checklist_label_crud: ChecklistLabelCRUD = Depends(ChecklistLabelCRUD.get_crud),
    checklist_position_crud: CheckListPositionCRUD = Depends(
        CheckListPositionCRUD.get_crud
    ),
) -> CheckListApiWithSubObj:
    checklist_id = checklist_access.checklist.id
    owner_id = checklist_access.checklist.owner_id
    checklist = await checklist_crud.get(
        id_=checklist_id,
        raise_exception_if_none=HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="This public link is not available.",
        ),
    )
    # An anonymous visitor has no per-user rows, so render with the owner's:
    # their card position/collapse settings and their private label set.
    return await _public_card_response(
        checklist,
        scope_to_user_id=owner_id,
        my_level=checklist_access.permission_level(),
        checklist_label_crud=checklist_label_crud,
        checklist_position_crud=checklist_position_crud,
    )


@fast_api_checklist_public_router.patch(
    "/public/checklist/{token}",
    response_model=CheckListApiWithSubObj,
    description=(
        "Update a publicly shared checklist (anonymous). 'name' and 'text' "
        "require an edit link; 'checked_items_collapsed' requires a check link."
    ),
)
async def update_public_checklist(
    body: PublicCheckListUpdate,
    checklist_access: UserChecklistAccess = Security(
        require_public_checklist_permission(ChecklistAccessLevel.check)
    ),
    checklist_crud: CheckListCRUD = Depends(CheckListCRUD.get_crud),
    checklist_label_crud: ChecklistLabelCRUD = Depends(ChecklistLabelCRUD.get_crud),
    checklist_position_crud: CheckListPositionCRUD = Depends(
        CheckListPositionCRUD.get_crud
    ),
    sync_crud: SyncNotifiationCRUD = Depends(SyncNotifiationCRUD.get_crud),
) -> CheckListApiWithSubObj:
    """Anonymous card edit, resolved per field rather than per route.

    The route guard is ``check`` because that is the lowest level allowed to write
    anything here: ``checked_items_collapsed`` is a display flag stored on the card
    (not per-user), and a check link already writes to the card every time somebody
    checks a box. ``name`` and ``text`` are content, so they need ``edit``, checked
    below (*before* the update runs, so a check link can never partially apply).
    """
    fields = body.model_fields_set
    if ("name" in fields or "text" in fields) and not checklist_access.has_at_least(
        ChecklistAccessLevel.edit
    ):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="This public link does not grant 'edit' permission.",
        )
    checklist_id = checklist_access.checklist.id
    result = await checklist_crud.update(
        id_=checklist_id,
        update_obj=body,
        raise_exception_if_not_exists=HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="This public link is not available.",
        ),
    )
    # Re-scope *after* the update: it commits and refreshes, so the eager-loaded
    # position is once again some arbitrary collaborator's row.
    response = await _public_card_response(
        result,
        scope_to_user_id=checklist_access.checklist.owner_id,
        my_level=checklist_access.permission_level(),
        checklist_label_crud=checklist_label_crud,
        checklist_position_crud=checklist_position_crud,
    )
    # Owner, collaborators and other anonymous viewers all refresh the card.
    await sync_crud.create(SyncNotification(cl_id=checklist_id, upd_prop="checklist"))
    return response


@fast_api_checklist_public_router.post(
    "/public/checklist/{token}/unlock",
    response_model=UnlockResult,
    dependencies=[Depends(require_public_links_enabled)],
    description=(
        "Exchange a protected link's passphrase for a short-lived grant the client "
        "replays on subsequent calls (so the passphrase never travels again)."
    ),
)
async def unlock_public_checklist(
    token: str,
    body: UnlockRequest,
    public_share_crud: CheckListPublicShareCRUD = Depends(
        CheckListPublicShareCRUD.get_crud
    ),
) -> UnlockResult:
    """Verify a passphrase and mint a grant.

    A wrong passphrase returns the **same 404** as a missing/disabled/expired link,
    so a guesser cannot use this endpoint as an oracle to confirm a link exists.
    The plaintext is read only here (POST body) and is never logged.
    """
    not_found = HTTPException(
        status_code=status.HTTP_404_NOT_FOUND,
        detail="This public link is not available.",
    )
    link = await public_share_crud.get_by_token(token)
    if not link_is_resolvable(link):
        raise not_found
    if link.password_hash is None:
        # Nothing to unlock. Distinguishable from the 404 paths, but only to a
        # caller who already holds a working unprotected token (which already
        # grants full access), so this leaks nothing new.
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="This public link is not password protected.",
        )
    if not verify_share_password(body.password, link.password_hash):
        raise not_found
    return UnlockResult(
        grant=make_share_grant(token, link.password_hash),
        expires_in=GRANT_TTL_SECONDS,
    )


@fast_api_checklist_public_router.post(
    "/public/checklist/{token}/join",
    response_model=CheckListApiWithSubObj,
    dependencies=[Depends(require_public_links_enabled)],
    description=(
        "Add a publicly shared card to your own deck as a real collaborator at the "
        "link's level (the same live card — not a copy). Requires being logged in."
    ),
)
async def join_public_checklist(
    token: str,
    current_user: User = Depends(get_current_user),
    share_grant: Optional[str] = Query(default=None),
    x_share_grant: Optional[str] = Header(default=None),
    public_share_crud: CheckListPublicShareCRUD = Depends(
        CheckListPublicShareCRUD.get_crud
    ),
    checklist_crud: CheckListCRUD = Depends(CheckListCRUD.get_crud),
    checklist_collaborator_crud: CheckListCollaboratorCRUD = Depends(
        CheckListCollaboratorCRUD.get_crud
    ),
    checklist_position_crud: CheckListPositionCRUD = Depends(
        CheckListPositionCRUD.get_crud
    ),
    checklist_label_crud: ChecklistLabelCRUD = Depends(ChecklistLabelCRUD.get_crud),
    sync_crud: SyncNotifiationCRUD = Depends(SyncNotifiationCRUD.get_crud),
) -> CheckListApiWithSubObj:
    """Self-service collaborator join via a public link.

    This is the one *authenticated* route on the otherwise-anonymous public
    surface: the ``token`` authorizes the read, but you need an account to own a
    deck slot, so ``get_current_user`` is required (logged out → 401). The token
    is resolved here (not via ``resolve_public_checklist_access``, which yields an
    anonymous principal) so the joining user's identity drives the new
    collaborator row.

    A passphrase-protected link must still be unlocked first: joining without a
    valid grant 404s exactly like resolving would, so the passphrase cannot be
    bypassed by a logged-in user who merely holds the URL.
    """
    not_found = HTTPException(
        status_code=status.HTTP_404_NOT_FOUND,
        detail="This public link is not available.",
    )
    link = await public_share_crud.get_by_token(token)
    if not link_is_resolvable(link):
        raise not_found
    if link.password_hash is not None and not verify_share_grant(
        x_share_grant or share_grant, token, link.password_hash
    ):
        raise not_found

    checklist_id = link.checklist_id
    checklist = await checklist_crud.get(id_=checklist_id)
    if checklist is None:
        raise not_found

    # Idempotent: the owner already has the card, and an existing direct share is
    # left untouched — joining a lower-level link must never downgrade them. Access
    # through a label is no direct share: joining adds one next to it.
    is_owner = checklist.owner_id == current_user.id
    existing = await checklist_collaborator_crud.get_one(
        checklist_id=checklist_id, user_id=current_user.id
    )
    if not is_owner and (existing is None or existing.direct_status is None):
        existing = await checklist_collaborator_crud.set_direct_share(
            checklist_id=checklist_id,
            user_id=current_user.id,
            permission=link.permission,
        )
        await ensure_position(
            checklist_id, current_user.id, checklist_position_crud
        )
        # owner + collaborators (now including the joiner) see the share set grow.
        await sync_crud.create(
            SyncNotification(cl_id=checklist_id, upd_prop="share_added")
        )

    # The joining user now holds the card as a real principal: "owner" if it is
    # their own card, otherwise the level on their collaborator row (join never
    # downgrades).
    if is_owner:
        my_level = ChecklistAccessLevel.owner
    else:
        my_level = existing.permission
    # Unlike the anonymous routes, the card is scoped to the *joining user* here:
    # they have their own position and labels now.
    return await _public_card_response(
        checklist,
        scope_to_user_id=current_user.id,
        my_level=my_level,
        checklist_label_crud=checklist_label_crud,
        checklist_position_crud=checklist_position_crud,
    )


@fast_api_checklist_public_router.get(
    "/public/checklist/{token}/item",
    response_model=PaginatedResponse[CheckListItemRead],
    description="List the items of a publicly shared checklist (anonymous, view).",
)
async def list_public_checklist_items(
    checklist_access: UserChecklistAccess = Security(
        require_public_checklist_permission(ChecklistAccessLevel.view)
    ),
    checklist_item_crud: CheckListItemCRUD = Depends(CheckListItemCRUD.get_crud),
    pagination: QueryParamsInterface = Depends(CheckListItemPublicQueryParams),
) -> PaginatedResponse[CheckListItemRead]:
    checklist_id = checklist_access.checklist.id
    result_items = await checklist_item_crud.list(
        checklist_id=checklist_id,
        pagination=pagination,
    )
    return PaginatedResponse(
        total_count=await checklist_item_crud.count(
            checklist_id=checklist_id, include_headings=True
        ),
        offset=pagination.offset,
        count=len(result_items),
        items=result_items,
    )


@fast_api_checklist_public_router.patch(
    "/public/checklist/{token}/item/{checklist_item_id}/state",
    response_model=CheckListItemStateWithoutChecklistID,
    description="Toggle an item's checked state on a publicly shared checklist (anonymous, check).",
)
async def set_public_checklist_item_state(
    val: CheckListItemStateUpdate,
    checklist_item_id: uuid.UUID,
    item: CheckListItem = Depends(verify_item_belongs_to_public_checklist),
    checklist_access: UserChecklistAccess = Security(
        require_public_checklist_permission(ChecklistAccessLevel.check)
    ),
    checklist_item_state_crud: CheckListItemStateCRUD = Depends(
        CheckListItemStateCRUD.get_crud
    ),
    sync_crud: SyncNotifiationCRUD = Depends(SyncNotifiationCRUD.get_crud),
) -> CheckListItemStateWithoutChecklistID:
    if item.kind == "heading":
        # See the authed twin.
        return item.state
    result = await checklist_item_state_crud.update(
        update_obj=val, id_=checklist_item_id
    )
    await sync_crud.create(
        SyncNotification(
            cl_id=checklist_access.checklist.id,
            cli_id=checklist_item_id,
            upd_prop="item_state",
        )
    )
    return result


@fast_api_checklist_public_router.post(
    "/public/checklist/{token}/item",
    response_model=CheckListItemRead,
    description="Create an item on a publicly shared checklist (anonymous, edit).",
)
async def create_public_checklist_item(
    checklist_item_create: CheckListItemCreateAPI,
    checklist_access: UserChecklistAccess = Security(
        require_public_checklist_permission(ChecklistAccessLevel.edit)
    ),
    checklist_item_crud: CheckListItemCRUD = Depends(CheckListItemCRUD.get_crud),
    checklist_item_pos_crud: CheckListItemPositionCRUD = Depends(
        CheckListItemPositionCRUD.get_crud
    ),
    checklist_item_state_crud: CheckListItemStateCRUD = Depends(
        CheckListItemStateCRUD.get_crud
    ),
    sync_crud: SyncNotifiationCRUD = Depends(SyncNotifiationCRUD.get_crud),
) -> CheckListItemRead:
    checklist_id = checklist_access.checklist.id
    # Idempotent create (WI-3): honor an optional client-supplied item UUID so a
    # retried create doesn't duplicate the item, mirroring the authed surface.
    if checklist_item_create.id is not None:
        existing = await checklist_item_crud.get(
            id_=checklist_item_create.id, include_deleted=True
        )
        if existing is not None:
            if existing.checklist_id != checklist_id:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail=f"Item id '{checklist_item_create.id}' already exists.",
                )
            if existing.deleted_at is not None:
                raise HTTPException(
                    status_code=status.HTTP_410_GONE,
                    detail=f"Item '{checklist_item_create.id}' has been deleted.",
                )
            return await checklist_item_crud.get(checklist_item_create.id)
    new_checklist_item_id = checklist_item_create.id or uuid.uuid4()
    if checklist_item_create.position is None:
        checklist_item_create.position = CheckListItemPositionApiCreate()
    if checklist_item_create.position.index is None:
        last_checklist_item_pos = await checklist_item_pos_crud.get_last(checklist_id)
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

    # One transaction, as in the authed twin: anybody reading the card in between
    # would get an item without position or state, which no response can hold.
    checklist_item_crud.stage_create(checklist_item)
    checklist_item_pos_crud.stage_create(checklist_item_position)
    checklist_item_state_crud.stage_create(checklist_item_state)
    await checklist_item_crud.session.commit()
    await sync_crud.create(
        SyncNotification(
            cl_id=checklist_id, cli_id=new_checklist_item_id, upd_prop="item_created"
        )
    )
    return await checklist_item_crud.get(new_checklist_item_id)


@fast_api_checklist_public_router.patch(
    "/public/checklist/{token}/item/{checklist_item_id}",
    response_model=CheckListItemRead,
    dependencies=[Depends(verify_item_belongs_to_public_checklist)],
    description=(
        "Edit an item on a publicly shared checklist (anonymous). 'collapsed' "
        "requires a check link, everything else an edit link."
    ),
)
async def update_public_checklist_item(
    checklist_item_id: uuid.UUID,
    checklist_item_update: CheckListItemUpdate,
    checklist_access: UserChecklistAccess = Security(
        require_public_checklist_permission(ChecklistAccessLevel.check)
    ),
    checklist_item_crud: CheckListItemCRUD = Depends(CheckListItemCRUD.get_crud),
    sync_crud: SyncNotifiationCRUD = Depends(SyncNotifiationCRUD.get_crud),
) -> CheckListItemRead:
    require_item_update_permission(checklist_item_update, checklist_access)
    checklist_id = checklist_access.checklist.id
    db_item = await checklist_item_crud.update(
        checklist_item_update,
        id_=checklist_item_id,
        raise_exception_if_not_exists=HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Item with id {checklist_item_id} does not exist.",
        ),
    )
    await sync_crud.create(
        SyncNotification(
            cl_id=checklist_id, cli_id=checklist_item_id, upd_prop="item_text"
        )
    )
    return db_item


@fast_api_checklist_public_router.delete(
    "/public/checklist/{token}/item/{checklist_item_id}",
    response_model=bool,
    dependencies=[Depends(verify_item_belongs_to_public_checklist)],
    description="Delete an item from a publicly shared checklist (anonymous, edit).",
)
async def delete_public_checklist_item(
    checklist_item_id: uuid.UUID,
    checklist_access: UserChecklistAccess = Security(
        require_public_checklist_permission(ChecklistAccessLevel.edit)
    ),
    checklist_item_crud: CheckListItemCRUD = Depends(CheckListItemCRUD.get_crud),
    sync_crud: SyncNotifiationCRUD = Depends(SyncNotifiationCRUD.get_crud),
) -> bool:
    checklist_id = checklist_access.checklist.id
    # Soft delete (WI-2) — the public edit surface tombstones like the authed one.
    # verify_item_belongs_to_public_checklist has already 410'd an already-deleted
    # item, so here the item is guaranteed live.
    # Its subitems stay and become normal items.
    await checklist_item_crud.delete_item(
        checklist_id=checklist_id, item_id=checklist_item_id
    )
    await sync_crud.create(
        SyncNotification(
            cl_id=checklist_id, cli_id=checklist_item_id, upd_prop="item_deleted"
        )
    )
    return True


@fast_api_checklist_public_router.patch(
    "/public/checklist/{token}/item/{checklist_item_id}/position",
    response_model=CheckListItemPositionPublicWithoutChecklistID,
    dependencies=[Depends(verify_item_belongs_to_public_checklist)],
    description="Reorder an item on a publicly shared checklist (anonymous, edit).",
)
async def update_public_checklist_item_position(
    position: CheckListItemPositionApiUpdate,
    checklist_item_id: uuid.UUID,
    checklist_access: UserChecklistAccess = Security(
        require_public_checklist_permission(ChecklistAccessLevel.edit)
    ),
    checklist_item_pos_crud: CheckListItemPositionCRUD = Depends(
        CheckListItemPositionCRUD.get_crud
    ),
    sync_crud: SyncNotifiationCRUD = Depends(SyncNotifiationCRUD.get_crud),
) -> CheckListItemPositionPublicWithoutChecklistID:
    """Anonymous twin of ``update_checklist_item_position``.

    The client sends a fractional index it computed itself (the same midpoint math
    the authed local-first path uses), so this surface needs no anonymous twins of
    the ``move/above`` / ``move/under`` routes: one plain PATCH covers reordering.
    """
    result = await checklist_item_pos_crud.update(
        checklist_item_position_update=CheckListItemPositionUpdate(
            checklist_item_id=checklist_item_id,
            **position.model_dump(exclude_unset=True),
        ),
        raise_exception_if_none=HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Item with uuid '{checklist_item_id}' can not be found.",
        ),
    )
    await sync_crud.create(
        SyncNotification(
            cl_id=checklist_access.checklist.id,
            cli_id=checklist_item_id,
            upd_prop="item_position",
        )
    )
    return result


@fast_api_checklist_public_router.post(
    "/public/checklist/{token}/items/set-checked",
    response_model=BulkItemOpResult,
    description=(
        "Check or uncheck certain items together with all their subitems on a "
        "publicly shared checklist (anonymous, check)."
    ),
)
async def set_public_items_checked(
    body: CheckListItemsSetChecked,
    checklist_access: UserChecklistAccess = Security(
        require_public_checklist_permission(ChecklistAccessLevel.check)
    ),
    checklist_item_crud: CheckListItemCRUD = Depends(CheckListItemCRUD.get_crud),
    sync_crud: SyncNotifiationCRUD = Depends(SyncNotifiationCRUD.get_crud),
) -> BulkItemOpResult:
    return await apply_set_items_checked(
        checklist_access.checklist.id, body, checklist_item_crud, sync_crud
    )


@fast_api_checklist_public_router.post(
    "/public/checklist/{token}/items/set-positions",
    response_model=BulkItemOpResult,
    description=(
        "Set the position (index and/or indentation) of several items on a "
        "publicly shared checklist, e.g. an item moved together with its subitems "
        "(anonymous, edit)."
    ),
)
async def set_public_item_positions(
    body: CheckListItemPositionsBulkUpdate,
    checklist_access: UserChecklistAccess = Security(
        require_public_checklist_permission(ChecklistAccessLevel.edit)
    ),
    checklist_item_crud: CheckListItemCRUD = Depends(CheckListItemCRUD.get_crud),
    sync_crud: SyncNotifiationCRUD = Depends(SyncNotifiationCRUD.get_crud),
) -> BulkItemOpResult:
    return await apply_set_item_positions(
        checklist_access.checklist.id, body, checklist_item_crud, sync_crud
    )


@fast_api_checklist_public_router.post(
    "/public/checklist/{token}/items/check-all",
    response_model=BulkItemOpResult,
    description=(
        "Check every item of one section on "
        "a publicly shared checklist (anonymous, check)."
    ),
)
async def check_public_section(
    section: CheckListSectionRef,
    checklist_access: UserChecklistAccess = Security(
        require_public_checklist_permission(ChecklistAccessLevel.check)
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


@fast_api_checklist_public_router.post(
    "/public/checklist/{token}/items/uncheck-all",
    response_model=BulkItemOpResult,
    description=(
        "Uncheck every item of one section on "
        "a publicly shared checklist (anonymous, check)."
    ),
)
async def uncheck_public_section(
    section: CheckListSectionRef,
    checklist_access: UserChecklistAccess = Security(
        require_public_checklist_permission(ChecklistAccessLevel.check)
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


@fast_api_checklist_public_router.post(
    "/public/checklist/{token}/items/delete-checked",
    response_model=BulkItemOpResult,
    description=(
        "Delete the checked items of one section on "
        "a publicly shared checklist (anonymous, edit)."
    ),
)
async def delete_public_checked_items(
    section: CheckListSectionRef,
    checklist_access: UserChecklistAccess = Security(
        require_public_checklist_permission(ChecklistAccessLevel.edit)
    ),
    checklist_item_crud: CheckListItemCRUD = Depends(CheckListItemCRUD.get_crud),
    sync_crud: SyncNotifiationCRUD = Depends(SyncNotifiationCRUD.get_crud),
) -> BulkItemOpResult:
    return await apply_delete_checked_items(
        checklist_access.checklist.id, section, checklist_item_crud, sync_crud
    )


@fast_api_checklist_public_router.post(
    "/public/checklist/{token}/items/delete-section",
    response_model=BulkItemOpResult,
    description=(
        "Delete a heading together with all items of its section on "
        "a publicly shared checklist (anonymous, edit)."
    ),
)
async def delete_public_section(
    section: CheckListSectionRef,
    checklist_access: UserChecklistAccess = Security(
        require_public_checklist_permission(ChecklistAccessLevel.edit)
    ),
    checklist_item_crud: CheckListItemCRUD = Depends(CheckListItemCRUD.get_crud),
    sync_crud: SyncNotifiationCRUD = Depends(SyncNotifiationCRUD.get_crud),
) -> BulkItemOpResult:
    return await apply_delete_section(
        checklist_access.checklist.id, section, checklist_item_crud, sync_crud
    )


@fast_api_checklist_public_router.post(
    "/public/checklist/{token}/items/set-kind",
    response_model=BulkItemOpResult,
    description=(
        "Turn an item into a heading or back on "
        "a publicly shared checklist (anonymous, edit)."
    ),
)
async def set_public_item_kind(
    body: CheckListItemSetKind,
    checklist_access: UserChecklistAccess = Security(
        require_public_checklist_permission(ChecklistAccessLevel.edit)
    ),
    checklist_item_crud: CheckListItemCRUD = Depends(CheckListItemCRUD.get_crud),
    sync_crud: SyncNotifiationCRUD = Depends(SyncNotifiationCRUD.get_crud),
) -> BulkItemOpResult:
    return await apply_set_item_kind(
        checklist_access.checklist.id, body, checklist_item_crud, sync_crud
    )
