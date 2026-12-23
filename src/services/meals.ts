import type { MealDisplayName, MealName } from '@/types';
import { getActiveOrganizerRecipe } from './organizerProfiles';
import type {
    OrganizerRecipe,
    RecipeMeals,
    RecipeMealPeriod,
} from './organizerRecipes';
import { getServerMinutes } from './serverTime';
import { normalizeStandLabel } from './terminalStand';

export const MEAL_NAMES: readonly MealName[] = [
    'Breakfast',
    'Lunch',
    'Dinner',
];

export const MEAL_DISPLAY_NAMES: readonly MealDisplayName[] = [
    ...MEAL_NAMES,
    'Unspecified',
];

export function isMealName(value: unknown): value is MealName {
    return (
        typeof value === 'string' &&
        (MEAL_NAMES as readonly string[]).includes(value)
    );
}

/** Legacy rows and activity without meal metadata display as Unspecified. */
export function normalizeMealDisplay(value: unknown): MealDisplayName {
    return isMealName(value) ? value : 'Unspecified';
}

const minutesOfDay = (value: string): number | null => {
    const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
    if (!match) return null;
    return Number(match[1]) * 60 + Number(match[2]);
};

/**
 * Returns the meal-tracking configuration when `stand` is the configured
 * meal-service stand. Matching is normalized so "Lobby" and " lobby " agree.
 */
export function recipeMealsForStand(
    recipe: OrganizerRecipe | null | undefined,
    stand: string | null | undefined
): RecipeMeals | null {
    if (!recipe?.meals) return null;
    const needle = normalizeStandLabel(stand ?? '');
    if (!needle) return null;
    return normalizeStandLabel(recipe.meals.stand) === needle
        ? recipe.meals
        : null;
}

/** True when the active organizer recipe serves tracked meals at this stand. */
export function isMealTrackingStand(
    stand: string | null | undefined,
    recipe: OrganizerRecipe = getActiveOrganizerRecipe()
): boolean {
    return Boolean(recipeMealsForStand(recipe, stand));
}

/** Ordered meal periods configured for the active recipe. */
export function mealPeriodsForRecipe(
    recipe: OrganizerRecipe | null | undefined
): readonly RecipeMealPeriod[] {
    return recipe?.meals?.periods ?? [];
}

/** Automatic meal selection based on Africa/Lagos time; null outside windows. */
export function defaultMealForTime(
    now: number = Date.now(),
    recipe: OrganizerRecipe = getActiveOrganizerRecipe()
): MealName | null {
    const periods = mealPeriodsForRecipe(recipe);
    if (periods.length === 0) return null;
    const minutes = getServerMinutes(now);
    for (const period of periods) {
        const start = minutesOfDay(period.start);
        const end = minutesOfDay(period.end);
        if (start === null || end === null) continue;
        // Meals do not cross midnight: start <= time < end.
        if (minutes >= start && minutes < end) return period.meal;
    }
    return null;
}
