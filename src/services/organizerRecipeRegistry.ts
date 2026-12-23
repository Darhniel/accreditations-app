/**
 * Remote organizer recipe registry.
 *
 * When `EXPO_PUBLIC_DYNAMIC_RECIPES=1`, the app refreshes its recipe list from
 * `GET /organizer-recipes/` and keeps the result on the device:
 *
 * - ETag revalidation so an unchanged registry costs one 304;
 * - full schema validation before anything is registered;
 * - last-known-good: a failed refresh or an invalid payload never replaces the
 *   recipes that already work;
 * - bundled fallback for every organizer the app supports offline.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import { API_BASE_URL } from './apiConfig';
import { organizerSlugForEvent } from './eventOrganizer';
import {
    bundledRecipeForSlug,
    withBundledRecipeDefaults,
} from './organizerRecipes/bundled';
import { UnsupportedOrganizerError } from './organizerRecipes/errors';
import { parseOrganizerRecipe } from './organizerRecipes/schema';
import type { OrganizerRecipe } from './organizerRecipes/types';
import { registerOrganizerRecipe } from './organizerProfiles';

/** Dynamic registry is opt-in so a production build behaves predictably. */
export const DYNAMIC_RECIPES_ENABLED =
    process.env.EXPO_PUBLIC_DYNAMIC_RECIPES === '1';

/** Per-event recipe fetch, kept for events whose recipe is not in the list. */
export const HUB_RECIPES_ENABLED =
    process.env.EXPO_PUBLIC_HUB_RECIPES === '1';

const RECIPE_LIST_CACHE_KEY = 'organizer_recipes:v1';
const EVENT_RECIPE_CACHE_PREFIX = 'organizer_recipe:';

interface RecipeListCache {
    etag: string | null;
    recipes: OrganizerRecipe[];
    fetchedAt: number;
}

const registry = new Map<string, OrganizerRecipe>();
let hydratePromise: Promise<void> | null = null;

const isObject = (value: unknown): value is Record<string, unknown> =>
    Boolean(value) && typeof value === 'object' && !Array.isArray(value);

// ==========================================
// REGISTRY
// ==========================================

const applyRecipes = (recipes: OrganizerRecipe[]): void => {
    for (const recipe of recipes) {
        const merged = withBundledRecipeDefaults(recipe);
        registry.set(merged.organizer.slug, merged);
        registerOrganizerRecipe(merged);
    }
};

export const getRegisteredRecipe = (
    slug: string
): OrganizerRecipe | null => registry.get(slug) ?? null;

/** Registers a recipe without a backend (tests and local mocks). */
export const registerDynamicRecipe = (recipe: OrganizerRecipe): void => {
    applyRecipes([recipe]);
};

// ==========================================
// DEVICE CACHE
// ==========================================

const readRecipeListCache = async (): Promise<RecipeListCache | null> => {
    try {
        const raw = await AsyncStorage.getItem(RECIPE_LIST_CACHE_KEY);
        if (!raw) return null;
        const parsed: unknown = JSON.parse(raw);
        if (!isObject(parsed)) return null;

        const recipes = Array.isArray(parsed.recipes)
            ? parsed.recipes
                  .map(parseOrganizerRecipe)
                  .filter((recipe): recipe is OrganizerRecipe => recipe !== null)
            : [];

        return {
            etag: typeof parsed.etag === 'string' ? parsed.etag : null,
            recipes,
            fetchedAt:
                typeof parsed.fetchedAt === 'number' ? parsed.fetchedAt : 0,
        };
    } catch {
        return null;
    }
};

const writeRecipeListCache = async (cache: RecipeListCache): Promise<void> => {
    try {
        await AsyncStorage.setItem(
            RECIPE_LIST_CACHE_KEY,
            JSON.stringify(cache)
        );
    } catch {
        // A cache write failure must never block scanning.
    }
};

const readCachedEventRecipe = async (
    eventId: number
): Promise<OrganizerRecipe | null> => {
    try {
        const raw = await AsyncStorage.getItem(
            `${EVENT_RECIPE_CACHE_PREFIX}${eventId}`
        );
        if (!raw) return null;
        const recipe = parseOrganizerRecipe(JSON.parse(raw));
        return recipe ? withBundledRecipeDefaults(recipe) : null;
    } catch {
        return null;
    }
};

const cacheEventRecipe = async (
    eventId: number,
    recipe: OrganizerRecipe
): Promise<void> => {
    try {
        await AsyncStorage.setItem(
            `${EVENT_RECIPE_CACHE_PREFIX}${eventId}`,
            JSON.stringify(recipe)
        );
    } catch {
        // Cache failures must never block scanning.
    }
};

// ==========================================
// REFRESH
// ==========================================

const extractRecipeList = (body: unknown): unknown[] | null => {
    if (Array.isArray(body)) return body;
    if (isObject(body) && Array.isArray(body.recipes)) return body.recipes;
    return null;
};

/** Loads the cached registry once per session. */
export const hydrateRecipeRegistry = (): Promise<void> => {
    if (!DYNAMIC_RECIPES_ENABLED) return Promise.resolve();
    if (!hydratePromise) {
        hydratePromise = readRecipeListCache()
            .then((cached) => {
                if (cached) applyRecipes(cached.recipes);
            })
            .catch(() => undefined);
    }
    return hydratePromise;
};

