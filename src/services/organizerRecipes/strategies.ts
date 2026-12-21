/**
 * Pure strategy helpers the engine runs on top of a recipe.
 *
 * Every branching decision about an organizer lives here, keyed off recipe
 * values rather than a slug, so adding an organizer is configuration only.
 */

import type { ActivityLog, OrganizerPassCard } from '@/types';
import type {
    GuestLookupField,
    OrganizerGuest,
} from '../organizerCommon';
import type {
    OrganizerRecipe,
    RecipeContextOption,
    RecipeDateFormat,
    RecipeEndpoint,
    RecipeRoster,
} from './types';

// ==========================================
// DOT PATHS & TEMPLATES
// ==========================================

/** Reads a dot path such as `guest.cards.0.qr_token` from a payload. */
export const dotGet = (value: unknown, path?: string): unknown => {
    if (!path) return value;
    let current: unknown = value;
    for (const segment of path.split('.')) {
        if (current === null || current === undefined) return undefined;
        if (Array.isArray(current)) {
            const index = Number(segment);
            if (!Number.isInteger(index)) return undefined;
            current = current[index];
        } else if (typeof current === 'object') {
            current = (current as Record<string, unknown>)[segment];
        } else {
            return undefined;
        }
    }
    return current;
};

export const dotString = (value: unknown, path?: string): string | undefined => {
    const found = dotGet(value, path);
    if (typeof found === 'string' && found.trim()) return found;
    if (typeof found === 'number' && Number.isFinite(found)) return String(found);
    return undefined;
};

export const dotNumber = (value: unknown, path?: string): number | undefined => {
    const found = dotGet(value, path);
    if (typeof found === 'number' && Number.isFinite(found)) return found;
    if (typeof found === 'string' && found.trim()) {
        const parsed = Number(found);
        if (Number.isFinite(parsed)) return parsed;
    }
    return undefined;
};

export const dotBoolean = (value: unknown, path?: string): boolean | undefined => {
    const found = dotGet(value, path);
    if (typeof found === 'boolean') return found;
    if (typeof found === 'number') return found !== 0;
    if (typeof found === 'string') {
        if (/^(true|1|yes)$/i.test(found.trim())) return true;
        if (/^(false|0|no)$/i.test(found.trim())) return false;
    }
    return undefined;
};

/**
 * Replaces `{token}` placeholders. A string that is exactly one token keeps
 * the token's raw type (so numeric context ids stay numeric in JSON bodies).
 */
export const interpolateTemplate = (
    template: string,
    vars: Record<string, unknown>,
    encode = false
): unknown => {
    const exact = template.match(/^\{(\w+)\}$/);
    if (exact) {
        const value = vars[exact[1]];
        if (value === undefined || value === null) return '';
        return encode ? encodeURIComponent(String(value)) : value;
    }
    return template.replace(/\{(\w+)\}/g, (_match, key: string) => {
        const value = vars[key];
        if (value === undefined || value === null) return '';
        return encode ? encodeURIComponent(String(value)) : String(value);
    });
};

export const interpolatePath = (
    template: string,
    vars: Record<string, unknown>
): string => {
    const base = template.replace(/\{(\w+)\}/g, (_match, key: string) => {
        const value = vars[key];
        return value === undefined || value === null
            ? ''
            : encodeURIComponent(String(value));
    });
    // Query strings appended by callers pass through URLSearchParams, not here.
    return base;
};

export const buildRecipeContext = (
    recipe: OrganizerRecipe,
    runtime: Record<string, unknown> = {}
): Record<string, unknown> => ({
    ...(recipe.context ?? {}),
    ...(typeof recipe.event_id === 'number'
        ? { event_id: recipe.event_id }
        : {}),
    ...runtime,
});

/** Required selectable context values that are still missing. */
export const missingRequiredContext = (
    recipe: OrganizerRecipe,
    runtime: Record<string, unknown> = {}
): RecipeContextOption[] => {
    const vars = buildRecipeContext(recipe, runtime);
    const missing: RecipeContextOption[] = [];
    for (const [key, option] of Object.entries(recipe.context_options ?? {})) {
        if (!option.required) continue;
        const value = vars[key];
        if (value === undefined || value === null || value === '') {
            missing.push(option);
        }
    }
    return missing;
};

// ==========================================
// ROSTER PAGINATION
// ==========================================

