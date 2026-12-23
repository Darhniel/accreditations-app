/**
 * The shared organizer engine.
 *
 * Every network call, template substitution, pagination loop, and result
 * mapping is driven by the recipe it receives. The module is pure with respect
 * to app state (no SDK/storage imports) so it can be unit tested directly; the
 * caller supplies the recipe (the active one, or any other).
 */

import type {
    ActivityLog,
    GuestSummary,
    OrganizerPassCard,
    StaffSummary,
} from '@/types';
import {
    buildActivityLog,
    getStaffFromError,
    OrganizerApiError,
    request as baseRequest,
    ROSTER_TIMEOUT_MS,
    toGuestSummary,
    toStaffSummary,
    type GuestListOptions,
    type GuestLookupField,
    type OrganizerGiftActionResult,
    type OrganizerGuest,
    type OrganizerGuestActionResult,
    type OrganizerStaff,
    type OrganizerStaffActionResult,
    type RequestConfig,
} from '../organizerCommon';
import { getServerDate } from '../serverTime';
import {
    buildRecipeContext,
    classifyAccreditationFailure,
    chooseAccreditationEndpoint,
    dotGet,
    dotNumber,
    dotString,
    formatRecipeTime,
    guestItemsFromResponse,
    interpolatePath,
    interpolateTemplate,
    lookupParamForField,
    mapActivityForRecipe,
    mapCardForRecipe,
    mapGuestForRecipe,
    missingRequiredContext,
    nextRosterPage,
    rosterPageQuery,
} from './strategies';
import type {
    OrganizerRecipe,
    RecipeAuth,
    RecipeContextOption,
    RecipeEndpoint,
} from './types';

type JsonObject = Record<string, unknown>;

export interface RecipeContextValue {
    value: string | number;
    label: string;
}

/**
 * Supplies the device name sent to organizers that save it with the
 * accreditation (for example Hakuna's `device_name`). The app layer registers
 * a platform-backed resolver; tests and other runtimes get an empty value.
 */
let deviceNameProvider: () => string = () => '';

export function setDeviceNameProvider(provider: () => string): void {
    deviceNameProvider = provider;
}

const currentDeviceName = (): string => {
    try {
        return (deviceNameProvider() ?? '').trim();
    } catch {
        return '';
    }
};

const asObject = (value: unknown): JsonObject =>
    value && typeof value === 'object' && !Array.isArray(value)
        ? (value as JsonObject)
        : {};

const asArray = <T,>(value: unknown): T[] =>
    Array.isArray(value) ? (value as T[]) : [];

/** Replaces `{env:NAME}` tokens in credentials at request time. */
const resolveSecret = (value: string): string =>
    value.replace(/\{env:(\w+)\}/g, (_match, name: string) => {
        const env = (globalThis as { process?: { env?: Record<string, string | undefined> } })
            .process?.env;
        return env?.[name] ?? '';
    });

const BASE64_ALPHABET =
    'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

const encodeBase64 = (value: string): string => {
    const encoder = (globalThis as { btoa?: (input: string) => string }).btoa;
    if (typeof encoder === 'function') return encoder(value);
    const bytes: number[] = [];
    for (let index = 0; index < value.length; index += 1) {
        bytes.push(value.charCodeAt(index) & 0xff);
    }
    let output = '';
    for (let index = 0; index < bytes.length; index += 3) {
        const first = bytes[index];
        const second = bytes[index + 1];
        const third = bytes[index + 2];
        output += BASE64_ALPHABET[first >> 2];
        output +=
            BASE64_ALPHABET[((first & 3) << 4) | ((second ?? 0) >> 4)];
        output +=
            second === undefined
                ? '='
                : BASE64_ALPHABET[
                      ((second & 15) << 2) | ((third ?? 0) >> 6)
                  ];
        output += third === undefined ? '=' : BASE64_ALPHABET[third & 63];
    }
    return output;
};