export interface RecipeRegistryRefresh {
    source: 'network' | 'not-modified' | 'disabled';
    applied: number;
    etag: string | null;
}

/**
 * Refreshes the registry from the backend. Throws on transport or payload
 * errors, but the previously registered (last-known-good) recipes survive.
 */
export const refreshRecipeRegistry = async (): Promise<RecipeRegistryRefresh> => {
    if (!DYNAMIC_RECIPES_ENABLED) {
        return { source: 'disabled', applied: 0, etag: null };
    }
    if (!API_BASE_URL) {
        throw new Error(
            'The app API is not configured. Set EXPO_PUBLIC_API_URL for this build.'
        );
    }

    const cached = await readRecipeListCache();
    const token = await SecureStore.getItemAsync('access_token');
    const headers: Record<string, string> = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (cached?.etag) headers['If-None-Match'] = cached.etag;

    let response: Response;
    try {
        response = await fetch(`${API_BASE_URL}/organizer-recipes/`, {
            headers,
        });
    } catch {
        throw new Error('Could not reach the organizer recipe registry.');
    }

    if (response.status === 304) {
        if (cached) applyRecipes(cached.recipes);
        return {
            source: 'not-modified',
            applied: cached?.recipes.length ?? 0,
            etag: cached?.etag ?? null,
        };
    }

    if (!response.ok) {
        throw new Error(
            `The organizer recipe registry rejected the request (${response.status}).`
        );
    }

    const body: unknown = await response.json().catch(() => null);
    const list = extractRecipeList(body);
    if (!list) {
        throw new Error(
            'The organizer recipe registry returned an invalid payload.'
        );
    }

    const recipes: OrganizerRecipe[] = [];
    for (const item of list) {
        const recipe = parseOrganizerRecipe(item);
        if (recipe) recipes.push(recipe);
    }

    if (list.length > 0 && recipes.length === 0) {
        // Nothing usable arrived; keep the last-known-good recipes working.
        if (cached) applyRecipes(cached.recipes);
        throw new Error(
            'The organizer recipe registry returned no valid recipes.'
        );
    }

    const etag = response.headers.get('ETag');
    await writeRecipeListCache({ etag, recipes, fetchedAt: Date.now() });
    applyRecipes(recipes);

    return { source: 'network', applied: recipes.length, etag };
};

// ==========================================
// PER-EVENT RECIPE (legacy path)
// ==========================================

const fetchEventRecipe = async (
    eventId: number
): Promise<OrganizerRecipe | null> => {
    if (!API_BASE_URL) return null;

    const token = await SecureStore.getItemAsync('access_token');
    const response = await fetch(`${API_BASE_URL}/events/${eventId}/recipe/`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
    });

    if (response.status === 404) return null;

    const body: unknown = await response.json().catch(() => null);

    if (!response.ok) {
        if (
            response.status === 400 &&
            isObject(body) &&
            body.error === 'unsupported_organizer'
        ) {
            throw new UnsupportedOrganizerError(
                typeof body.message === 'string' && body.message
                    ? body.message
                    : 'This event organizer is not supported yet.'
            );
        }
        return null;
    }

    const recipe = parseOrganizerRecipe(body);
    if (!recipe) return null;
    const merged = withBundledRecipeDefaults(recipe);
    await cacheEventRecipe(eventId, merged);
    return merged;
};

// ==========================================
// RESOLUTION
// ==========================================

/**
 * Resolution order for one event:
 *
 * 1. the per-event recipe from the backend (authoritative for this event and
 *    the only delivery path that carries `api.auth` for assigned ambassadors);
 * 2. the cached per-event recipe from the last successful delivery, so an
 *    offline launch keeps the credentials that were authorized for the event;
 * 3. the dynamic registry (remote or last-known-good cached recipe). Registry
 *    lists redact `api.auth` for non-admin callers, so they must not shadow an
 *    authorized per-event recipe;
 * 4. the bundled recipe for that organizer;
 * 5. otherwise fail closed with `UnsupportedOrganizerError`.
 */
export const resolveOrganizerRecipeForEvent = async (
    eventId: number
): Promise<OrganizerRecipe> => {
    const slug = organizerSlugForEvent(eventId);

    await hydrateRecipeRegistry();

    if (HUB_RECIPES_ENABLED) {
        try {
            const remote = await fetchEventRecipe(eventId);
            if (remote) {
                applyRecipes([remote]);
                return remote;
            }
        } catch (error) {
            if (error instanceof UnsupportedOrganizerError) throw error;
            // Network, auth, and server errors fall back to cached/bundled data.
        }

        const cached = await readCachedEventRecipe(eventId);
        if (cached) {
            registerOrganizerRecipe(cached, eventId);
            return cached;
        }
    }

    const registered = getRegisteredRecipe(slug);
    if (registered) return withBundledRecipeDefaults(registered);

    const bundled = bundledRecipeForSlug(slug);
    if (bundled) return bundled;

    throw new UnsupportedOrganizerError(
        `This event's organizer (${slug}) is not supported yet.`
    );
};
