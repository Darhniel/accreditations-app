import { describe, expect, it } from 'vitest';
import {
    FLYINGFISH_RECIPE,
    OFADA_RECIPE,
    profileFromRecipe,
} from './bundled';
import {
    classifyAccreditationFailure,
    chooseAccreditationEndpoint,
    guestItemsFromResponse,
    lookupParamForField,
    mapGuestForRecipe,
    nextRosterPage,
    normalizeRecipeDate,
    recipeVersionLabel,
    rosterPageQuery,
} from './strategies';

describe('roster pagination', () => {
    it('builds page_number queries', () => {
        expect(rosterPageQuery(FLYINGFISH_RECIPE.roster, 2, 0, 1000)).toBe(
            '?page=2&page_size=1000'
        );
    });

    it('builds limit_offset queries', () => {
        expect(rosterPageQuery(OFADA_RECIPE.roster, 1, 400, 200)).toBe(
            '?limit=200&offset=400'
        );
    });

    it('sends no query for organizers without pagination', () => {
        expect(
            rosterPageQuery(
                { ...FLYINGFISH_RECIPE.roster, pagination: 'none' },
                1,
                0,
                1000
            )
        ).toBe('');
    });

    it('continues while a full page_number page arrives', () => {
        expect(
            nextRosterPage({
                roster: FLYINGFISH_RECIPE.roster,
                page: 1,
                offset: 0,
                pageSize: 1000,
                loaded: 1000,
                itemCount: 1000,
                total: null,
                responseLimit: undefined,
                hasMore: undefined,
            })
        ).toEqual({ page: 2, offset: 0 });
    });

    it('stops on a short page_number page', () => {
        expect(
            nextRosterPage({
                roster: FLYINGFISH_RECIPE.roster,
                page: 1,
                offset: 0,
                pageSize: 1000,
                loaded: 999,
                itemCount: 999,
                total: 999,
                responseLimit: undefined,
                hasMore: undefined,
            })
        ).toBeNull();
    });

    it('honours an explicit has_more flag', () => {
        expect(
            nextRosterPage({
                roster: FLYINGFISH_RECIPE.roster,
                page: 1,
                offset: 0,
                pageSize: 1000,
                loaded: 1000,
                itemCount: 1000,
                total: 1000,
                responseLimit: undefined,
                hasMore: false,
            })
        ).toBeNull();
    });

    it('advances the offset for limit_offset rosters and stops at total', () => {
        expect(
            nextRosterPage({
                roster: OFADA_RECIPE.roster,
                page: 1,
                offset: 0,
                pageSize: 200,
                loaded: 200,
                itemCount: 200,
                total: 400,
                responseLimit: 200,
                hasMore: undefined,
            })
        ).toEqual({ page: 2, offset: 200 });

        expect(
            nextRosterPage({
                roster: OFADA_RECIPE.roster,
                page: 2,
                offset: 200,
                pageSize: 200,
                loaded: 400,
                itemCount: 200,
                total: 400,
                responseLimit: 200,
                hasMore: undefined,
            })
        ).toBeNull();
    });

    it('stops on an empty limit_offset page', () => {
        expect(
            nextRosterPage({
                roster: OFADA_RECIPE.roster,
                page: 3,
                offset: 400,
                pageSize: 200,
                loaded: 400,
                itemCount: 0,
                total: null,
                responseLimit: 200,
                hasMore: undefined,
            })
        ).toBeNull();
    });
});

describe('lookup', () => {
    it('uses the organizer-specific parameter for a field', () => {
        expect(lookupParamForField(FLYINGFISH_RECIPE, 'unique_code')).toBe(
            'unique_code'
        );
        expect(lookupParamForField(OFADA_RECIPE, 'unique_code')).toBe(
            'unique_code'
        );
    });

    it('falls back to the generic query parameter', () => {
        expect(lookupParamForField(OFADA_RECIPE, 'guest_id')).toBe('q');
    });

    it('reads a guest list or a single guest object', () => {
        expect(
            guestItemsFromResponse(FLYINGFISH_RECIPE, { guests: [{ id: 1 }] })
        ).toHaveLength(1);
        expect(
            guestItemsFromResponse(FLYINGFISH_RECIPE, { guest: { id: 2 } })
        ).toHaveLength(1);
        expect(guestItemsFromResponse(FLYINGFISH_RECIPE, {})).toHaveLength(0);
    });
});

