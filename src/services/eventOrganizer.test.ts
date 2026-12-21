import { afterEach, describe, expect, it, vi } from 'vitest';

const thrownBy = (fn: () => unknown): Error => {
    try {
        fn();
    } catch (error) {
        return error as Error;
    }
    throw new Error('Expected the call to throw.');
};

/**
 * The module reads its env flag at import time, so each case loads a fresh
 * copy with the flag stubbed before the import.
 */
async function loadEventOrganizer(fallbackFlag?: string) {
    vi.resetModules();
    vi.unstubAllEnvs();
    if (fallbackFlag !== undefined) {
        vi.stubEnv('EXPO_PUBLIC_LEGACY_ORGANIZER_FALLBACK', fallbackFlag);
    }
    return import('./eventOrganizer');
}

afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
});

describe('event organizer binding', () => {
    it('uses the organizer the backend bound to the event', async () => {
        const { registerEventOrganizer, organizerSlugForEvent } =
            await loadEventOrganizer();

        registerEventOrganizer({
            id: 1,
            organizer_id: 5,
            organizer: {
                id: 5,
                slug: 'ofada',
                name: 'Ofada Rice Day',
                api_base_url: 'https://ofada.example/api/v1',
            },
        });

        expect(organizerSlugForEvent(1)).toBe('ofada');
    });

    it('fails closed for an event with no binding by default', async () => {
        const { registerEventOrganizer, organizerSlugForEvent } =
            await loadEventOrganizer();

        registerEventOrganizer({
            id: 2,
            organizer_id: null,
            organizer: null,
        });

        const error = thrownBy(() => organizerSlugForEvent(2));

        expect(error.name).toBe('UnsupportedOrganizerError');
        expect(error.message).toMatch(/not bound to an organizer/);
    });

    it('fails closed when the bound organizer has no slug', async () => {
        const { registerEventOrganizer, organizerSlugForEvent } =
            await loadEventOrganizer();

        registerEventOrganizer({
            id: 3,
            organizer_id: 9,
            organizer: null,
        });

        expect(() => organizerSlugForEvent(3)).toThrow(
            /does not know that organizer/
        );
    });

    it('uses Flying Fish for an unbound event only with the legacy flag', async () => {
        const { registerEventOrganizer, organizerSlugForEvent } =
            await loadEventOrganizer('1');

        registerEventOrganizer({
            id: 4,
            organizer_id: null,
            organizer: null,
        });

        expect(organizerSlugForEvent(4)).toBe('flyingfish');
    });
});