const applyAuth = (
    recipe: OrganizerRecipe,
    endpoint: string,
    options: RequestInit
): { endpoint: string; options: RequestInit } => {
    const auth: RecipeAuth | undefined = recipe.api.auth;
    if (!auth || auth.type === 'none') return { endpoint, options };

    const headers: Record<string, string> = {
        ...(options.headers as Record<string, string> | undefined),
    };
    let nextEndpoint = endpoint;

    if (auth.type === 'bearer') {
        headers.Authorization = `Bearer ${resolveSecret(auth.token)}`;
    } else if (auth.type === 'api_key') {
        const token = resolveSecret(auth.token);
        if (auth.in === 'header') {
            headers[auth.name] = token;
        } else {
            const separator = nextEndpoint.includes('?') ? '&' : '?';
            nextEndpoint += `${separator}${encodeURIComponent(
                auth.name
            )}=${encodeURIComponent(token)}`;
        }
    } else if (auth.type === 'basic') {
        const credentials = `${resolveSecret(auth.username)}:${resolveSecret(
            auth.password
        )}`;
        headers.Authorization = `Basic ${encodeBase64(credentials)}`;
    }

    return { endpoint: nextEndpoint, options: { ...options, headers } };
};

/**
 * Sends a request to the organizer the recipe belongs to. The base URL is
 * captured per call, so a profile switch can never redirect an already-running
 * request to the wrong organizer. Auth is applied here once for every call.
 */
const request = <T>(
    recipe: OrganizerRecipe,
    endpoint: string,
    options: RequestInit = {},
    config: RequestConfig = {}
): Promise<T> => {
    const authed = applyAuth(recipe, endpoint, options);
    return baseRequest<T>(
        recipe.api.base_url,
        authed.endpoint,
        authed.options,
        config
    );
};

// ==========================================
// TEMPLATE HELPERS
// ==========================================

const buildBody = (
    recipe: OrganizerRecipe,
    endpoint: RecipeEndpoint,
    vars: Record<string, unknown>,
    passthrough?: unknown
): JsonObject => {
    if (endpoint.body_passthrough) return asObject(passthrough);
    if (endpoint.body_field) return { [String(vars.field)]: vars.value };

    const body: JsonObject = {};
    for (const [key, value] of Object.entries(endpoint.body ?? {})) {
        if (typeof value === 'string') {
            const interpolated = interpolateTemplate(value, vars);
            // v2 optional tokens (such as a device name that is unavailable)
            // are omitted rather than sent as an empty string.
            if (
                recipe.schema_version >= 2 &&
                (interpolated === undefined ||
                    interpolated === null ||
                    interpolated === '')
            ) {
                continue;
            }
            // v1 recipes send every substituted body token as a string
            // (For example `{guest_id: "9"}`). v2 keeps the raw JSON type so
            // numeric ids stay numeric where an API requires it.
            body[key] =
                recipe.schema_version >= 2
                    ? interpolated
                    : interpolated === undefined || interpolated === null
                      ? ''
                      : String(interpolated);
        } else {
            body[key] = value;
        }
    }
    if (
        endpoint.optional_name &&
        typeof vars.name === 'string' &&
        vars.name.trim()
    ) {
        body.name = vars.name.trim();
    }
    return body;
};

const buildQuery = (
    query: Record<string, string> | undefined,
    vars: Record<string, unknown>
): string => {
    if (!query) return '';
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
        params.set(
            String(interpolateTemplate(key, vars)),
            String(interpolateTemplate(value, vars))
        );
    }
    return params.toString();
};

const appendQuery = (path: string, query: string): string => {
    if (!query) return path;
    const separator = path.includes('?') ? '&' : '?';
    return `${path}${separator}${query}`;
};

// ==========================================
// ROSTER
// ==========================================

/**
 * Downloads the full organizer roster. The API has no event scoping, so this
 * is a single global roster; callers should cache it once rather than once per
 * app event. Each page reports progress and the whole download is cancellable.
 */
