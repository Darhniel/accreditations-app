import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OrganizerRecipe } from './organizerRecipes/types';

const backing = vi.hoisted(() => ({
    asyncStorage: new Map<string, string>(),
    secureStore: new Map<string, string>(),
}));

vi.mock('@react-native-async-storage/async-storage', () => ({
    default: {
        getItem: async (key: string) =>
            backing.asyncStorage.get(key) ?? null,
        setItem: async (key: string, value: string) => {
            backing.asyncStorage.set(key, value);
        },
        removeItem: async (key: string) => {
            backing.asyncStorage.delete(key);
        },
    },
}));

vi.mock('expo-secure-store', () => ({
    getItemAsync: async (key: string) =>
        backing.secureStore.get(key) ?? null,
    setItemAsync: async (key: string, value: string) => {
        backing.secureStore.set(key, value);
    },
    deleteItemAsync: async (key: string) => {
        backing.secureStore.delete(key);
    },
}));

const jsonResponse = (
    body: unknown,
    status = 200,
    etag?: string
): Response =>
    ({
        ok: status >= 200 && status < 300,
        status,
        json: async () => body,
        headers: {
            get: (name: string) =>
                name.toLowerCase() === 'etag' ? (etag ?? null) : null,
        },
    }) as unknown as Response;

const fetchMock = vi.fn();

const EVENT = {
    id: 5,
    organizer_id: 1,
    organizer: {
        id: 1,
        slug: 'flyingfish',
        name: 'Flying Fish',
        api_base_url: 'https://flyingfish.example/api',
    },
};

const redactedRecipe = (FLYINGFISH_RECIPE: OrganizerRecipe): OrganizerRecipe => ({
    ...FLYINGFISH_RECIPE,
    schema_version: 2,
    api: { base_url: 'https://flyingfish-registry.example/api' },
});

const perEventRecipe = (
    redacted: OrganizerRecipe
): OrganizerRecipe => ({
    ...redacted,
    event_id: EVENT.id,
    version: '2026-12-15T10:00:00Z',
    api: {
        base_url: 'https://flyingfish.example/api',
        auth: { type: 'bearer', token: 'per-event-secret' },
    },
});

async function loadModules(env: { hub?: string; dynamic?: string } = {}) {
    vi.resetModules();
    vi.unstubAllEnvs();
    vi.stubEnv('EXPO_PUBLIC_HUB_RECIPES', env.hub ?? '1');
    vi.stubEnv('EXPO_PUBLIC_DYNAMIC_RECIPES', env.dynamic ?? '0');
    vi.stubEnv('EXPO_PUBLIC_API_URL', 'http://localhost:8000/api');

    const registry = await import('./organizerRecipeRegistry');
    const organizer = await import('./eventOrganizer');
    const profiles = await import('./organizerProfiles');
    const bundled = await import('./organizerRecipes/bundled');
    return { registry, organizer, profiles, bundled };
}

beforeEach(() => {
    backing.asyncStorage.clear();
    backing.secureStore.clear();
    backing.secureStore.set('access_token', 'app-access-token');
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.resetModules();
});

describe('organizer recipe resolution with auth', () => {
    it('prefers the auth-bearing per-event recipe over a redacted registry list', async () => {
        const { registry, organizer, profiles, bundled } = await loadModules({
            hub: '1',
            dynamic: '1',
        });
        const redacted = redactedRecipe(bundled.FLYINGFISH_RECIPE);
        const authorized = perEventRecipe(redacted);
        backing.asyncStorage.set(
            'organizer_recipes:v1',
            JSON.stringify({
                etag: '"list-etag"',
                fetchedAt: 1,
                recipes: [redacted],
            })
        );

        fetchMock.mockImplementation(async (input: string) => {
            if (input.includes(`/events/${EVENT.id}/recipe/`)) {
                return jsonResponse(authorized);
            }
            if (input.includes('/organizer-recipes/')) {
                return jsonResponse(
                    { schema_version: 1, count: 1, recipes: [redacted] },
                    200,
                    '"list-etag"'
                );
            }
            throw new Error(`Unexpected request: ${input}`);
        });

        organizer.registerEventOrganizer(EVENT);
        const resolved = await registry.resolveOrganizerRecipeForEvent(
            EVENT.id
        );

        expect(resolved.api.auth).toEqual({
            type: 'bearer',
            token: 'per-event-secret',
        });
        expect(resolved.event_id).toBe(EVENT.id);
        expect(String(fetchMock.mock.calls[0][0])).toMatch(
            /\/events\/5\/recipe\/$/
        );
        const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        expect((init.headers as Record<string, string>).Authorization).toBe(
            'Bearer app-access-token'
        );

        const profile = profiles.registerOrganizerRecipe(resolved, EVENT.id);
        profiles.setActiveOrganizerProfileKey(profile.key, EVENT.id);

        // A later registry refresh delivers the redacted list; the active
        // event must keep the credentials authorized for it.
        await registry.refreshRecipeRegistry();

        expect(
            profiles.getActiveOrganizerRecipe().api.auth
        ).toEqual({
            type: 'bearer',
            token: 'per-event-secret',
        });
        expect(
            profiles.resolveOrganizerProfileForEvent(EVENT.id).recipe.api.auth
        ).toEqual({
            type: 'bearer',
            token: 'per-event-secret',
        });
    });

    it('falls back to the cached per-event recipe with auth when offline', async () => {
        const { registry, organizer, bundled } = await loadModules({
            hub: '1',
            dynamic: '0',
        });
        const authorized = perEventRecipe(
            redactedRecipe(bundled.FLYINGFISH_RECIPE)
        );
        backing.asyncStorage.set(
            `organizer_recipe:${EVENT.id}`,
            JSON.stringify(authorized)
        );
        fetchMock.mockRejectedValue(new Error('offline'));

        organizer.registerEventOrganizer(EVENT);
        const resolved = await registry.resolveOrganizerRecipeForEvent(
            EVENT.id
        );

        expect(resolved.api.auth).toEqual({
            type: 'bearer',
            token: 'per-event-secret',
        });
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('uses the redacted registry recipe when the per-event fetch fails and no event cache exists', async () => {
        const { registry, organizer, bundled } = await loadModules({
            hub: '1',
            dynamic: '1',
        });
        const redacted = redactedRecipe(bundled.FLYINGFISH_RECIPE);
        backing.asyncStorage.set(
            'organizer_recipes:v1',
            JSON.stringify({
                etag: null,
                fetchedAt: 1,
                recipes: [redacted],
            })
        );
        fetchMock.mockRejectedValue(new Error('offline'));

        organizer.registerEventOrganizer(EVENT);
        const resolved = await registry.resolveOrganizerRecipeForEvent(
            EVENT.id
        );

        expect(resolved.api.base_url).toBe(
            'https://flyingfish-registry.example/api'
        );
        expect(resolved.api.auth).toBeUndefined();
    });

    it('uses the bundled recipe when no registry or event recipe is reachable', async () => {
        const { registry, organizer, bundled } = await loadModules({
            hub: '1',
            dynamic: '0',
        });
        fetchMock.mockRejectedValue(new Error('offline'));

        organizer.registerEventOrganizer(EVENT);
        const resolved = await registry.resolveOrganizerRecipeForEvent(
            EVENT.id
        );

        expect(resolved.api.base_url).toBe(
            bundled.FLYINGFISH_RECIPE.api.base_url
        );
        expect(resolved.organizer.slug).toBe('flyingfish');
    });
});
