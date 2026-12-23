/**
 * Bundled organizer recipes.
 *
 * These copies keep the app working offline and before the recipe registry is
 * reachable. The backend is the canonical source; the bundled recipes must stay
 * in step with the `Organizer.recipe` rows seeded by the backend migration.
 */

import type { OrganizerProfileView, OrganizerRecipe } from './types';

const apiBase = (value: string | undefined, fallback: string, path: string): string => {
    const base = (value?.trim() || fallback).replace(/\/+$/, '');
    return base.endsWith(path) ? base : `${base}${path}`;
};

export const FLYINGFISH_RECIPE: OrganizerRecipe = {
    schema_version: 1,
    organizer: { slug: 'flyingfish', name: 'Flying Fish' },
    database: { key: 'flyingfish', filename: 'guest_accreditation.db' },
    api: {
        base_url: apiBase(
            process.env.EXPO_PUBLIC_ORGANIZER_API_URL,
            'https://flyingfishsurprisinglygoodsets.com',
            '/api'
        ),
    },
    capabilities: {
        staff: true,
        gifts: true,
        roster_search: true,
    },
    accreditation: { scope: 'daily', unique: false },
    roster: {
        path: '/guests/',
        pagination: 'page_number',
        page_size: 1000,
        page_param: 'page',
        page_size_param: 'page_size',
        items_field: 'guests',
        total_field: 'total',
    },
    search: {
        path: '/guests/lookup/',
        query_param: 'q',
        min_length: 3,
        field_params: {
            q: 'q',
            unique_code: 'unique_code',
            name: 'name',
            email: 'email',
            phone: 'phone',
            guest_id: 'guest_id',
        },
    },
    code: { field: 'unique_code', aliases: ['ticket_number'] },
    endpoints: {
        scan: {
            method: 'POST',
            path: '/guests/accredit/',
            body_field: true,
        },
        manual: {
            method: 'POST',
            path: '/guests/accredit/',
            body_field: true,
        },
        gift: {
            method: 'POST',
            path: '/gifts/collect/',
            body_passthrough: true,
        },
        gift_status: {
            method: 'GET',
            path: '/gifts/status/',
            query: { '{field}': '{value}' },
        },
        staff_list: { method: 'GET', path: '/staff/' },
        staff_lookup: {
            method: 'GET',
            path: '/staff/lookup/',
            query: { unique_code: '{value}' },
        },
        staff_accredit: {
            method: 'POST',
            path: '/staff/accredit/',
            body: { unique_code: '{code}' },
            optional_name: true,
        },
    },
    responses: {
        already_status: [409],
        already_codes: ['already_accredited', 'already_collected'],
        conflict_codes: [],
    },
    time: {
        timezone: 'Africa/Lagos',
        utc_offset_minutes: 60,
        date_format: 'iso',
    },
};

export const OFADA_RECIPE: OrganizerRecipe = {
    schema_version: 1,
    organizer: { slug: 'ofada', name: 'Ofada Rice Day 8.0' },
    database: { key: 'ofada', filename: 'guest_accreditation_ofada.db' },
    api: {
        base_url: apiBase(
            process.env.EXPO_PUBLIC_OFADA_API_URL,
            'https://ofada-rice-day-festival.accredit.vip',
            '/api/v1'
        ),
    },
    capabilities: {
        staff: false,
        gifts: false,
        roster_search: true,
    },
    accreditation: { scope: 'lifetime', unique: true },
    roster: {
        path: '/guests/',
        pagination: 'limit_offset',
        page_size: 200,
        limit_param: 'limit',
        offset_param: 'offset',
        items_field: 'guests',
        total_field: 'total',
    },
    search: {
        path: '/accreditation/search/',
        query_param: 'q',
        min_length: 2,
        field_params: {
            q: 'q',
            unique_code: 'unique_code',
            name: 'name',
        },
    },
    code: { field: 'unique_code', aliases: ['code'] },
    endpoints: {
        scan: {
            method: 'POST',
            path: '/accreditation/scan/',
            body: { unique_code: '{code}' },
        },
        manual: {
            method: 'POST',
            path: '/accreditation/',
            body: { guest_id: '{guest_id}' },
        },
        manual_name: {
            method: 'POST',
            path: '/accreditation/',
            body: { name: '{name}' },
        },
        gift: null,
        gift_status: null,
        staff_list: null,
        staff_lookup: null,
        staff_accredit: null,
    },
    responses: {
        already_status: [409],
        already_codes: ['is_already_accredited'],
        conflict_codes: ['multiple_matches'],
    },
    time: {
        timezone: 'Africa/Lagos',
        utc_offset_minutes: 60,
        date_format: 'dd/mm/yyyy',
    },
};