export async function fetchOrganizerRoster(
    recipe: OrganizerRecipe,
    options: GuestListOptions = {}
): Promise<OrganizerGuest[]> {
    const pageSize = options.pageSize ?? recipe.roster.page_size;
    const contextVars = buildRecipeContext(recipe);
    const rosterPath = interpolatePath(recipe.roster.path, contextVars);
    const guests: unknown[] = [];
    let page = 1;
    let offset = 0;
    let cursor: string | null = null;
    let total: number | null = null;

    for (;;) {
        const query = rosterPageQuery(
            recipe.roster,
            page,
            offset,
            pageSize,
            cursor
        );
        const response = await request<JsonObject>(
            recipe,
            `${rosterPath}${query}`,
            {},
            {
                timeoutMs: ROSTER_TIMEOUT_MS,
                signal: options.signal,
            }
        );
        const items = dotGet(
            response,
            recipe.roster.items_path ?? recipe.roster.items_field ?? 'guests'
        );
        if (!Array.isArray(items)) {
            throw new Error('The organizer API returned an invalid guest list.');
        }

        guests.push(...items);
        const totalValue = dotGet(
            response,
            recipe.roster.total_path ?? recipe.roster.total_field ?? 'total'
        );
        if (typeof totalValue === 'number') total = totalValue;
        options.onProgress?.({
            page,
            loaded: guests.length,
            total,
        });

        const nextCursor = recipe.roster.cursor_path
            ? dotGet(response, recipe.roster.cursor_path)
            : dotGet(response, 'next_cursor');
        const next = nextRosterPage({
            roster: recipe.roster,
            page,
            offset,
            pageSize,
            loaded: guests.length,
            itemCount: items.length,
            total,
            responseLimit: dotGet(
                response,
                recipe.roster.limit_param ?? 'limit'
            ),
            hasMore: dotGet(response, 'has_more'),
            nextCursor,
            hasMoreCursor: dotGet(response, 'has_more'),
        });
        if (!next) break;

        page = next.page;
        offset = next.offset;
        cursor = next.cursor ?? null;
    }

    const today = getServerDate();
    const mapped = guests.map((raw) =>
        mapGuestForRecipe(raw, recipe, today)
    );

    if (recipe.roster.enrich) {
        await enrichRosterWithDetails(
            recipe,
            mapped,
            contextVars,
            options.signal
        );
    }

    return mapped;
}

/**
 * Fetches each guest's detail record when a recipe asks for it during roster
 * sync (for example to download per-card QR tokens the list omits). Roster
 * sync fails if any detail record is incomplete so a partial card list is
 * never presented as ready for offline scanning.
 */
const enrichGuestWithDetails = async (
    recipe: OrganizerRecipe,
    guest: OrganizerGuest,
    baseVars: Record<string, unknown>,
    signal?: AbortSignal
): Promise<void> => {
    const enrich = recipe.roster.enrich;
    if (!enrich) return;
    if (!guest.unique_code) {
        throw new Error(
            'The organizer guest list contains a booking without an ID; its cards cannot be cached.'
        );
    }
    const vars = {
        ...baseVars,
        code: guest.unique_code,
        unique_code: guest.unique_code,
        guest_id: guest.id,
    };
    const response = await request<JsonObject>(
        recipe,
        interpolatePath(enrich.path, vars),
        {},
        { timeoutMs: ROSTER_TIMEOUT_MS, signal }
    );
    const detail = dotGet(
        response,
        enrich.response_path ??
            recipe.responses.guest_path ??
            'guest'
    );
    const cardsRaw = dotGet(
        detail,
        recipe.mapping?.guest?.cards ?? 'cards'
    );
    if (!Array.isArray(cardsRaw)) {
        throw new Error(
            `The organizer did not return card details for booking ${guest.unique_code}; the roster was not cached.`
        );
    }
    const expectedCardCount = dotNumber(detail, 'number_of_cards');
    if (
        expectedCardCount !== undefined &&
        expectedCardCount > 0 &&
        cardsRaw.length !== expectedCardCount
    ) {
        throw new Error(
            `The organizer returned ${cardsRaw.length} of ${expectedCardCount} cards for booking ${guest.unique_code}; the roster was not cached.`
        );
    }
    const cards = cardsRaw
        .map((item) => mapCardForRecipe(item, recipe))
        .filter((card): card is OrganizerPassCard => card !== null);
    if (cards.length !== cardsRaw.length) {
        throw new Error(
            `The organizer returned incomplete card details for booking ${guest.unique_code}; the roster was not cached.`
        );
    }
    guest.cards = cards;
};

