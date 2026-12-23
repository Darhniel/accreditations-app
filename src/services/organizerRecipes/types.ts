/**
 * The organizer recipe contract.
 *
 * A recipe is data: it tells the shared engine where an organizer's API lives
 * and how that API paginates, searches, accredits, and reports conflicts.
 * Nothing in the engine may branch on an organizer's name.
 *
 * Schema v2 is additive: every v1 recipe stays valid and receives v1 defaults.
 */

import type { MealName } from '@/types';

/** New recipes are written as v2; the app still accepts v1 recipes. */
export const RECIPE_SCHEMA_VERSION = 2;
export const SUPPORTED_RECIPE_SCHEMA_VERSIONS = [1, 2] as const;

export type AccreditationScope = 'daily' | 'lifetime';
export type RecipePagination =
    | 'page_number'
    | 'limit_offset'
    | 'cursor'
    | 'none';
export type RecipeDateFormat = 'iso' | 'dd/mm/yyyy';
export type RecipeSearchMode = 'server' | 'roster' | 'none';

export interface RecipeCapabilities {
    staff: boolean;
    gifts: boolean;
    roster_search: boolean;
}

export interface RecipeEndpoint {
    method: 'GET' | 'POST';
    path: string;
    /** Body template; `{code}`, `{guest_id}`, `{name}`, `{value}`, and context tokens are substituted. */
    body?: Record<string, unknown>;
    /** Send the request value under the caller's lookup field name. */
    body_field?: boolean;
    /** Send the caller's identifier object unchanged. */
    body_passthrough?: boolean;
    /** Include a `name` key when the caller supplied one. */
    optional_name?: boolean;
    /** Query template; keys and values may contain tokens. */
    query?: Record<string, string>;
}

export interface RecipeAuthNone {
    type: 'none';
}

export interface RecipeAuthBearer {
    type: 'bearer';
    token: string;
}

export interface RecipeAuthApiKey {
    type: 'api_key';
    in: 'header' | 'query';
    name: string;
    token: string;
}

export interface RecipeAuthBasic {
    type: 'basic';
    username: string;
    password: string;
}

export type RecipeAuth =
    | RecipeAuthNone
    | RecipeAuthBearer
    | RecipeAuthApiKey
    | RecipeAuthBasic;

/** Fetches the full guest detail (for example its cards) during roster sync. */
export interface RecipeRosterEnrich {
    /** Path template; `{code}` is the guest's mapped code. */
    path: string;
    /** Dot path to the guest object inside the detail response. */
    response_path?: string;
}

export interface RecipeRoster {
    path: string;
    pagination: RecipePagination;
    page_size: number;
    page_param?: string;
    page_size_param?: string;
    limit_param?: string;
    offset_param?: string;
    /** Schema v1 name; v2 recipes use `items_path`. */
    items_field?: string;
    /** Schema v1 name; v2 recipes use `total_path`. */
    total_field?: string;
    /** Dot path to the item array in a roster response. */
    items_path?: string;
    /** Dot path to the total count in a roster response. */
    total_path?: string;
    cursor_param?: string;
    cursor_path?: string;
    enrich?: RecipeRosterEnrich | null;
}

export interface RecipeSearch {
    mode?: RecipeSearchMode;
    path?: string;
    query_param?: string;
    min_length: number;
    field_params?: Record<string, string>;
}

/** Single-guest lookup by scanned code (for example a card QR token). */
export interface RecipeLookup {
    /** Path template; `{code}` is the scanned value. */
    path: string;
    guest_path?: string;
    card_path?: string;
}

export interface RecipeContextOption {
    /** Human label shown by the selector. */
    label: string;
    description?: string;
    required?: boolean;
    /** Endpoint returning the selectable values. */
    path: string;
    items_path: string;
    value_path: string;
    label_path: string;
}

export interface RecipeGuestMapping {
    id?: string;
    name?: string;
    names?: string;
    code?: string;
    email?: string;
    phone?: string;
    accredited?: string;
    accredited_at?: string;
    cards?: string;
    used_days?: string;
    remaining_days?: string;
    can_accredit?: string;
    package_type?: string;
    booking_status?: string;
    photo_url?: string;
}