export interface RosterPageState {
    roster: RecipeRoster;
    page: number;
    offset: number;
    pageSize: number;
    loaded: number;
    itemCount: number;
    total: number | null;
    /** Raw `limit` echoed by a `limit_offset` API, when it sends one. */
    responseLimit: unknown;
    /** Raw `has_more` flag sent by a `page_number` API, when it sends one. */
    hasMore: unknown;
    /** Cursor value extracted from the previous page for cursor pagination. */
    nextCursor?: unknown;
    /** Whether more pages exist when the API sends an explicit flag. */
    hasMoreCursor?: unknown;
}

/** Builds the query string for one roster page, or `''` for `none`. */
export const rosterPageQuery = (
    roster: RecipeRoster,
    page: number,
    offset: number,
    pageSize: number,
    cursor?: string | null
): string => {
    if (roster.pagination === 'page_number') {
        return `?${roster.page_param ?? 'page'}=${page}&${
            roster.page_size_param ?? 'page_size'
        }=${pageSize}`;
    }
    if (roster.pagination === 'limit_offset') {
        return `?${roster.limit_param ?? 'limit'}=${pageSize}&${
            roster.offset_param ?? 'offset'
        }=${offset}`;
    }
    if (roster.pagination === 'cursor') {
        const params = new URLSearchParams({
            [roster.page_size_param ?? 'limit']: String(pageSize),
        });
        if (cursor) params.set(roster.cursor_param ?? 'cursor', cursor);
        return `?${params.toString()}`;
    }
    return '';
};

/** Next page cursor, or `null` when the roster is complete. */
export const nextRosterPage = (
    state: RosterPageState
): { page: number; offset: number; cursor?: string } | null => {
    const {
        roster,
        page,
        offset,
        pageSize,
        itemCount,
        total,
        responseLimit,
        hasMore,
        nextCursor,
        hasMoreCursor,
    } = state;

    if (roster.pagination === 'none') return null;

    if (roster.pagination === 'cursor') {
        if (hasMoreCursor === false) return null;
        if (
            nextCursor === undefined ||
            nextCursor === null ||
            String(nextCursor).trim() === ''
        ) {
            return null;
        }
        return { page: page + 1, offset, cursor: String(nextCursor) };
    }

    if (roster.pagination === 'page_number') {
        if (hasMore === false) return null;
        if (itemCount < pageSize) return null;
        return { page: page + 1, offset };
    }

    const limit =
        typeof responseLimit === 'number' && responseLimit > 0
            ? responseLimit
            : pageSize;
    if (itemCount === 0 || itemCount < limit) return null;

    const nextOffset = offset + itemCount;
    if (total !== null && nextOffset >= total) return null;
    return { page: page + 1, offset: nextOffset };
};

// ==========================================
// LOOKUP
// ==========================================

/** Query parameter an organizer expects for a given lookup field. */
export const lookupParamForField = (
    recipe: OrganizerRecipe,
    field: GuestLookupField
): string =>
    recipe.search.field_params?.[field] ??
    recipe.search.query_param ??
    'q';

/**
 * Guest rows from a search response. Some organizers return a list under
 * `guests`, others a single `guest` object.
 */
export const guestItemsFromResponse = (
    recipe: OrganizerRecipe,
    response: Record<string, unknown>
): unknown[] => {
    const items = dotGet(
        response,
        recipe.roster.items_path ?? recipe.roster.items_field ?? 'guests'
    );
    if (Array.isArray(items)) return items;
    const single = dotGet(response, recipe.responses.guest_path ?? 'guest');
    return single !== undefined && single !== null ? [single] : [];
};

export const filterRosterByQuery = (
    guests: OrganizerGuest[],
    query: string,
    field: GuestLookupField = 'q'
): OrganizerGuest[] => {
    const needle = query.trim().toLowerCase();
    if (!needle) return [];
    if (field === 'unique_code') {
        return guests.filter(
            (guest) =>
                guest.unique_code.toLowerCase() === needle ||
                (guest.cards ?? []).some(
                    (card) => card.token.toLowerCase() === needle
                )
        );
    }
    if (field === 'guest_id') {
        return guests.filter((guest) => String(guest.id) === needle);
    }
    if (field === 'email') {
        return guests.filter(
            (guest) =>
                typeof guest.email === 'string' &&
                guest.email.toLowerCase().includes(needle)
        );
    }
    if (field === 'phone') {
        return guests.filter(
            (guest) =>
                typeof guest.phone === 'string' &&
                guest.phone.toLowerCase().includes(needle)
        );
    }
    if (field === 'name') {
        return guests.filter((guest) =>
            guest.name.toLowerCase().includes(needle)
        );
    }
    return guests.filter(
        (guest) =>
            guest.name.toLowerCase().includes(needle) ||
            guest.unique_code.toLowerCase().includes(needle) ||
            (guest.cards ?? []).some((card) =>
                card.token.toLowerCase().includes(needle)
            ) ||
            (typeof guest.email === 'string' &&
                guest.email.toLowerCase().includes(needle)) ||
            (typeof guest.phone === 'string' &&
                guest.phone.toLowerCase().includes(needle))
    );
};