const enrichRosterWithDetails = async (
    recipe: OrganizerRecipe,
    guests: OrganizerGuest[],
    baseVars: Record<string, unknown>,
    signal?: AbortSignal
): Promise<void> => {
    if (!recipe.roster.enrich) return;

    const BATCH_SIZE = 5;
    for (let start = 0; start < guests.length; start += BATCH_SIZE) {
        if (signal?.aborted) {
            throw new OrganizerApiError(
                'Guest roster sync was cancelled.',
                0,
                null,
                true
            );
        }
        const batch = guests.slice(start, start + BATCH_SIZE);
        await Promise.all(
            batch.map((guest) =>
                enrichGuestWithDetails(recipe, guest, baseVars, signal)
            )
        );
    }
};

export async function fetchOrganizerStaff(
    recipe: OrganizerRecipe,
    options: { signal?: AbortSignal } = {}
): Promise<OrganizerStaff[]> {
    const endpoint = recipe.endpoints.staff_list;
    if (!recipe.capabilities.staff || !endpoint) return [];

    const vars = buildRecipeContext(recipe);
    const response = await request<JsonObject>(
        recipe,
        appendQuery(
            interpolatePath(endpoint.path, vars),
            buildQuery(endpoint.query, vars)
        ),
        {},
        {
            timeoutMs: ROSTER_TIMEOUT_MS,
            signal: options.signal,
        }
    );
    return asArray<OrganizerStaff>(response.staff);
}

// ==========================================
// CONTEXT OPTIONS
// ==========================================

/** Fetches selectable values for one `context_options` entry. */
export async function fetchRecipeContextValues(
    recipe: OrganizerRecipe,
    key: string,
    options: { signal?: AbortSignal } = {}
): Promise<RecipeContextValue[]> {
    const option: RecipeContextOption | undefined =
        recipe.context_options?.[key];
    if (!option) {
        throw new OrganizerApiError(
            `This organizer has no selectable ${key} configured.`,
            400,
            null
        );
    }

    const response = await request<JsonObject>(
        recipe,
        interpolatePath(option.path, buildRecipeContext(recipe)),
        {},
        { signal: options.signal }
    );
    const items = dotGet(response, option.items_path);
    if (!Array.isArray(items)) {
        throw new Error(
            `The organizer API returned an invalid list of ${option.label.toLowerCase()} values.`
        );
    }

    const values: RecipeContextValue[] = [];
    for (const item of items) {
        const rawValue = dotGet(item, option.value_path);
        if (
            rawValue === undefined ||
            rawValue === null ||
            rawValue === ''
        ) {
            continue;
        }
        const value =
            typeof rawValue === 'number' || typeof rawValue === 'string'
                ? rawValue
                : String(rawValue);
        const label =
            dotString(item, option.label_path) ?? String(value);
        values.push({ value, label });
    }
    return values;
}

// ==========================================
// LOOKUPS
// ==========================================