export const HAKUNA_RECIPE: OrganizerRecipe = {
    schema_version: 2,
    organizer: { slug: 'hakunamatata', name: 'Hakuna Matata' },
    database: { key: 'hakunamatata', filename: 'guest_accreditation_hakunamatata.db' },
    api: {
        base_url: apiBase(
            process.env.EXPO_PUBLIC_HAKUNA_API_URL,
            'https://hakunamatata.wristbandsng.com',
            '/api/mobile'
        ),
        auth: { type: 'none' },
    },
    capabilities: {
        staff: false,
        gifts: false,
        roster_search: true,
    },
    accreditation: { scope: 'daily', unique: false, repeat_same_day: true },
    roster: {
        path: '/guests/',
        pagination: 'limit_offset',
        page_size: 100,
        limit_param: 'limit',
        offset_param: 'offset',
        items_path: 'guests',
        total_path: 'count',
        enrich: {
            path: '/guests/{code}/',
            response_path: 'guest',
        },
    },
    search: {
        mode: 'server',
        path: '/guests/',
        query_param: 'q',
        min_length: 2,
        field_params: {
            q: 'q',
            unique_code: 'q',
            name: 'q',
            email: 'q',
            phone: 'q',
            guest_id: 'booking_id',
        },
    },
    lookup: {
        path: '/card/{code}/',
        guest_path: 'guest',
        card_path: 'card',
    },
    mapping: {
        guest: {
            id: 'id',
            name: 'full_name',
            code: 'booking_id',
            cards: 'cards',
            used_days: 'used_accreditation_days',
            remaining_days: 'remaining_accreditation_days',
            can_accredit: 'can_be_accredited',
            package_type: 'package_type',
            booking_status: 'booking_status',
            photo_url: 'photo_url',
        },
        card: {
            token: 'qr_token',
            name: 'member_name',
            type: 'member_type',
            used_days: 'used_accreditation_days',
            remaining_days: 'remaining_accreditation_days',
            can_accredit: 'can_be_accredited',
            photo_url: 'photo_url',
        },
    },
    context_options: {
        accreditation_point_id: {
            label: 'Accreditation point',
            description: 'Choose where this guest is being accredited.',
            required: true,
            path: '/accreditation-points/',
            items_path: 'points',
            value_path: 'id',
            label_path: 'name',
        },
    },
    activity: {
        path: '/activity-log/',
        items_path: 'events',
        id_path: 'id',
        name_path: 'name',
        point_path: 'accreditation_point',
        time_path: 'time',
        accredited_at_path: 'accredited_at',
        ok_path: 'ok',
    },
    meals: {
        stand: 'Lobby',
        periods: [
            { meal: 'Breakfast', start: '06:00', end: '10:30' },
            { meal: 'Lunch', start: '12:00', end: '15:00' },
            { meal: 'Dinner', start: '18:00', end: '22:00' },
        ],
    },
    code: { field: 'unique_code', aliases: ['booking_id', 'qr_token'] },
    endpoints: {
        scan: {
            method: 'POST',
            path: '/checkin/',
            body: {
                unique_code: '{code}',
                accreditation_point_id: '{accreditation_point_id}',
                device_name: '{device_name}',
            },
        },
        manual: {
            method: 'POST',
            path: '/checkin/',
            body: {
                guest_id: '{guest_id}',
                accreditation_point_id: '{accreditation_point_id}',
                device_name: '{device_name}',
            },
        },
        manual_name: null,
        gift: null,
        gift_status: null,
        staff_list: null,
        staff_lookup: null,
        staff_accredit: null,
    },
    responses: {
        guest_path: 'guest',
        message_path: 'message',
        print_path: 'print',
        accredited_at_path: 'accreditation.accredited_at',
        already_status: [409],
        already_codes: ['is_already_accredited'],
        already_paths: [],
        conflict_codes: [],
    },
    time: {
        timezone: 'Africa/Lagos',
        utc_offset_minutes: 60,
        date_format: 'iso',
    },
};

/**
 * A self-contained organizer for development and tests. It is bundled, so a
 * mock organizer needs only a bundler restart — never a native rebuild.
 */
