import type { components } from "#open-fetch-schemas/checkapi";
import type { PropType } from "vue";
import type { CheckapiRequestBody, CheckapiResponse } from "#open-fetch";
// ofetch's own ResponseType (NOT the DOM-lib global of the same name) — the
// augmentation below must restate FetchOptions' type parameters identically, so
// the constraint has to point at this exact symbol.
import type { ResponseType as OFetchResponseType } from "ofetch";

// Per-call opt-out for the global error toast in `plugins/api.ts` (F7). Call
// sites that own their own error UX pass `skipErrorToast: true` so a handled 4xx
// doesn't stack a generic "Error <code>" toast on top of their friendly message.
// ofetch preserves unknown option keys into `context.options` at runtime; this
// augmentation just makes the typed `$checkapi` accept the key.
declare module "ofetch" {
    interface FetchOptions<R extends OFetchResponseType = OFetchResponseType, T = any> {
        skipErrorToast?: boolean
    }
}

// No `export { }` here: the imports above already make this file a module, and
// since Nuxt 4.6 scans `types/` for auto-imports, where unimport reads
// `export { }` as an export with an empty name and writes a broken
// `.nuxt/types/imports.d.ts`.
declare global {
    // Auth
    type AuthSchemeInfo = components["schemas"]["AuthSchemeInfo"]
    type BasicLoginBody = components["schemas"]["BasicLoginBody"]

    // CheckList Types
    type CheckListType = components["schemas"]["CheckListApiWithSubObj"]
    type CheckListCreateType = components["schemas"]["CheckListApiCreate"]
    type CheckListUpdateType = components["schemas"]["CheckListUpdate"]
    type CheckListsPageType = CheckapiResponse<"list_checklists_api_checklist_get">
    type CheckListCountsType = components["schemas"]["CheckListCountsPublic"]
    type CheckListCopyRequestType = components["schemas"]["CheckListCopyRequest"]
    // Images on a card
    type CardImageType = components["schemas"]["CheckListImageRead"]
    type ImageStorageUsageType = components["schemas"]["ImageStorageUsage"]
    // CheckListPosition
    type CheckListPositionType = components["schemas"]["CheckListPositionPublicWithoutChecklistID"]
    type CheckListPositionUpdateType = components["schemas"]["CheckListPositionUpdate"]
    // CheckListItems Types
    type CheckListItemType = components["schemas"]["CheckListItemRead"]
    type CheckListItemCreateType = components["schemas"]["CheckListItemCreateAPI"]
    type CheckListItemUpdateType = components["schemas"]["CheckListItemUpdate"]
    type CheckListItemsPreviewType = CheckapiResponse<"list_items_api_item_get">
    type CheckListItemsPageType = CheckapiResponse<"list_checklist_items_api_checklist__checklist_id__item_get">



    // CheckListItemPosition
    type CheckListItemPositionType = components["schemas"]["CheckListItemPositionPublicWithoutChecklistID"]
    type CheckListItemPositioUpdateType = components["schemas"]["CheckListItemPositionApiUpdate"]
    // type CheckListItemPositionCreateType = components["schemas"]["CheckListItemPositionApiCreate"]
    type CheckListItemPositionUpdateType = components["schemas"]["CheckListItemPositionApiUpdate"]

    // CheckListItemState
    type CheckListItemStateType = components["schemas"]["CheckListItemStateWithoutChecklistID"]
    type CheckListItemStateUpdateType = components["schemas"]["CheckListItemStateUpdate"]

    // ChecklistColorScheme
    type ChecklistColorSchemeType = components["schemas"]["ChecklistColorScheme"]

    // Sharing (backend Phases 3–10)
    type ShareReadType = components["schemas"]["ShareRead"]
    type ShareUpsertType = components["schemas"]["ShareUpsertRequest"]
    type SharePermission = components["schemas"]["SharePermission"]      // "view"|"check"|"edit"
    type ShareStatus = components["schemas"]["ShareStatus"]              // pending|accepted|declined
    type PublicLinkReadType = components["schemas"]["PublicLinkRead"]
    type PublicLinkCreateRes = components["schemas"]["PublicLinkCreateResult"]  // carries token ONCE
    type PublicLinkCreateReq = components["schemas"]["PublicLinkCreateRequest"]
    type PublicLinkUpdateReq = components["schemas"]["PublicLinkUpdateRequest"]
    // Mailing an existing public link to somebody without an account (E6). The
    // result carries no address: the server never repeats it, not even on success.
    type PublicLinkEmailReq = components["schemas"]["PublicLinkEmailRequest"]
    type PublicLinkEmailResultType = components["schemas"]["PublicLinkEmailResult"]
    type PublicLinkEmailOptionsType = components["schemas"]["PublicLinkEmailOptions"]
    type UnlockRequestType = components["schemas"]["UnlockRequest"]          // {password}
    type UnlockResultType = components["schemas"]["UnlockResult"]            // {grant, expires_in}
    type GroupShareResult = components["schemas"]["GroupShareResult"]
    type GroupShareReadType = components["schemas"]["GroupShareRead"]
    type TransferOwnershipResultType = components["schemas"]["TransferOwnershipResult"]
    type InviteReadType = components["schemas"]["InviteRead"]
    // Shared labels (group shares use the types above)
    type LabelShareReadType = components["schemas"]["LabelShareRead"]
    type LabelInviteReadType = components["schemas"]["LabelInviteRead"]
    type NotificationReadType = components["schemas"]["NotificationRead"]
    type NotificationType = components["schemas"]["NotificationType"]
    type UnreadCountResultType = components["schemas"]["UnreadCountResult"]

    // Notification preferences (email notifications, chunks E3-E5). The GET
    // response is the whole contract for the settings dialog: per type, per
    // channel, what is in force, what the user picked, what it falls back to,
    // and whether an administrator locked it.
    type NotificationSettingsType = components["schemas"]["NotificationSettings"]
    type NotificationSettingsUpdateType = components["schemas"]["NotificationSettingsUpdate"]
    type NotificationTypeSettingsType = components["schemas"]["NotificationTypeSettings"]
    type NotificationChannelSettingType = components["schemas"]["NotificationChannelSetting"]
    type NotificationModeType = components["schemas"]["NotificationMode"]  // off|immediate|hourly|daily
    type TestEmailResultType = components["schemas"]["TestEmailResult"]
    type TestWebhookResultType = components["schemas"]["TestWebhookResult"]
    // Push subscriptions (chunk P2). Register is the shape
    // `PushSubscription.toJSON()` produces in the browser; Info never carries
    // the keys back, only enough to label and remove a device.
    type PushSubscriptionRegisterType = components["schemas"]["PushSubscriptionRegister"]
    type PushSubscriptionInfoType = components["schemas"]["PushSubscriptionInfo"]
    type TestPushResultType = components["schemas"]["TestPushResult"]
    // Date reminders (chunks R1-R4). A reminder is personal: it belongs to the
    // user who set it, so every one of these endpoints is scoped to the caller.
    // `remind_at` on the read model is naive UTC — see utils/reminders.ts,
    // which is the only place a server timestamp is parsed.
    type ReminderReadType = components["schemas"]["ReminderRead"]
    type ReminderCreateType = components["schemas"]["ReminderCreate"]
    type ReminderUpdateType = components["schemas"]["ReminderUpdate"]
    type ReminderRecurrenceType = components["schemas"]["ReminderRecurrence"]  // none|daily|weekly|monthly
    type ReminderStatusType = components["schemas"]["ReminderStatus"]          // pending|done|cancelled

    type UserSearchResult = components["schemas"]["UserSearchResult"]
    type UserType = components["schemas"]["User"]

    // API keys (self-service) — UserAuthPublic is the redacted read model;
    // APIKeyCreatedResponse additionally carries the plaintext `token` ONCE.
    type ApiKeyType = components["schemas"]["UserAuthPublic"]
    type ApiKeyCreatedType = components["schemas"]["APIKeyCreatedResponse"]
    type ApiKeyCreateReq = components["schemas"]["APIKeyCreateRequest"]
    type PublicConfigType = components["schemas"]["PublicConfig"]        // P0.2 feature flags

    // Sync
    type SyncNotificationUpdateProp =
        | "item_state" | "item_text" | "item_position" | "item_created" | "item_deleted"
        | "checklist" | "checklist_position" | "checklist_created" | "checklist_deleted"
        | "checklist_label"
        | "share_added" | "share_removed" | "share_invited" | "notification"
        // A label or its sharing changed. `cl_id` is the label's id.
        | "label"
        // WI-5 local-first poke: emitted alongside every board-mutating event.
        // The legacy path ignores it (no matching switch branch); the flag-on
        // path (WI-10) uses it as its single "pull GET /api/changes" trigger.
        | "changes_available"
    type SyncNotificationType = {
        timestamp: number
        cl_id: string
        cli_id: string | null
        upd_prop: SyncNotificationUpdateProp
        // Present only on `changes_available` pokes: the server's global
        // high-water mark at emit time (WI-5). The client may skip the pull when
        // this is <= its stored cursor.
        server_seq?: number
    }

    // Delta feed (WI-4): the GET /api/changes response the local-first client
    // applies (WI-10). Same nested shapes as the per-entity REST endpoints.
    type ChangesResponseType = components["schemas"]["ChangesResponse"]

    // Labels
    type LabelType = components["schemas"]["LabelReadAPI"]
    type LabelCreateType = components["schemas"]["LabelCreate"]
    type LabelUpdateType = components["schemas"]["LabelUpdate"]

}