const lookupGuestByCard = async (
    recipe: OrganizerRecipe,
    value: string
): Promise<GuestSummary | null> => {
    const lookup = recipe.lookup;
    if (!lookup) return null;

    const vars = {
        ...buildRecipeContext(recipe),
        code: value,
        value,
    };
    const response = await request<JsonObject>(
        recipe,
        interpolatePath(lookup.path, vars)
    );
    const guestRaw = dotGet(
        response,
        lookup.guest_path ?? recipe.responses.guest_path ?? 'guest'
    );
    if (!guestRaw || typeof guestRaw !== 'object' || Array.isArray(guestRaw)) {
        return null;
    }
    const today = getServerDate();
    const mapped = mapGuestForRecipe(guestRaw, recipe, today);
    const cardRaw = dotGet(response, lookup.card_path ?? 'card');
    const activeCard = cardRaw ? mapCardForRecipe(cardRaw, recipe) : null;
    if (!mapped.cards || mapped.cards.length === 0) {
        await enrichGuestWithDetails(
            recipe,
            mapped,
            buildRecipeContext(recipe)
        );
    }
    if (activeCard) {
        mapped.active_card = activeCard;
        if (!mapped.cards || mapped.cards.length === 0) {
            mapped.cards = [activeCard];
        } else if (
            !mapped.cards.some((card) => card.token === activeCard.token)
        ) {
            mapped.cards = [activeCard, ...mapped.cards];
        }
    }
    return toGuestSummary(mapped);
};

export async function searchOrganizerRoster(
    recipe: OrganizerRecipe,
    value: string,
    field: GuestLookupField = 'q'
): Promise<GuestSummary[]> {
    const mode = recipe.search.mode ?? 'server';
    if (mode !== 'server') return [];

    if (field === 'unique_code' && recipe.lookup) {
        try {
            const cardMatch = await lookupGuestByCard(recipe, value);
            if (cardMatch) return [cardMatch];
        } catch (error) {
            if (
                !(error instanceof OrganizerApiError) ||
                error.status !== 404
            ) {
                throw error;
            }
            // The value may be a booking/guest code rather than a card token;
            // fall through to the server search below.
        }
    }

    const contextVars = buildRecipeContext(recipe);
    const vars = { ...contextVars, value, code: value };
    const param = lookupParamForField(recipe, field);
    const params = new URLSearchParams({ [param]: value });
    const searchPath = interpolatePath(
        recipe.search.path ?? recipe.roster.path,
        vars
    );
    try {
        const response = await request<JsonObject>(
            recipe,
            `${searchPath}?${params.toString()}`
        );
        const today = getServerDate();
        const mapped = guestItemsFromResponse(recipe, response).map((raw) =>
            mapGuestForRecipe(raw, recipe, today)
        );
        await enrichRosterWithDetails(recipe, mapped, contextVars);
        return mapped.map(toGuestSummary);
    } catch (error) {
        if (error instanceof OrganizerApiError && error.status === 404) {
            return [];
        }
        throw error;
    }
}

export async function lookupOrganizerStaffMember(
    recipe: OrganizerRecipe,
    uniqueCode: string
): Promise<StaffSummary | null> {
    const endpoint = recipe.endpoints.staff_lookup;
    if (!recipe.capabilities.staff || !endpoint) return null;

    const contextVars = buildRecipeContext(recipe);
    const query = buildQuery(endpoint.query, {
        ...contextVars,
        value: uniqueCode,
        code: uniqueCode,
    });
    try {
        const response = await request<JsonObject>(
            recipe,
            appendQuery(
                interpolatePath(endpoint.path, contextVars),
                query
            )
        );
        // The staff lookup endpoint returns `staff` as a single object, while
        // the list endpoint returns it as an array. Handle both shapes.
        const staffRaw = response.staff_member ?? response.staff;
        const staff = Array.isArray(staffRaw) ? staffRaw[0] : staffRaw;
        return staff ? toStaffSummary(staff as OrganizerStaff) : null;
    } catch (error) {
        if (error instanceof OrganizerApiError && error.status === 404) {
            return null;
        }
        throw error;
    }
}

export async function fetchGiftStatus(
    recipe: OrganizerRecipe,
    value: string,
    field: GuestLookupField = 'unique_code'
): Promise<GuestSummary | null> {
    const endpoint = recipe.endpoints.gift_status;
    if (!recipe.capabilities.gifts || !endpoint) return null;

    const contextVars = buildRecipeContext(recipe);
    const query = buildQuery(endpoint.query, {
        ...contextVars,
        field,
        value,
        code: value,
    });
    try {
        const response = await request<JsonObject>(
            recipe,
            appendQuery(interpolatePath(endpoint.path, contextVars), query)
        );
        const guestRaw = dotGet(
            response,
            recipe.responses.guest_path ?? 'guest'
        );
        return guestRaw
            ? toGuestSummary(
                  mapGuestForRecipe(guestRaw, recipe, getServerDate())
              )
            : null;
    } catch (error) {
        if (error instanceof OrganizerApiError && error.status === 404) {
            return null;
        }
        throw error;
    }
}

