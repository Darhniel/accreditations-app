import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
    defaultMealForTime,
    isMealName,
    isMealTrackingStand,
    normalizeMealDisplay,
    recipeMealsForStand,
} from './meals';
import { setActiveOrganizerProfileKey } from './organizerProfiles';
import { FLYINGFISH_RECIPE, HAKUNA_RECIPE } from './organizerRecipes/bundled';

describe('meal tracking configuration', () => {
    beforeEach(() => {
        setActiveOrganizerProfileKey('hakunamatata', 21);
    });

    afterEach(() => {
        setActiveOrganizerProfileKey('flyingfish');
    });

    it('tracks meals only at the configured Lobby stand', () => {
        expect(isMealTrackingStand('Lobby')).toBe(true);
        expect(isMealTrackingStand(' lobby ')).toBe(true);
        expect(isMealTrackingStand('Gate A')).toBe(false);
        expect(recipeMealsForStand(HAKUNA_RECIPE, 'Lobby')?.periods).toEqual([
            { meal: 'Breakfast', start: '06:00', end: '10:30' },
            { meal: 'Lunch', start: '12:00', end: '15:00' },
            { meal: 'Dinner', start: '18:00', end: '22:00' },
        ]);
        expect(recipeMealsForStand(FLYINGFISH_RECIPE, 'Lobby')).toBeNull();
    });

    it('selects meals automatically using Africa/Lagos time windows', () => {
        // Africa/Lagos is UTC+1. Windows are [start, end).
        expect(
            defaultMealForTime(Date.parse('2026-12-15T05:00:00Z'))
        ).toBe('Breakfast');
        expect(
            defaultMealForTime(Date.parse('2026-12-15T09:29:00Z'))
        ).toBe('Breakfast');
        expect(
            defaultMealForTime(Date.parse('2026-12-15T09:30:00Z'))
        ).toBeNull();
        expect(
            defaultMealForTime(Date.parse('2026-12-15T11:00:00Z'))
        ).toBe('Lunch');
        expect(
            defaultMealForTime(Date.parse('2026-12-15T14:00:00Z'))
        ).toBeNull();
        expect(
            defaultMealForTime(Date.parse('2026-12-15T17:00:00Z'))
        ).toBe('Dinner');
        expect(
            defaultMealForTime(Date.parse('2026-12-15T21:00:00Z'))
        ).toBeNull();
    });

    it('keeps legacy and unknown meal values as Unspecified', () => {
        expect(isMealName('Lunch')).toBe(true);
        expect(isMealName('Brunch')).toBe(false);
        expect(normalizeMealDisplay(null)).toBe('Unspecified');
        expect(normalizeMealDisplay('')).toBe('Unspecified');
        expect(normalizeMealDisplay('Breakfast')).toBe('Breakfast');
    });
});
