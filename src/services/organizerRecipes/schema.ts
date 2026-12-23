/**
 * Runtime validation for organizer recipes.
 *
 * Recipes arrive from three places (the backend, the device cache, and the
 * bundle), so every one of them is checked before the engine trusts it. This is
 * the single validator used by the registry, the offline cache read, and
 * `scripts/validate-recipe.ts`.
 *
 * Schema v1 stays valid. Schema v2 adds optional blocks for path/context
 * templating, richer response/mapping dot paths, cursor pagination, optional
 * auth, selectable context options, and roster-detail enrichment.
 */

import {
    SUPPORTED_RECIPE_SCHEMA_VERSIONS,
    type AccreditationScope,
    type OrganizerRecipe,
    type RecipeDateFormat,
    type RecipePagination,
    type RecipeSearchMode,
} from './types';

export interface RecipeValidationResult {
    valid: boolean;
    errors: string[];
}

const PAGINATION_VALUES: RecipePagination[] = [
    'page_number',
    'limit_offset',
    'cursor',
    'none',
];
const SCOPE_VALUES: AccreditationScope[] = ['daily', 'lifetime'];
const DATE_FORMAT_VALUES: RecipeDateFormat[] = ['iso', 'dd/mm/yyyy'];
const SEARCH_MODE_VALUES: RecipeSearchMode[] = ['server', 'roster', 'none'];
const AUTH_TYPES = ['none', 'bearer', 'api_key', 'basic'] as const;
const MEAL_NAME_VALUES = ['Breakfast', 'Lunch', 'Dinner'] as const;
const TIME_OF_DAY_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

const timeOfDayMinutes = (value: string): number => {
    const [hours, minutes] = value.split(':').map(Number);
    return hours * 60 + minutes;
};

const ENDPOINT_KEYS = [
    'scan',
    'manual',
    'manual_name',
    'gift',
    'gift_status',
    'staff_list',
    'staff_lookup',
    'staff_accredit',
] as const;

const GUEST_MAPPING_KEYS = [
    'id',
    'name',
    'names',
    'code',
    'email',
    'phone',
    'accredited',
    'accredited_at',
    'cards',
    'used_days',
    'remaining_days',
    'can_accredit',
    'package_type',
    'booking_status',
    'photo_url',
] as const;

const CARD_MAPPING_KEYS = [
    'token',
    'name',
    'type',
    'accredited',
    'accredited_at',
    'used_days',
    'remaining_days',
    'can_accredit',
    'photo_url',
] as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
    Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const isNonEmptyString = (value: unknown): value is string =>
    typeof value === 'string' && value.trim().length > 0;

const isStringArray = (value: unknown): value is string[] =>
    Array.isArray(value) && value.every((item) => typeof item === 'string');

const isNumberArray = (value: unknown): value is number[] =>
    Array.isArray(value) && value.every((item) => typeof item === 'number');

type AddError = (path: string, message: string) => void;

const validateEndpoint = (
    path: string,
    endpoint: unknown,
    add: AddError
): void => {
    if (endpoint === null) return;
    if (!isRecord(endpoint)) {
        add(path, 'expected an object or null');
        return;
    }
    if (endpoint.method !== 'GET' && endpoint.method !== 'POST') {
        add(`${path}.method`, "expected 'GET' or 'POST'");
    }
    if (!isNonEmptyString(endpoint.path)) {
        add(`${path}.path`, 'expected a non-empty string');
    }
    if (endpoint.body !== undefined) {
        if (!isRecord(endpoint.body)) {
            add(`${path}.body`, 'expected an object');
        } else {
            for (const [key, value] of Object.entries(endpoint.body)) {
                const type = typeof value;
                if (type !== 'string' && type !== 'number' && type !== 'boolean') {
                    add(
                        `${path}.body.${key}`,
                        'expected a string, number, or boolean'
                    );
                }
            }
        }
    }
    if (endpoint.query !== undefined) {
        if (!isRecord(endpoint.query)) {
            add(`${path}.query`, 'expected an object');
        } else {
            for (const [key, value] of Object.entries(endpoint.query)) {
                if (typeof value !== 'string') {
                    add(`${path}.query.${key}`, 'expected a string');
                }
            }
        }
    }
    for (const flag of [
        'body_field',
        'body_passthrough',
        'optional_name',
    ] as const) {
        if (endpoint[flag] !== undefined && typeof endpoint[flag] !== 'boolean') {
            add(`${path}.${flag}`, 'expected a boolean');
        }
    }
};