// ==========================================
// ACCREDITATION
// ==========================================

const buildGuestAction = (
    recipe: OrganizerRecipe,
    response: JsonObject,
    fallbackMessage: string
): OrganizerGuestActionResult => {
    const guestRaw = dotGet(
        response,
        recipe.responses.guest_path ?? 'guest'
    );
    if (!guestRaw || typeof guestRaw !== 'object' || Array.isArray(guestRaw)) {
        throw new Error('The organizer API did not return the accredited guest.');
    }
    const rawGuest = mapGuestForRecipe(
        guestRaw,
        recipe,
        getServerDate()
    );

    let accreditedDate = getServerDate();
    // Some APIs return the successful check-in timestamp outside `guest`.
    if (recipe.responses.accredited_at_path) {
        const accreditedAt = dotString(
            response,
            recipe.responses.accredited_at_path
        );
        if (accreditedAt) {
            const dateMatch = accreditedAt.match(/^(\d{4}-\d{2}-\d{2})/);
            const date = dateMatch ? dateMatch[1] : getServerDate();
            accreditedDate = date;
            const time =
                formatRecipeTime(accreditedAt, recipe.time.utc_offset_minutes) ??
                '';
            rawGuest.is_accredited_today = true;
            rawGuest.is_accredited = true;
            rawGuest.accredited_at = rawGuest.accredited_at ?? accreditedAt;
            rawGuest.accredited_today = { date, time };
        }
    }

    // The check-in response names the card that was charged. Mark that card
    // locally because the organizer guest payload does not always include it.
    const cardUsed = dotString(response, 'accreditation.card_used');
    if (cardUsed) {
        const markCard = (card: OrganizerPassCard): OrganizerPassCard =>
            card.token === cardUsed
                ? {
                      ...card,
                      is_accredited: true,
                      accredited_at: card.accredited_at ?? accreditedDate,
                  }
                : card;
        if (rawGuest.cards) rawGuest.cards = rawGuest.cards.map(markCard);
        if (rawGuest.active_card) rawGuest.active_card = markCard(rawGuest.active_card);
    }

    const hasAlreadyCode = recipe.responses.already_codes.some((code) =>
        Boolean(dotGet(response, code))
    );
    const hasAlreadyPath = (recipe.responses.already_paths ?? []).some((path) =>
        Boolean(dotGet(response, path))
    );
    const already = hasAlreadyCode || hasAlreadyPath;

    const message =
        dotString(response, recipe.responses.message_path ?? 'message') ??
        fallbackMessage;

    const printRaw = recipe.responses.print_path
        ? asObject(dotGet(response, recipe.responses.print_path))
        : null;

    return {
        ok: !already,
        status: typeof response.status === 'number' ? response.status : 200,
        message,
        already_accredited: already,
        guest: toGuestSummary(rawGuest),
        rawGuest,
        ...(printRaw && Object.keys(printRaw).length > 0
            ? { print: printRaw }
            : {}),
    };
};