describe('accreditation', () => {
    it('routes code scans and manual check-ins to their endpoints', () => {
        expect(
            chooseAccreditationEndpoint(OFADA_RECIPE, 'unique_code')?.path
        ).toBe('/accreditation/scan/');
        expect(chooseAccreditationEndpoint(OFADA_RECIPE, 'guest_id')?.path).toBe(
            '/accreditation/'
        );
        expect(chooseAccreditationEndpoint(OFADA_RECIPE, 'name')?.body).toEqual({
            name: '{name}',
        });
    });

    it('treats an already-accredited 409 as an idempotent success', () => {
        expect(
            classifyAccreditationFailure(FLYINGFISH_RECIPE, 409, {
                already_accredited: true,
            })
        ).toBe('already');
    });

    it('treats an already flag as success even without the status', () => {
        expect(
            classifyAccreditationFailure(OFADA_RECIPE, 200, {
                is_already_accredited: true,
            })
        ).toBe('already');
    });

    it('treats multiple_matches as a conflict even on a 409', () => {
        expect(
            classifyAccreditationFailure(OFADA_RECIPE, 409, {
                multiple_matches: true,
            })
        ).toBe('conflict');
    });

    it('treats an unrelated failure as an error', () => {
        expect(classifyAccreditationFailure(FLYINGFISH_RECIPE, 500, {})).toBe(
            'error'
        );
    });
});

describe('mapping', () => {
    it('normalizes Ofada DD/MM/YYYY dates to ISO', () => {
        expect(normalizeRecipeDate('08/12/2026', 'dd/mm/yyyy')).toBe(
            '2026-12-08'
        );
        expect(normalizeRecipeDate('2026-12-08T10:00:00Z', 'iso')).toBe(
            '2026-12-08'
        );
        expect(normalizeRecipeDate(undefined, 'iso')).toBeNull();
        expect(normalizeRecipeDate('', 'dd/mm/yyyy')).toBeNull();
    });

    it('maps an Ofada lifetime guest onto the shared status fields', () => {
        const guest = mapGuestForRecipe(
            {
                id: 7,
                name: 'Favour Ayeni',
                unique_code: 'OFADA-AAELMD',
                is_accredited: true,
                accreditation_date: '08/12/2026',
                accreditation_time: '2:03 PM',
            },
            OFADA_RECIPE,
            '2026-12-08'
        );

        expect(guest.is_accredited_today).toBe(true);
        expect(guest.accredited_today).toEqual({
            date: '2026-12-08',
            time: '2:03 PM',
        });
        expect(guest.has_received_gift_today).toBe(false);
        expect(guest.gift_today).toBeNull();
    });

    it('derives a lifetime date and WAT time when the API omits them', () => {
        const guest = mapGuestForRecipe(
            {
                id: 8,
                name: 'Bola',
                unique_code: 'OFADA-B',
                is_accredited: true,
                accredited_at: '2026-12-07T10:30:00Z',
            },
            OFADA_RECIPE,
            '2026-12-08'
        );

        expect(guest.accredited_today).toEqual({
            date: '2026-12-07',
            time: '11:30 AM',
        });
    });

    it('leaves daily organizer guests untouched', () => {
        const raw = {
            id: 1,
            name: 'Ada',
            unique_code: 'FF-1',
            is_accredited_today: true,
            has_received_gift_today: true,
        };
        expect(mapGuestForRecipe(raw, FLYINGFISH_RECIPE, '2026-12-08')).toBe(raw);
    });

    it('derives capability flags for the UI from the recipe', () => {
        expect(profileFromRecipe(FLYINGFISH_RECIPE).supportsStaff).toBe(true);
        expect(profileFromRecipe(FLYINGFISH_RECIPE).supportsGifts).toBe(true);
        expect(profileFromRecipe(OFADA_RECIPE).supportsStaff).toBe(false);
        expect(profileFromRecipe(OFADA_RECIPE).supportsGifts).toBe(false);
        expect(profileFromRecipe(OFADA_RECIPE).accreditationScope).toBe(
            'lifetime'
        );
    });

    it('labels the recipe version recorded on queued actions', () => {
        expect(recipeVersionLabel(OFADA_RECIPE)).toBe('schema-1');
        expect(
            recipeVersionLabel({
                ...OFADA_RECIPE,
                version: '2026-12-08T00:00:00Z',
            })
        ).toBe('2026-12-08T00:00:00Z');
    });
});