// ==========================================
// ACCREDITATION
// ==========================================

/** Which endpoint a lookup field is accredited through. */
export const chooseAccreditationEndpoint = (
    recipe: OrganizerRecipe,
    field: GuestLookupField
): RecipeEndpoint | null => {
    if (field === 'name' && recipe.endpoints.manual_name) {
        return recipe.endpoints.manual_name;
    }
    if (field === 'guest_id' || field === 'name') {
        return recipe.endpoints.manual;
    }
    return recipe.endpoints.scan;
};

export type AccreditationFailure = 'already' | 'conflict' | 'error';

/**
 * Classifies a failed accreditation response.
 *
 * `already` is an idempotent success: the organizer returned the current guest
 * state. `conflict` (for example Ofada's `multiple_matches`) and `error` are
 * both surfaced to the caller as errors.
 */
export const classifyAccreditationFailure = (
    recipe: OrganizerRecipe,
    status: number,
    payload: Record<string, unknown>
): AccreditationFailure => {
    const hasConflict =
        recipe.responses.conflict_codes.some((code) =>
            Boolean(dotGet(payload, code))
        ) ||
        (recipe.responses.conflict_paths ?? []).some((path) =>
            Boolean(dotGet(payload, path))
        );
    if (hasConflict) return 'conflict';

    // An already-code/path is an explicit "done" signal, even when the API does
    // not use one of the configured HTTP statuses. A configured status remains
    // the fallback for APIs that only signal through the status line.
    const hasAlreadyCode = recipe.responses.already_codes.some((code) =>
        Boolean(dotGet(payload, code))
    );
    const hasAlreadyPath = (recipe.responses.already_paths ?? []).some((path) =>
        Boolean(dotGet(payload, path))
    );
    if (hasAlreadyCode || hasAlreadyPath) return 'already';

    const messages = recipe.responses.already_message_contains ?? [];
    if (messages.length > 0) {
        const message = [
            dotString(payload, recipe.responses.message_path ?? 'message'),
            dotString(payload, 'detail'),
            dotString(payload, 'error'),
        ]
            .filter(Boolean)
            .join(' ')
            .toLowerCase();
        if (
            message &&
            messages.some((needle) =>
                message.includes(needle.toLowerCase())
            )
        ) {
            return 'already';
        }
    }
    if (recipe.responses.already_status.includes(status)) return 'already';
    return 'error';
};

// ==========================================
// MAPPING
// ==========================================

export const normalizeRecipeDate = (
    value: unknown,
    format: RecipeDateFormat
): string | null => {
    if (typeof value !== 'string' || !value) return null;
    if (format === 'dd/mm/yyyy') {
        const match = value.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
        if (match) {
            return `${match[3]}-${match[2].padStart(2, '0')}-${match[1].padStart(2, '0')}`;
        }
    }
    return value.slice(0, 10) || null;
};

export const isoDateOnly = (value: unknown): string | null =>
    typeof value === 'string' && value ? value.slice(0, 10) : null;

/** Formats an ISO timestamp in the recipe's offset so it matches API times. */
export const formatRecipeTime = (
    value: unknown,
    offsetMinutes: number
): string | null => {
    if (typeof value !== 'string' || !value) return null;

    // Timestamps without a zone are already wall-clock times in the recipe's
    // timezone (for example Hakuna's "2026-12-15 09:30:10").
    const wallClock = value.match(
        /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::\d{2})?$/
    );
    if (wallClock) {
        const hours = Number(wallClock[4]);
        const minutes = wallClock[5];
        const suffix = hours >= 12 ? 'PM' : 'AM';
        const hour12 = hours % 12 === 0 ? 12 : hours % 12;
        return `${hour12.toString().padStart(2, '0')}:${minutes} ${suffix}`;
    }

    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) return null;
    const shifted = new Date(parsed.getTime() + offsetMinutes * 60 * 1000);
    const hours = shifted.getUTCHours();
    const minutes = shifted.getUTCMinutes().toString().padStart(2, '0');
    const suffix = hours >= 12 ? 'PM' : 'AM';
    const hour12 = hours % 12 === 0 ? 12 : hours % 12;
    return `${hour12.toString().padStart(2, '0')}:${minutes} ${suffix}`;
};