export async function accreditGuestWithRecipe(
    recipe: OrganizerRecipe,
    value: string | number,
    field: GuestLookupField = 'unique_code',
    context: Record<string, unknown> = {}
): Promise<OrganizerGuestActionResult> {
    const endpoint = chooseAccreditationEndpoint(recipe, field);
    if (!endpoint) {
        throw new OrganizerApiError(
            'Accreditation is not available for this organizer.',
            400,
            null
        );
    }

    const missing = missingRequiredContext(recipe, context);
    if (missing.length > 0) {
        throw new OrganizerApiError(
            `Select ${missing
                .map((option) => option.label.toLowerCase())
                .join(', ')} before accrediting.`,
            400,
            null
        );
    }

    const vars = {
        ...buildRecipeContext(recipe, context),
        value,
        field,
        code: String(value),
        guest_id:
            typeof value === 'number'
                ? value
                : Number.isFinite(Number(value))
                  ? Number(value)
                  : value,
        name: String(value),
        device_name: currentDeviceName(),
    };
    const body = buildBody(recipe, endpoint, vars);
    const path = appendQuery(
        interpolatePath(endpoint.path, vars),
        buildQuery(endpoint.query, vars)
    );

    try {
        const response = await request<JsonObject>(recipe, path, {
            method: endpoint.method,
            body:
                endpoint.method === 'GET' ? undefined : JSON.stringify(body),
        });
        return buildGuestAction(
            recipe,
            response,
            'Guest accredited successfully.'
        );
    } catch (error) {
        if (!(error instanceof OrganizerApiError)) throw error;

        const payload = asObject(error.data);
        const signal = classifyAccreditationFailure(
            recipe,
            error.status,
            payload
        );
        if (signal !== 'already') throw error;

        const errorGuestRaw = dotGet(
            payload,
            recipe.responses.guest_path ?? 'guest'
        );
        if (
            !errorGuestRaw ||
            typeof errorGuestRaw !== 'object' ||
            Array.isArray(errorGuestRaw)
        ) {
            throw error;
        }

        const rawGuest = mapGuestForRecipe(
            errorGuestRaw,
            recipe,
            getServerDate()
        );
        rawGuest.is_accredited_today = true;
        rawGuest.is_accredited = true;
        if (!rawGuest.accredited_today) {
            rawGuest.accredited_today = {
                date: getServerDate(),
                time: formatRecipeTime(
                    new Date().toISOString(),
                    recipe.time.utc_offset_minutes
                ) ?? '',
            };
        }
        const message =
            dotString(payload, recipe.responses.message_path ?? 'message') ??
            error.message;
        return {
            ok: false,
            status: error.status,
            message,
            already_accredited: true,
            guest: toGuestSummary(rawGuest),
            rawGuest,
        };
    }
}

// ==========================================
// GIFTS & STAFF
// ==========================================

const buildGiftAction = (
    recipe: OrganizerRecipe,
    response: JsonObject,
    fallbackMessage: string
): OrganizerGiftActionResult => {
    const guestRaw = dotGet(
        response,
        recipe.responses.guest_path ?? 'guest'
    );
    if (!guestRaw || typeof guestRaw !== 'object' || Array.isArray(guestRaw)) {
        throw new Error('The organizer API did not return the guest.');
    }
    const rawGuest = mapGuestForRecipe(
        guestRaw,
        recipe,
        getServerDate()
    );
    return {
        ok: true,
        status: typeof response.status === 'number' ? response.status : 200,
        message:
            dotString(response, recipe.responses.message_path ?? 'message') ??
            fallbackMessage,
        already_collected: Boolean(response.already_collected),
        guest: toGuestSummary(rawGuest),
        rawGuest,
    };
};

export async function collectGiftWithRecipe(
    recipe: OrganizerRecipe,
    identifier: { unique_code?: string; guest_id?: number }
): Promise<OrganizerGiftActionResult> {
    const endpoint = recipe.endpoints.gift;
    if (!recipe.capabilities.gifts || !endpoint) {
        throw new OrganizerApiError(
            'Gift collection is not available for this organizer.',
            400,
            null
        );
    }

    const contextVars = buildRecipeContext(recipe);
    try {
        const response = await request<JsonObject>(
            recipe,
            interpolatePath(endpoint.path, contextVars),
            {
                method: endpoint.method,
                body: JSON.stringify(
                    buildBody(recipe, endpoint, {}, identifier)
                ),
            }
        );
        return buildGiftAction(recipe, response, 'Gift collection recorded.');
    } catch (error) {
        if (!(error instanceof OrganizerApiError)) throw error;

        const payload = asObject(error.data);
        const signal = classifyAccreditationFailure(
            recipe,
            error.status,
            payload
        );
        if (signal !== 'already') throw error;

        const guestRaw = dotGet(
            payload,
            recipe.responses.guest_path ?? 'guest'
        );
        if (!guestRaw || typeof guestRaw !== 'object') throw error;

        const rawGuest = mapGuestForRecipe(guestRaw, recipe, getServerDate());
        return {
            ok: false,
            status: error.status,
            message: error.message,
            already_collected: true,
            guest: toGuestSummary(rawGuest),
            rawGuest,
        };
    }
}