const validateAuth = (path: string, auth: unknown, add: AddError): void => {
    if (auth === undefined) return;
    if (!isRecord(auth)) {
        add(path, 'expected an object');
        return;
    }
    if (
        !AUTH_TYPES.includes(
            auth.type as (typeof AUTH_TYPES)[number]
        )
    ) {
        add(
            `${path}.type`,
            `expected one of ${AUTH_TYPES.join(', ')}`
        );
        return;
    }
    if (auth.type === 'bearer') {
        if (!isNonEmptyString(auth.token)) {
            add(`${path}.token`, 'expected a non-empty string');
        }
    } else if (auth.type === 'api_key') {
        if (auth.in !== 'header' && auth.in !== 'query') {
            add(`${path}.in`, "expected 'header' or 'query'");
        }
        if (!isNonEmptyString(auth.name)) {
            add(`${path}.name`, 'expected a non-empty string');
        }
        if (!isNonEmptyString(auth.token)) {
            add(`${path}.token`, 'expected a non-empty string');
        }
    } else if (auth.type === 'basic') {
        if (typeof auth.username !== 'string') {
            add(`${path}.username`, 'expected a string');
        }
        if (typeof auth.password !== 'string') {
            add(`${path}.password`, 'expected a string');
        }
    }
};

export function validateOrganizerRecipe(value: unknown): RecipeValidationResult {
    const errors: string[] = [];
    const add: AddError = (path, message) => {
        errors.push(`${path}: ${message}`);
    };

    if (!isRecord(value)) {
        return { valid: false, errors: ['recipe: expected an object'] };
    }

    const version = value.schema_version;
    const isSupportedVersion =
        typeof version === 'number' &&
        (SUPPORTED_RECIPE_SCHEMA_VERSIONS as readonly number[]).includes(
            version
        );
    if (!isSupportedVersion) {
        add(
            'schema_version',
            `expected one of ${SUPPORTED_RECIPE_SCHEMA_VERSIONS.join(', ')}, received ${JSON.stringify(version)}`
        );
    }
    if (value.version !== undefined && typeof value.version !== 'string') {
        add('version', 'expected a string');
    }
    if (value.event_id !== undefined && typeof value.event_id !== 'number') {
        add('event_id', 'expected a number');
    }

    const organizer = value.organizer;
    if (!isRecord(organizer)) {
        add('organizer', 'expected an object');
    } else {
        if (!isNonEmptyString(organizer.slug)) {
            add('organizer.slug', 'expected a non-empty string');
        }
        if (!isNonEmptyString(organizer.name)) {
            add('organizer.name', 'expected a non-empty string');
        }
    }

    const database = value.database;
    if (!isRecord(database)) {
        add('database', 'expected an object');
    } else {
        if (!isNonEmptyString(database.key)) {
            add('database.key', 'expected a non-empty string');
        }
        if (!isNonEmptyString(database.filename)) {
            add('database.filename', 'expected a non-empty string');
        }
    }

    const api = value.api;
    if (!isRecord(api)) {
        add('api', 'expected an object');
    } else {
        if (!isNonEmptyString(api.base_url)) {
            add('api.base_url', 'expected a non-empty string');
        }
        validateAuth('api.auth', api.auth, add);
    }

    if (value.context !== undefined) {
        if (!isRecord(value.context)) {
            add('context', 'expected an object');
        } else {
            for (const [key, item] of Object.entries(value.context)) {
                if (
                    typeof item !== 'string' &&
                    typeof item !== 'number' &&
                    typeof item !== 'boolean'
                ) {
                    add(
                        `context.${key}`,
                        'expected a string, number, or boolean'
                    );
                }
            }
        }
    }

    if (value.context_options !== undefined) {
        if (!isRecord(value.context_options)) {
            add('context_options', 'expected an object');
        } else {
            for (const [key, option] of Object.entries(value.context_options)) {
                const path = `context_options.${key}`;
                if (!isRecord(option)) {
                    add(path, 'expected an object');
                    continue;
                }
                if (!isNonEmptyString(option.label)) {
                    add(`${path}.label`, 'expected a non-empty string');
                }
                if (
                    option.description !== undefined &&
                    typeof option.description !== 'string'
                ) {
                    add(`${path}.description`, 'expected a string');
                }
                if (
                    option.required !== undefined &&
                    typeof option.required !== 'boolean'
                ) {
                    add(`${path}.required`, 'expected a boolean');
                }
                for (const field of [
                    'path',
                    'items_path',
                    'value_path',
                    'label_path',
                ] as const) {
                    if (!isNonEmptyString(option[field])) {
                        add(`${path}.${field}`, 'expected a non-empty string');
                    }
                }
            }
        }
    }

    const capabilities = value.capabilities;
    if (!isRecord(capabilities)) {
        add('capabilities', 'expected an object');
    } else {
        for (const flag of ['staff', 'gifts', 'roster_search'] as const) {
            if (typeof capabilities[flag] !== 'boolean') {
                add(`capabilities.${flag}`, 'expected a boolean');
            }
        }
    }

    const accreditation = value.accreditation;
    if (!isRecord(accreditation)) {
        add('accreditation', 'expected an object');
    } else {
        if (!SCOPE_VALUES.includes(accreditation.scope as AccreditationScope)) {
            add(
                'accreditation.scope',
                `expected one of ${SCOPE_VALUES.join(', ')}`
            );
        }
        if (typeof accreditation.unique !== 'boolean') {
            add('accreditation.unique', 'expected a boolean');
        }
        if (
            accreditation.repeat_same_day !== undefined &&
            typeof accreditation.repeat_same_day !== 'boolean'
        ) {
            add('accreditation.repeat_same_day', 'expected a boolean');
        }
    }

    const roster = value.roster;
    if (!isRecord(roster)) {
        add('roster', 'expected an object');
    } else {
        if (!isNonEmptyString(roster.path)) {
            add('roster.path', 'expected a non-empty string');
        }
        if (!PAGINATION_VALUES.includes(roster.pagination as RecipePagination)) {
            add(
                'roster.pagination',
                `expected one of ${PAGINATION_VALUES.join(', ')}`
            );
        }
        if (typeof roster.page_size !== 'number' || roster.page_size <= 0) {
            add('roster.page_size', 'expected a positive number');
        }
        for (const key of [
            'page_param',
            'page_size_param',
            'limit_param',
            'offset_param',
            'items_field',
            'total_field',
            'items_path',
            'total_path',
            'cursor_param',
            'cursor_path',
        ] as const) {
            if (roster[key] !== undefined && typeof roster[key] !== 'string') {
                add(`roster.${key}`, 'expected a string');
            }
        }
        if (roster.enrich !== undefined && roster.enrich !== null) {
            if (!isRecord(roster.enrich)) {
                add('roster.enrich', 'expected an object or null');
            } else {
                if (!isNonEmptyString(roster.enrich.path)) {
                    add('roster.enrich.path', 'expected a non-empty string');
                }
                if (
                    roster.enrich.response_path !== undefined &&
                    typeof roster.enrich.response_path !== 'string'
                ) {
                    add('roster.enrich.response_path', 'expected a string');
                }
            }
        }
    }

    const search = value.search;
    if (!isRecord(search)) {
        add('search', 'expected an object');
    } else {
        const mode = (search.mode ?? 'server') as RecipeSearchMode;
        if (!SEARCH_MODE_VALUES.includes(mode)) {
            add(
                'search.mode',
                `expected one of ${SEARCH_MODE_VALUES.join(', ')}`
            );
        }
        if (typeof search.min_length !== 'number' || search.min_length < 1) {
            add('search.min_length', 'expected a number of at least 1');
        }
        // v1 always used a server endpoint; v2 may filter the cached roster or
        // hide search entirely, so path/query_param are optional in those modes.
        const serverSearchRequired =
            version === 1 || mode === 'server';
        if (serverSearchRequired) {
            if (!isNonEmptyString(search.path)) {
                add('search.path', 'expected a non-empty string');
            }
            if (!isNonEmptyString(search.query_param)) {
                add('search.query_param', 'expected a non-empty string');
            }
        } else {
            if (search.path !== undefined && !isNonEmptyString(search.path)) {
                add('search.path', 'expected a non-empty string');
            }
            if (
                search.query_param !== undefined &&
                !isNonEmptyString(search.query_param)
            ) {
                add('search.query_param', 'expected a non-empty string');
            }
        }
        if (search.field_params !== undefined) {
            if (!isRecord(search.field_params)) {
                add('search.field_params', 'expected an object');
            } else {
                for (const [key, item] of Object.entries(search.field_params)) {
                    if (typeof item !== 'string') {
                        add(
                            `search.field_params.${key}`,
                            'expected a string'
                        );
                    }
                }
            }
        }
    }

    if (value.lookup !== undefined && value.lookup !== null) {
        if (!isRecord(value.lookup)) {
            add('lookup', 'expected an object or null');
        } else {
            if (!isNonEmptyString(value.lookup.path)) {
                add('lookup.path', 'expected a non-empty string');
            }
            for (const key of ['guest_path', 'card_path'] as const) {
                if (
                    value.lookup[key] !== undefined &&
                    typeof value.lookup[key] !== 'string'
                ) {
                    add(`lookup.${key}`, 'expected a string');
                }
            }
        }
    }

    if (value.mapping !== undefined && value.mapping !== null) {
        if (!isRecord(value.mapping)) {
            add('mapping', 'expected an object or null');
        } else {
            if (value.mapping.guest !== undefined) {
                if (!isRecord(value.mapping.guest)) {
                    add('mapping.guest', 'expected an object');
                } else {
                    for (const [key, item] of Object.entries(value.mapping.guest)) {
                        if (
                            !(GUEST_MAPPING_KEYS as readonly string[]).includes(key)
                        ) {
                            add(`mapping.guest.${key}`, 'unknown mapping key');
                        } else if (!isNonEmptyString(item)) {
                            add(
                                `mapping.guest.${key}`,
                                'expected a non-empty string'
                            );
                        }
                    }
                }
            }
            if (value.mapping.card !== undefined) {
                if (!isRecord(value.mapping.card)) {
                    add('mapping.card', 'expected an object');
                } else {
                    for (const [key, item] of Object.entries(value.mapping.card)) {
                        if (
                            !(CARD_MAPPING_KEYS as readonly string[]).includes(key)
                        ) {
                            add(`mapping.card.${key}`, 'unknown mapping key');
                        } else if (!isNonEmptyString(item)) {
                            add(
                                `mapping.card.${key}`,
                                'expected a non-empty string'
                            );
                        }
                    }
                }
            }
        }
    }

    if (value.activity !== undefined && value.activity !== null) {
        if (!isRecord(value.activity)) {
            add('activity', 'expected an object or null');
        } else {
            if (!isNonEmptyString(value.activity.path)) {
                add('activity.path', 'expected a non-empty string');
            }
            if (!isNonEmptyString(value.activity.items_path)) {
                add('activity.items_path', 'expected a non-empty string');
            }
            for (const key of [
                'id_path',
                'name_path',
                'point_path',
                'time_path',
                'accredited_at_path',
                'ok_path',
            ] as const) {
                if (
                    value.activity[key] !== undefined &&
                    typeof value.activity[key] !== 'string'
                ) {
                    add(`activity.${key}`, 'expected a string');
                }
            }
        }
    }

    if (value.meals !== undefined && value.meals !== null) {
        if (!isRecord(value.meals)) {
            add('meals', 'expected an object or null');
        } else {
            if (!isNonEmptyString(value.meals.stand)) {
                add('meals.stand', 'expected a non-empty string');
            }
            if (!Array.isArray(value.meals.periods) || value.meals.periods.length === 0) {
                add('meals.periods', 'expected a non-empty array');
            } else {
                value.meals.periods.forEach((period, index) => {
                    const path = `meals.periods.${index}`;
                    if (!isRecord(period)) {
                        add(path, 'expected an object');
                        return;
                    }
                    if (
                        !MEAL_NAME_VALUES.includes(
                            period.meal as (typeof MEAL_NAME_VALUES)[number]
                        )
                    ) {
                        add(
                            `${path}.meal`,
                            `expected one of ${MEAL_NAME_VALUES.join(', ')}`
                        );
                    }
                    const startValid =
                        typeof period.start === 'string' &&
                        TIME_OF_DAY_PATTERN.test(period.start);
                    const endValid =
                        typeof period.end === 'string' &&
                        TIME_OF_DAY_PATTERN.test(period.end);
                    if (!startValid) {
                        add(`${path}.start`, 'expected HH:MM');
                    }
                    if (!endValid) {
                        add(`${path}.end`, 'expected HH:MM');
                    }
                    if (
                        startValid &&
                        endValid &&
                        timeOfDayMinutes(period.end as string) <=
                            timeOfDayMinutes(period.start as string)
                    ) {
                        add(
                            `${path}.end`,
                            'expected a later time than start (windows cannot cross midnight)'
                        );
                    }
                });
            }
        }
    }

    const code = value.code;
    if (!isRecord(code)) {
        add('code', 'expected an object');
    } else {
        if (!isNonEmptyString(code.field)) {
            add('code.field', 'expected a non-empty string');
        }
        if (!isStringArray(code.aliases)) {
            add('code.aliases', 'expected an array of strings');
        }
    }

    const endpoints = value.endpoints;
    if (!isRecord(endpoints)) {
        add('endpoints', 'expected an object');
    } else {
        for (const key of ENDPOINT_KEYS) {
            if (endpoints[key] !== undefined) {
                validateEndpoint(`endpoints.${key}`, endpoints[key], add);
            }
        }
        if (endpoints.scan === undefined && endpoints.manual === undefined) {
            add('endpoints', 'expected a scan or manual endpoint');
        }
    }

    const responses = value.responses;
    if (!isRecord(responses)) {
        add('responses', 'expected an object');
    } else {
        if (!isNumberArray(responses.already_status)) {
            add('responses.already_status', 'expected an array of numbers');
        }
        if (!isStringArray(responses.already_codes)) {
            add('responses.already_codes', 'expected an array of strings');
        }
        if (!isStringArray(responses.conflict_codes)) {
            add('responses.conflict_codes', 'expected an array of strings');
        }
        for (const key of ['already_paths', 'conflict_paths', 'already_message_contains'] as const) {
            if (
                responses[key] !== undefined &&
                !isStringArray(responses[key])
            ) {
                add(`responses.${key}`, 'expected an array of strings');
            }
        }
        for (const key of [
            'guest_path',
            'message_path',
            'print_path',
            'accredited_at_path',
        ] as const) {
            if (
                responses[key] !== undefined &&
                !isNonEmptyString(responses[key])
            ) {
                add(`responses.${key}`, 'expected a non-empty string');
            }
        }
    }

    const time = value.time;
    if (!isRecord(time)) {
        add('time', 'expected an object');
    } else {
        if (!isNonEmptyString(time.timezone)) {
            add('time.timezone', 'expected a non-empty string');
        }
        if (typeof time.utc_offset_minutes !== 'number') {
            add('time.utc_offset_minutes', 'expected a number');
        }
        if (!DATE_FORMAT_VALUES.includes(time.date_format as RecipeDateFormat)) {
            add(
                'time.date_format',
                `expected one of ${DATE_FORMAT_VALUES.join(', ')}`
            );
        }
    }

    return { valid: errors.length === 0, errors };
}

/** Returns the recipe when it validates, otherwise `null`. */
export const parseOrganizerRecipe = (value: unknown): OrganizerRecipe | null =>
    validateOrganizerRecipe(value).valid ? (value as OrganizerRecipe) : null;