export const mapCardForRecipe = (
    raw: unknown,
    recipe: OrganizerRecipe
): OrganizerPassCard | null => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const record = raw as Record<string, unknown>;
    const mapping = recipe.mapping?.card ?? {};
    const token = dotString(
        record,
        mapping.token ?? 'qr_token'
    ) ?? dotString(record, 'unique_code');
    if (!token) return null;

    return {
        token,
        name:
            dotString(record, mapping.name ?? 'member_name') ??
            dotString(record, 'full_name') ??
            dotString(record, 'name'),
        member_type: dotString(
            record,
            mapping.type ?? 'member_type'
        ),
        is_accredited: dotBoolean(
            record,
            mapping.accredited ?? 'is_accredited'
        ),
        accredited_at:
            dotString(record, mapping.accredited_at ?? 'accredited_at') ??
            null,
        used_days: dotNumber(
            record,
            mapping.used_days ?? 'used_accreditation_days'
        ),
        remaining_days: dotNumber(
            record,
            mapping.remaining_days ?? 'remaining_accreditation_days'
        ),
        can_accredit: dotBoolean(
            record,
            mapping.can_accredit ?? 'can_be_accredited'
        ),
        photo_url: dotString(record, mapping.photo_url ?? 'photo_url'),
    };
};

/**
 * Maps an organizer guest onto the app's internal shape. Legacy v1 daily
 * organizer rows are already in this shape and pass through untouched; v2
 * recipes use `mapping.guest` dot paths to adapt any field naming.
 */
export const mapGuestForRecipe = (
    raw: unknown,
    recipe: OrganizerRecipe,
    today: string
): OrganizerGuest => {
    const record =
        raw && typeof raw === 'object' && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : {};

    const mapping = recipe.mapping?.guest;
    const isLegacyDaily =
        recipe.schema_version < 2 &&
        recipe.accreditation.scope !== 'lifetime' &&
        !mapping;
    if (isLegacyDaily) {
        return record as unknown as OrganizerGuest;
    }

    const idPath = mapping?.id ?? 'id';
    const namePath = mapping?.name ?? 'name';
    const codePath = mapping?.code ?? 'unique_code';

    let name = dotString(record, namePath);
    if (!name && mapping?.name) name = dotString(record, 'full_name');
    if (!name) name = dotString(record, 'name') ?? dotString(record, 'names');
    if (!name) {
        const first = dotString(record, 'first_name') ?? '';
        const last = dotString(record, 'last_name') ?? '';
        name = `${first} ${last}`.trim();
    }

    const accreditedRaw = mapping?.accredited
        ? dotGet(record, mapping.accredited)
        : (record.is_accredited ??
          record.is_accredited_today ??
          record.is_checked_in_today);
    const isAccredited = Boolean(accreditedRaw);
    const accreditedAtRaw = mapping?.accredited_at
        ? dotGet(record, mapping.accredited_at)
        : record.accredited_at;
    const accreditedAt =
        typeof accreditedAtRaw === 'string' && accreditedAtRaw.trim()
            ? accreditedAtRaw.trim()
            : null;

    const legacyDate = normalizeRecipeDate(
        record.accreditation_date,
        recipe.time.date_format
    );
    const date =
        legacyDate ??
        isoDateOnly(accreditedAt) ??
        (isAccredited ? today : null);
    const time =
        (typeof record.accreditation_time === 'string' &&
            record.accreditation_time.trim()) ||
        (isAccredited
            ? formatRecipeTime(
                  accreditedAt,
                  recipe.time.utc_offset_minutes
              )
            : null);

    const giftCollected = Boolean(record.has_received_gift_today);
    const gift = giftCollected
        ? {
              date:
                  typeof (record.gift_today as { date?: unknown } | null)
                      ?.date === 'string'
                      ? ((record.gift_today as { date: string }).date)
                      : today,
              time:
                  typeof (record.gift_today as { time?: unknown } | null)
                      ?.time === 'string'
                      ? ((record.gift_today as { time: string }).time)
                      : '',
          }
        : null;

    const cards: OrganizerPassCard[] | undefined = mapping?.cards
        ? (() => {
              const items = dotGet(record, mapping.cards);
              if (!Array.isArray(items)) return undefined;
              return items
                  .map((item) => mapCardForRecipe(item, recipe))
                  .filter((item): item is OrganizerPassCard => item !== null);
          })()
        : Array.isArray(record.cards)
          ? record.cards
                .map((item) => mapCardForRecipe(item, recipe))
                .filter((item): item is OrganizerPassCard => item !== null)
          : undefined;

    const activeCard =
        record.active_card &&
        typeof record.active_card === 'object' &&
        !Array.isArray(record.active_card)
            ? mapCardForRecipe(record.active_card, recipe)
            : null;

    return {
        id: Number(dotGet(record, idPath) ?? record.id ?? 0),
        name: String(name ?? ''),
        names:
            (mapping?.names ? dotString(record, mapping.names) : undefined) ??
            (typeof record.names === 'string' ? record.names : undefined),
        email: dotString(record, mapping?.email ?? 'email'),
        phone: dotString(record, mapping?.phone ?? 'phone'),
        unique_code: String(
            dotString(record, codePath) ??
                dotString(record, 'unique_code') ??
                dotString(record, 'code') ??
                ''
        ),
        age_band:
            typeof record.age_band === 'string' ? record.age_band : undefined,
        sex: typeof record.sex === 'string' ? record.sex : undefined,
        location:
            typeof record.location === 'string' ? record.location : undefined,
        is_accredited_today: isAccredited,
        accredited_today:
            isAccredited && date
                ? { date, time: time ?? '' }
                : null,
        has_received_gift_today: giftCollected,
        gift_today: gift,
        is_accredited: isAccredited,
        accredited_at: accreditedAt,
        cards,
        active_card: activeCard,
        used_days: mapping?.used_days
            ? dotNumber(record, mapping.used_days)
            : undefined,
        remaining_days: mapping?.remaining_days
            ? dotNumber(record, mapping.remaining_days)
            : undefined,
        can_accredit: mapping?.can_accredit
            ? dotBoolean(record, mapping.can_accredit)
            : undefined,
        package_type: mapping?.package_type
            ? dotString(record, mapping.package_type)
            : undefined,
        booking_status: mapping?.booking_status
            ? dotString(record, mapping.booking_status)
            : undefined,
        photo_url: mapping?.photo_url
            ? dotString(record, mapping.photo_url)
            : undefined,
    };
};