export const MOCK_RECIPE: OrganizerRecipe = {
    schema_version: 1,
    organizer: { slug: 'mock', name: 'Mock Organizer' },
    database: { key: 'mock', filename: 'guest_accreditation_mock.db' },
    api: {
        base_url: apiBase(
            process.env.EXPO_PUBLIC_MOCK_API_URL,
            'https://mock.accredit.test',
            '/api'
        ),
    },
    capabilities: {
        staff: true,
        gifts: true,
        roster_search: true,
    },
    accreditation: { scope: 'daily', unique: false },
    roster: {
        path: '/guests/',
        pagination: 'page_number',
        page_size: 500,
        page_param: 'page',
        page_size_param: 'page_size',
        items_field: 'guests',
        total_field: 'total',
    },
    search: {
        path: '/guests/lookup/',
        query_param: 'q',
        min_length: 1,
        field_params: {
            q: 'q',
            unique_code: 'unique_code',
            name: 'name',
            guest_id: 'guest_id',
        },
    },
    code: { field: 'unique_code', aliases: ['code'] },
    endpoints: {
        scan: { method: 'POST', path: '/guests/accredit/', body_field: true },
        manual: { method: 'POST', path: '/guests/accredit/', body_field: true },
        gift: {
            method: 'POST',
            path: '/gifts/collect/',
            body_passthrough: true,
        },
        gift_status: {
            method: 'GET',
            path: '/gifts/status/',
            query: { '{field}': '{value}' },
        },
        staff_list: { method: 'GET', path: '/staff/' },
        staff_lookup: {
            method: 'GET',
            path: '/staff/lookup/',
            query: { unique_code: '{value}' },
        },
        staff_accredit: {
            method: 'POST',
            path: '/staff/accredit/',
            body: { unique_code: '{code}' },
            optional_name: true,
        },
    },
    responses: {
        already_status: [409],
        already_codes: ['already_accredited'],
        conflict_codes: [],
    },
    time: {
        timezone: 'Africa/Lagos',
        utc_offset_minutes: 60,
        date_format: 'iso',
    },
};

export const BUNDLED_RECIPES: OrganizerRecipe[] = [
    FLYINGFISH_RECIPE,
    OFADA_RECIPE,
    HAKUNA_RECIPE,
];

/** Opt-in so production builds never ship a mock organizer by accident. */
export const MOCK_ORGANIZER_ENABLED =
    process.env.EXPO_PUBLIC_MOCK_ORGANIZER === '1';

/** Optional event id bound to the mock organizer during development. */
export const MOCK_EVENT_ID: number | null = (() => {
    const parsed = Number.parseInt(
        process.env.EXPO_PUBLIC_MOCK_EVENT_ID ?? '',
        10
    );
    return Number.isInteger(parsed) ? parsed : null;
})();

export const ACTIVE_BUNDLED_RECIPES: OrganizerRecipe[] = MOCK_ORGANIZER_ENABLED
    ? [...BUNDLED_RECIPES, MOCK_RECIPE]
    : BUNDLED_RECIPES;

export const BUNDLED_RECIPES_BY_SLUG: Record<string, OrganizerRecipe> =
    Object.fromEntries(
        ACTIVE_BUNDLED_RECIPES.map((recipe) => [recipe.organizer.slug, recipe])
    );

export const bundledRecipeForSlug = (
    slug: string
): OrganizerRecipe | null => BUNDLED_RECIPES_BY_SLUG[slug] ?? null;

/**
 * Remote and cached recipes carry API details, while bundled recipes may also
 * carry local-only capabilities (for example meal tracking) that the backend
 * does not know about yet. Backfill missing local blocks without replacing any
 * value the supplied recipe already defines.
 */
export const withBundledRecipeDefaults = (
    recipe: OrganizerRecipe
): OrganizerRecipe => {
    if (recipe.meals) return recipe;
    const bundled = bundledRecipeForSlug(recipe.organizer.slug);
    if (!bundled?.meals) return recipe;
    return { ...recipe, meals: bundled.meals };
};

export const profileFromRecipe = (
    recipe: OrganizerRecipe
): OrganizerProfileView => ({
    key: recipe.organizer.slug,
    name: recipe.organizer.name,
    databaseName: recipe.database.filename,
    apiBaseUrl: recipe.api.base_url,
    supportsStaff: recipe.capabilities.staff,
    supportsGifts: recipe.capabilities.gifts,
    accreditationScope: recipe.accreditation.scope,
    minimumSearchLength: recipe.search.min_length,
    searchMode: recipe.search.mode ?? 'server',
    rosterPageSize: recipe.roster.page_size,
    recipe,
});
