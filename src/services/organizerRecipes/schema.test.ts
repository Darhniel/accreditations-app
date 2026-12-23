import { describe, expect, it } from 'vitest';
import {
    BUNDLED_RECIPES,
    FLYINGFISH_RECIPE,
    HAKUNA_RECIPE,
    MOCK_RECIPE,
    withBundledRecipeDefaults,
} from './bundled';
import { parseOrganizerRecipe, validateOrganizerRecipe } from './schema';

describe('bundled recipes validate', () => {
    it.each([...BUNDLED_RECIPES, MOCK_RECIPE])(
        '$organizer.slug satisfies the recipe schema',
        (recipe) => {
            expect(validateOrganizerRecipe(recipe)).toEqual({
                valid: true,
                errors: [],
            });
        }
    );
});

describe('schema rejections', () => {
    it('rejects a recipe with an unknown pagination strategy', () => {
        const result = validateOrganizerRecipe({
            ...FLYINGFISH_RECIPE,
            roster: { ...FLYINGFISH_RECIPE.roster, pagination: 'infinite' },
        });

        expect(result.valid).toBe(false);
        expect(result.errors.join('\n')).toContain('roster.pagination');
    });

    it('rejects a recipe without a database identity', () => {
        const result = validateOrganizerRecipe({
            ...FLYINGFISH_RECIPE,
            database: { key: '', filename: '' },
        });

        expect(result.valid).toBe(false);
        expect(result.errors.join('\n')).toContain('database.key');
    });

    it('rejects a newer schema version instead of guessing', () => {
        const result = validateOrganizerRecipe({
            ...FLYINGFISH_RECIPE,
            schema_version: 3,
        });

        expect(result.valid).toBe(false);
        expect(result.errors.join('\n')).toContain('schema_version');
    });

    it('returns null when parsing an invalid recipe', () => {
        expect(parseOrganizerRecipe({ hello: 'world' })).toBeNull();
    });
});

describe('schema v2', () => {
    it('accepts v1 recipes unchanged', () => {
        expect(validateOrganizerRecipe(FLYINGFISH_RECIPE).valid).toBe(true);
        expect(validateOrganizerRecipe(HAKUNA_RECIPE).valid).toBe(true);
    });

    it('accepts cursor pagination and v2 search modes', () => {
        const result = validateOrganizerRecipe({
            ...HAKUNA_RECIPE,
            roster: {
                ...HAKUNA_RECIPE.roster,
                pagination: 'cursor',
                cursor_param: 'cursor',
                cursor_path: 'next_cursor',
            },
            search: { mode: 'roster', min_length: 2 },
        });

        expect(result).toEqual({ valid: true, errors: [] });
    });

    it('allows a recipe with no search path when search is disabled', () => {
        const result = validateOrganizerRecipe({
            ...HAKUNA_RECIPE,
            search: { mode: 'none', min_length: 1 },
        });

        expect(result).toEqual({ valid: true, errors: [] });
    });

    it('rejects a v2 recipe in server search mode without a path', () => {
        const result = validateOrganizerRecipe({
            ...HAKUNA_RECIPE,
            search: { mode: 'server', min_length: 2 },
        });

        expect(result.valid).toBe(false);
        expect(result.errors.join('\n')).toContain('search.path');
    });

    it('rejects an invalid auth block', () => {
        const result = validateOrganizerRecipe({
            ...HAKUNA_RECIPE,
            api: {
                ...HAKUNA_RECIPE.api,
                auth: { type: 'api_key', in: 'cookie', name: '', token: '' },
            },
        });

        const errors = result.errors.join('\n');
        expect(result.valid).toBe(false);
        expect(errors).toContain('api.auth.in');
        expect(errors).toContain('api.auth.name');
        expect(errors).toContain('api.auth.token');
    });

    it('rejects an invalid context option', () => {
        const result = validateOrganizerRecipe({
            ...HAKUNA_RECIPE,
            context_options: {
                accreditation_point_id: {
                    label: '',
                    path: '',
                    items_path: 'points',
                    value_path: 'id',
                    label_path: '',
                },
            },
        });

        const errors = result.errors.join('\n');
        expect(result.valid).toBe(false);
        expect(errors).toContain('context_options.accreditation_point_id.label');
        expect(errors).toContain('context_options.accreditation_point_id.path');
    });

    it('rejects unknown guest mapping keys', () => {
        const result = validateOrganizerRecipe({
            ...HAKUNA_RECIPE,
            mapping: {
                ...HAKUNA_RECIPE.mapping,
                guest: { ...HAKUNA_RECIPE.mapping?.guest, nickname: 'x' },
            },
        });

        expect(result.valid).toBe(false);
        expect(result.errors.join('\n')).toContain('mapping.guest.nickname');
    });

    it('rejects an invalid activity block', () => {
        const result = validateOrganizerRecipe({
            ...HAKUNA_RECIPE,
            activity: { path: '', items_path: '', time_path: 42 },
        });

        const errors = result.errors.join('\n');
        expect(result.valid).toBe(false);
        expect(errors).toContain('activity.path');
        expect(errors).toContain('activity.items_path');
        expect(errors).toContain('activity.time_path');
    });

    it('accepts an optional meals configuration and rejects invalid windows', () => {
        expect(
            validateOrganizerRecipe({
                ...HAKUNA_RECIPE,
                meals: {
                    stand: 'Dining Hall',
                    periods: [
                        { meal: 'Brunch', start: '11:00', end: '12:00' },
                    ],
                },
            }).errors.join('\n')
        ).toContain('meals.periods.0.meal');

        expect(
            validateOrganizerRecipe({
                ...HAKUNA_RECIPE,
                meals: {
                    stand: 'Dining Hall',
                    periods: [
                        { meal: 'Dinner', start: '22:00', end: '24:00' },
                    ],
                },
            }).valid
        ).toBe(false);

        expect(
            validateOrganizerRecipe({
                ...HAKUNA_RECIPE,
                meals: {
                    stand: 'Dining Hall',
                    periods: [
                        { meal: 'Dinner', start: '20:00', end: '18:00' },
                    ],
                },
            }).errors.join('\n')
        ).toContain('meals.periods.0.end');

        expect(
            validateOrganizerRecipe({
                ...HAKUNA_RECIPE,
                meals: {
                    stand: 'Dining Hall',
                    periods: [
                        { meal: 'Dinner', start: '18:00', end: '22:00' },
                    ],
                },
            })
        ).toEqual({ valid: true, errors: [] });
    });

    it('backfills bundled meal settings without overwriting recipe values', () => {
        const remote = {
            ...HAKUNA_RECIPE,
            schema_version: 2 as const,
            meals: null,
        };
        expect(withBundledRecipeDefaults(remote).meals).toEqual(
            HAKUNA_RECIPE.meals
        );

        const custom = {
            ...HAKUNA_RECIPE,
            meals: {
                stand: 'Dining Hall',
                periods: [
                    { meal: 'Lunch' as const, start: '12:00', end: '14:00' },
                ],
            },
        };
        expect(withBundledRecipeDefaults(custom).meals).toEqual(custom.meals);
        expect(withBundledRecipeDefaults(FLYINGFISH_RECIPE).meals).toBeUndefined();
    });
});