/** Version stamped onto queued actions so a replay can log what it ran. */
export const recipeVersionLabel = (recipe: OrganizerRecipe): string =>
    recipe.version?.trim() || `schema-${recipe.schema_version}`;

/** Maps an activity-log response row using the recipe's optional paths. */
export const mapActivityForRecipe = (
    raw: unknown,
    recipe: OrganizerRecipe,
    fallbackId: number
): ActivityLog => {
    const activity = recipe.activity;
    const record =
        raw && typeof raw === 'object' && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : {};
    const accreditedAt = dotString(
        record,
        activity?.accredited_at_path ?? 'accredited_at'
    );
    const date =
        isoDateOnly(accreditedAt) ??
        isoDateOnly(dotString(record, 'date')) ??
        getRecipeToday(recipe);
    const time =
        dotString(record, activity?.time_path ?? 'time') ??
        (accreditedAt
            ? formatRecipeTime(accreditedAt, recipe.time.utc_offset_minutes)
            : null) ??
        '';
    const bookingCode =
        dotString(record, 'booking_id') ?? dotString(record, 'booking_code');
    const cardUsed =
        dotString(record, 'card_used') ?? dotString(record, 'qr_token');
    return {
        id: dotNumber(record, activity?.id_path ?? 'id') ?? fallbackId,
        guest_name:
            dotString(record, activity?.name_path ?? 'name') ??
            dotString(record, 'guest_name') ??
            '',
        category_name: dotString(record, 'package_type') ?? '',
        verified_by_name: null,
        location_name:
            dotString(
                record,
                activity?.point_path ?? 'accreditation_point'
            ) ?? null,
        date,
        time,
        is_accredited:
            dotBoolean(record, activity?.ok_path ?? 'ok') ?? true,
        ...(bookingCode ? { booking_code: bookingCode } : {}),
        ...(cardUsed ? { card_used: cardUsed } : {}),
    };
};

// Local helper to avoid a storage import in this pure module. The engine
// passes a server date when it can; this only affects malformed responses.
const getRecipeToday = (recipe: OrganizerRecipe): string => {
    const now = new Date(
        Date.now() + recipe.time.utc_offset_minutes * 60 * 1000
    );
    return now.toISOString().slice(0, 10);
};