export interface RecipeCardMapping {
    token?: string;
    name?: string;
    type?: string;
    accredited?: string;
    accredited_at?: string;
    used_days?: string;
    remaining_days?: string;
    can_accredit?: string;
    photo_url?: string;
}

export interface RecipeMapping {
    guest?: RecipeGuestMapping;
    card?: RecipeCardMapping;
}

export interface RecipeActivity {
    /** Endpoint returning the organizer's recent check-in feed. */
    path: string;
    items_path: string;
    id_path?: string;
    name_path?: string;
    point_path?: string;
    time_path?: string;
    accredited_at_path?: string;
    ok_path?: string;
}

export interface RecipeCode {
    field: string;
    aliases: string[];
}

export interface RecipeEndpoints {
    scan: RecipeEndpoint | null;
    manual: RecipeEndpoint | null;
    manual_name?: RecipeEndpoint | null;
    gift: RecipeEndpoint | null;
    gift_status?: RecipeEndpoint | null;
    staff_list?: RecipeEndpoint | null;
    staff_lookup?: RecipeEndpoint | null;
    staff_accredit?: RecipeEndpoint | null;
}

export interface RecipeResponses {
    guest_path?: string;
    message_path?: string;
    print_path?: string;
    accredited_at_path?: string;
    already_status: number[];
    already_codes: string[];
    already_paths?: string[];
    already_message_contains?: string[];
    conflict_codes: string[];
    conflict_paths?: string[];
}

export interface RecipeTime {
    timezone: string;
    utc_offset_minutes: number;
    date_format: RecipeDateFormat;
}

export interface RecipeMealPeriod {
    meal: MealName;
    /** 24-hour local start time, `HH:MM`. */
    start: string;
    /** 24-hour local end time, `HH:MM`; the window does not cross midnight. */
    end: string;
}

/** Optional local meal tracking for one food-service stand. */
export interface RecipeMeals {
    /** Accreditation point / terminal stand where meals are served. */
    stand: string;
    periods: RecipeMealPeriod[];
}

export interface OrganizerRecipe {
    schema_version: number;
    /** Opaque version string from the backend; logged with queued replays. */
    version?: string;
    event_id?: number;
    organizer: { slug: string; name: string };
    database: { key: string; filename: string };
    api: { base_url: string; auth?: RecipeAuth };
    /** Static path/body variables (for example `event_id`). */
    context?: Record<string, string | number | boolean>;
    /** Values the operator selects on the device before accrediting. */
    context_options?: Record<string, RecipeContextOption>;
    capabilities: RecipeCapabilities;
    accreditation: {
        scope: AccreditationScope;
        unique: boolean;
        /**
         * v2 opt-in: the organizer allows repeated scans on the same calendar
         * date, so a guest accredited today is not blocked from a second
         * check-in (for example to reprint a slip). The server still enforces
         * the per-booking day limit.
         */
        repeat_same_day?: boolean;
    };
    roster: RecipeRoster;
    search: RecipeSearch;
    lookup?: RecipeLookup | null;
    mapping?: RecipeMapping | null;
    /** Optional v2 activity feed endpoint; falls back to roster-derived events. */
    activity?: RecipeActivity | null;
    /** Optional local meal tracking (never sent to the organizer API). */
    meals?: RecipeMeals | null;
    code: RecipeCode;
    endpoints: RecipeEndpoints;
    responses: RecipeResponses;
    time: RecipeTime;
}

/**
 * The subset of a recipe the rest of the app consumes as a "profile".
 * Screen code reads capability flags from here; it never inspects a slug.
 */
export interface OrganizerProfileView {
    key: string;
    name: string;
    databaseName: string;
    apiBaseUrl: string;
    supportsStaff: boolean;
    supportsGifts: boolean;
    accreditationScope: AccreditationScope;
    minimumSearchLength: number;
    searchMode: RecipeSearchMode;
    rosterPageSize: number;
    recipe: OrganizerRecipe;
}