const buildStaffAction = (
    recipe: OrganizerRecipe,
    response: JsonObject,
    fallbackMessage: string
): OrganizerStaffActionResult => {
    if (!response.staff || typeof response.staff !== 'object') {
        throw new Error('The organizer API did not return the staff member.');
    }
    return {
        ok: true,
        status: typeof response.status === 'number' ? response.status : 200,
        message:
            typeof response.message === 'string' && response.message
                ? response.message
                : fallbackMessage,
        already_accredited: Boolean(response.already_accredited),
        staff: toStaffSummary(response.staff as OrganizerStaff),
        rawStaff: response.staff as OrganizerStaff,
    };
};

export async function accreditStaffWithRecipe(
    recipe: OrganizerRecipe,
    uniqueCode: string,
    name?: string
): Promise<OrganizerStaffActionResult> {
    const endpoint = recipe.endpoints.staff_accredit;
    if (!recipe.capabilities.staff || !endpoint) {
        throw new OrganizerApiError(
            'Staff accreditation is not available for this organizer.',
            400,
            null
        );
    }

    const contextVars = buildRecipeContext(recipe);
    const vars = { ...contextVars, code: uniqueCode, value: uniqueCode, name };
    try {
        const response = await request<JsonObject>(
            recipe,
            interpolatePath(endpoint.path, vars),
            {
                method: endpoint.method,
                body: JSON.stringify(buildBody(recipe, endpoint, vars)),
            }
        );
        return buildStaffAction(
            recipe,
            response,
            'Staff accredited successfully.'
        );
    } catch (error) {
        if (!(error instanceof OrganizerApiError)) throw error;

        const signal = classifyAccreditationFailure(
            recipe,
            error.status,
            asObject(error.data)
        );
        if (signal !== 'already') throw error;

        const staff = getStaffFromError(error);
        if (!staff) throw error;

        const rawStaff: OrganizerStaff = {
            ...staff,
            is_accredited: staff.is_accredited ?? true,
            accredited_at: staff.accredited_at ?? null,
            name_provided: staff.name_provided ?? false,
        } as OrganizerStaff;
        return {
            ok: false,
            status: error.status,
            message: error.message,
            already_accredited: true,
            staff: toStaffSummary(rawStaff),
            rawStaff,
        };
    }
}

// ==========================================
// ACTIVITY LOG
// ==========================================

export const buildActivityLogFromRoster = (
    guests: OrganizerGuest[],
    todayOnly = true
): ActivityLog[] => buildActivityLog(guests, todayOnly);

export async function fetchOrganizerActivityLog(
    recipe: OrganizerRecipe,
    options: { signal?: AbortSignal } = {}
): Promise<ActivityLog[]> {
    if (recipe.activity) {
        const contextVars = buildRecipeContext(recipe);
        const response = await request<JsonObject>(
            recipe,
            interpolatePath(recipe.activity.path, contextVars),
            {},
            { signal: options.signal }
        );
        const items = dotGet(response, recipe.activity.items_path);
        if (!Array.isArray(items)) {
            throw new Error(
                'The organizer API returned an invalid activity log.'
            );
        }
        return items.map((item, index) =>
            mapActivityForRecipe(item, recipe, index + 1)
        );
    }
    return buildActivityLogFromRoster(
        await fetchOrganizerRoster(recipe, { signal: options.signal }),
        recipe.accreditation.scope === 'daily'
    );
}
