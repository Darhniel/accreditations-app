import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OrganizerApiError } from '../organizerCommon';
import { FLYINGFISH_RECIPE, HAKUNA_RECIPE, OFADA_RECIPE } from './bundled';
import {
    accreditGuestWithRecipe,
    collectGiftWithRecipe,
    fetchOrganizerActivityLog,
    fetchOrganizerRoster,
    fetchRecipeContextValues,
    searchOrganizerRoster,
    setDeviceNameProvider,
} from './engine';

const jsonResponse = (body: unknown, status = 200): Response =>
    ({
        ok: status >= 200 && status < 300,
        status,
        json: async () => body,
    }) as unknown as Response;

const fetchMock = vi.fn();

const calledUrls = (): string[] =>
    fetchMock.mock.calls.map(([input]) => String(input));

beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('roster pagination', () => {
    it('downloads every page_number page until a short page', async () => {
        fetchMock
            .mockResolvedValueOnce(
                jsonResponse({
                    guests: [
                        { id: 1, name: 'Ada', unique_code: 'FF-1' },
                        { id: 2, name: 'Bola', unique_code: 'FF-2' },
                    ],
                    total: 3,
                })
            )
            .mockResolvedValueOnce(
                jsonResponse({
                    guests: [{ id: 3, name: 'Chidi', unique_code: 'FF-3' }],
                    total: 3,
                })
            );

        const progress: number[] = [];
        const guests = await fetchOrganizerRoster(FLYINGFISH_RECIPE, {
            pageSize: 2,
            onProgress: (page) => progress.push(page.loaded),
        });

        expect(guests).toHaveLength(3);
        expect(progress).toEqual([2, 3]);
        expect(calledUrls()[0]).toMatch(/\/guests\/\?page=1&page_size=2$/);
        expect(calledUrls()[1]).toMatch(/\/guests\/\?page=2&page_size=2$/);
    });

    it('advances the offset for limit_offset rosters', async () => {
        fetchMock
            .mockResolvedValueOnce(
                jsonResponse({
                    guests: [
                        { id: 1, name: 'Ada', unique_code: 'OFADA-1' },
                        { id: 2, name: 'Bola', unique_code: 'OFADA-2' },
                    ],
                    total: 3,
                    limit: 2,
                })
            )
            .mockResolvedValueOnce(
                jsonResponse({
                    guests: [
                        { id: 3, name: 'Chidi', unique_code: 'OFADA-3' },
                    ],
                    total: 3,
                    limit: 2,
                })
            );

        const guests = await fetchOrganizerRoster(OFADA_RECIPE, { pageSize: 2 });

        expect(guests).toHaveLength(3);
        expect(calledUrls()[0]).toMatch(/\/guests\/\?limit=2&offset=0$/);
        expect(calledUrls()[1]).toMatch(/\/guests\/\?limit=2&offset=2$/);
    });
});

describe('lookup', () => {
    it('searches with the organizer parameter and maps lifetimes', async () => {
        fetchMock.mockResolvedValueOnce(
            jsonResponse({
                guest: {
                    id: 9,
                    name: 'Favour Ayeni',
                    unique_code: 'OFADA-AAELMD',
                    is_accredited: true,
                    accreditation_date: '08/12/2026',
                },
            })
        );

        const results = await searchOrganizerRoster(
            OFADA_RECIPE,
            'OFADA-AAELMD',
            'unique_code'
        );

        expect(calledUrls()[0]).toMatch(
            /\/accreditation\/search\/\?unique_code=OFADA-AAELMD$/
        );
        expect(results).toHaveLength(1);
        expect(results[0].is_checked_in_today).toBe(true);
        expect(results[0].unique_code).toBe('OFADA-AAELMD');
    });

    it('returns an empty list when the organizer has no match', async () => {
        fetchMock.mockResolvedValueOnce(
            jsonResponse({ message: 'Not found.' }, 404)
        );

        await expect(
            searchOrganizerRoster(OFADA_RECIPE, 'nobody')
        ).resolves.toEqual([]);
    });
});

describe('accreditation', () => {
    it('accredits an Ofada guest by code through the scan endpoint', async () => {
        fetchMock.mockResolvedValueOnce(
            jsonResponse({
                ok: true,
                guest: {
                    id: 9,
                    name: 'Favour Ayeni',
                    unique_code: 'OFADA-AAELMD',
                    is_accredited: true,
                    accreditation_date: '08/12/2026',
                },
            })
        );

        const result = await accreditGuestWithRecipe(
            OFADA_RECIPE,
            'OFADA-AAELMD',
            'unique_code'
        );

        const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        expect(url).toMatch(/\/accreditation\/scan\/$/);
        expect(init.method).toBe('POST');
        expect(JSON.parse(String(init.body))).toEqual({
            unique_code: 'OFADA-AAELMD',
        });
        expect(result.ok).toBe(true);
        expect(result.guest.is_checked_in_today).toBe(true);
    });

    it('sends guest_id for an Ofada manual check-in', async () => {
        fetchMock.mockResolvedValueOnce(
            jsonResponse({
                ok: true,
                guest: {
                    id: 9,
                    name: 'Favour Ayeni',
                    unique_code: 'OFADA-AAELMD',
                    is_accredited: true,
                },
            })
        );

        await accreditGuestWithRecipe(OFADA_RECIPE, 9, 'guest_id');

        const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        expect(url).toMatch(/\/accreditation\/$/);
        expect(JSON.parse(String(init.body))).toEqual({ guest_id: '9' });
    });

    it('turns a Flying Fish 409 already_accredited into an idempotent success', async () => {
        fetchMock.mockResolvedValueOnce(
            jsonResponse(
                {
                    ok: false,
                    message: 'Guest was already accredited today.',
                    guest: {
                        id: 4,
                        name: 'Ada',
                        unique_code: 'FF-4',
                        is_accredited_today: true,
                        has_received_gift_today: false,
                    },
                },
                409
            )
        );

        const result = await accreditGuestWithRecipe(FLYINGFISH_RECIPE, 'FF-4');

        expect(result.ok).toBe(false);
        expect(result.already_accredited).toBe(true);
        expect(result.status).toBe(409);
        expect(result.guest.id).toBe(4);
    });

    it('turns an Ofada 409 is_already_accredited into a lifetime success', async () => {
        fetchMock.mockResolvedValueOnce(
            jsonResponse(
                {
                    ok: false,
                    message: 'Guest is already accredited.',
                    guest: {
                        id: 9,
                        name: 'Favour Ayeni',
                        unique_code: 'OFADA-AAELMD',
                        is_accredited: true,
                        accreditation_date: '08/12/2026',
                    },
                },
                409
            )
        );

        const result = await accreditGuestWithRecipe(
            OFADA_RECIPE,
            'OFADA-AAELMD'
        );

        expect(result.already_accredited).toBe(true);
        expect(result.guest.is_checked_in_today).toBe(true);
    });

    it('treats an already code on a successful response as a no-op success', async () => {
        fetchMock.mockResolvedValueOnce(
            jsonResponse({
                message: 'Guest is already accredited.',
                is_already_accredited: true,
                guest: {
                    id: 9,
                    name: 'Favour Ayeni',
                    unique_code: 'OFADA-AAELMD',
                    is_accredited: true,
                    accreditation_date: '08/12/2026',
                },
            })
        );

        const result = await accreditGuestWithRecipe(
            OFADA_RECIPE,
            'OFADA-AAELMD'
        );

        expect(result.ok).toBe(false);
        expect(result.already_accredited).toBe(true);
        expect(result.guest.id).toBe(9);
    });

    it('keeps multiple_matches a conflict, not an already-accredited result', async () => {
        fetchMock.mockResolvedValueOnce(
            jsonResponse(
                {
                    ok: false,
                    message: 'More than one guest matches this value.',
                    multiple_matches: true,
                    guest: { id: 1, name: 'X', unique_code: 'OFADA-X' },
                },
                409
            )
        );

        await expect(
            accreditGuestWithRecipe(OFADA_RECIPE, 'X')
        ).rejects.toBeInstanceOf(OrganizerApiError);
    });

    it('keeps a 409 without a guest payload a conflict', async () => {
        fetchMock.mockResolvedValueOnce(
            jsonResponse({ ok: false, message: 'Ambiguous identifier.' }, 409)
        );

        await expect(
            accreditGuestWithRecipe(FLYINGFISH_RECIPE, 'FF-1')
        ).rejects.toMatchObject({ status: 409 });
    });

    it('refuses gift collection without the capability, without a request', async () => {
        await expect(
            collectGiftWithRecipe(OFADA_RECIPE, { unique_code: 'OFADA-X' })
        ).rejects.toMatchObject({ status: 400 });
        expect(fetchMock).not.toHaveBeenCalled();
    });
});

describe('Hakuna Matata recipe v2', () => {
    const hakunaGuest = {
        id: 1,
        booking_id: 'EKO-MOB001',
        full_name: 'Jane Buyer',
        package_type: 'Gold',
        package_days: 3,
        family_size: 1,
        booking_status: 'confirmed',
        photo_url: 'https://example.test/jane.jpg',
        used_accreditation_days: 0,
        remaining_accreditation_days: 3,
        can_be_accredited: true,
    };

    const hakunaCards = [
        {
            card_number: 1,
            member_name: 'Jane Buyer',
            member_type: 'Adult',
            qr_token: 'EKO-MOB001',
            used_accreditation_days: 0,
            remaining_accreditation_days: 3,
            can_be_accredited: true,
        },
        {
            card_number: 2,
            member_name: 'John Member',
            member_type: 'Adult',
            qr_token: 'EKO-MOB001-C2',
            used_accreditation_days: 1,
            remaining_accreditation_days: 2,
            can_be_accredited: true,
        },
    ];

    it('fetches selectable accreditation points', async () => {
        fetchMock.mockResolvedValueOnce(
            jsonResponse({
                status: 200,
                points: [
                    { id: 4, name: 'Gate A' },
                    { id: 2, name: 'Car Park B' },
                ],
            })
        );

        const points = await fetchRecipeContextValues(
            HAKUNA_RECIPE,
            'accreditation_point_id'
        );

        expect(calledUrls()[0]).toBe(
            'https://hakunamatata.wristbandsng.com/api/mobile/accreditation-points/'
        );
        expect(points).toEqual([
            { value: 4, label: 'Gate A' },
            { value: 2, label: 'Car Park B' },
        ]);
    });

    it('downloads the roster and enriches each guest with its cards', async () => {
        fetchMock
            .mockResolvedValueOnce(
                jsonResponse({
                    status: 200,
                    count: 1,
                    limit: 100,
                    offset: 0,
                    guests: [hakunaGuest],
                })
            )
            .mockResolvedValueOnce(
                jsonResponse({
                    status: 200,
                    guest: { ...hakunaGuest, cards: hakunaCards },
                })
            );

        const guests = await fetchOrganizerRoster(HAKUNA_RECIPE);

        expect(calledUrls()[0]).toBe(
            'https://hakunamatata.wristbandsng.com/api/mobile/guests/?limit=100&offset=0'
        );
        expect(calledUrls()[1]).toBe(
            'https://hakunamatata.wristbandsng.com/api/mobile/guests/EKO-MOB001/'
        );
        expect(guests).toHaveLength(1);
        expect(guests[0]).toMatchObject({
            id: 1,
            name: 'Jane Buyer',
            unique_code: 'EKO-MOB001',
            package_type: 'Gold',
            booking_status: 'confirmed',
            photo_url: 'https://example.test/jane.jpg',
            used_days: 0,
            remaining_days: 3,
            can_accredit: true,
        });
        expect(guests[0].cards).toHaveLength(2);
        expect(guests[0].cards?.[1]).toMatchObject({
            token: 'EKO-MOB001-C2',
            name: 'John Member',
            member_type: 'Adult',
            used_days: 1,
            remaining_days: 2,
            can_accredit: true,
        });
    });

    it('fails the roster download when any guest card details cannot be fetched', async () => {
        fetchMock
            .mockResolvedValueOnce(
                jsonResponse({
                    status: 200,
                    count: 1,
                    limit: 100,
                    offset: 0,
                    guests: [hakunaGuest],
                })
            )
            .mockRejectedValueOnce(new TypeError('detail request failed'));

        await expect(fetchOrganizerRoster(HAKUNA_RECIPE)).rejects.toThrow(
            'Could not reach the organizer accreditation service.'
        );
    });

    it('fails the roster download when a guest detail response omits cards', async () => {
        fetchMock
            .mockResolvedValueOnce(
                jsonResponse({
                    status: 200,
                    count: 1,
                    limit: 100,
                    offset: 0,
                    guests: [hakunaGuest],
                })
            )
            .mockResolvedValueOnce(
                jsonResponse({ status: 200, guest: hakunaGuest })
            );

        await expect(fetchOrganizerRoster(HAKUNA_RECIPE)).rejects.toThrow(
            'did not return card details for booking EKO-MOB001'
        );
    });

    it('fails the roster download when detail data omits a declared card', async () => {
        fetchMock
            .mockResolvedValueOnce(
                jsonResponse({
                    status: 200,
                    count: 1,
                    limit: 100,
                    offset: 0,
                    guests: [{ ...hakunaGuest, number_of_cards: 2 }],
                })
            )
            .mockResolvedValueOnce(
                jsonResponse({
                    status: 200,
                    guest: {
                        ...hakunaGuest,
                        number_of_cards: 2,
                        cards: [hakunaCards[0]],
                    },
                })
            );

        await expect(fetchOrganizerRoster(HAKUNA_RECIPE)).rejects.toThrow(
            'returned 1 of 2 cards for booking EKO-MOB001'
        );
    });

    it('accepts returned cards when the API reports zero cards', async () => {
        fetchMock
            .mockResolvedValueOnce(
                jsonResponse({
                    status: 200,
                    count: 1,
                    limit: 100,
                    offset: 0,
                    guests: [{ ...hakunaGuest, number_of_cards: 0 }],
                })
            )
            .mockResolvedValueOnce(
                jsonResponse({
                    status: 200,
                    guest: {
                        ...hakunaGuest,
                        number_of_cards: 0,
                        cards: hakunaCards,
                    },
                })
            );

        const guests = await fetchOrganizerRoster(HAKUNA_RECIPE);

        expect(guests[0].cards).toHaveLength(2);
    });

    it('resolves a card QR token through card lookup with the card highlighted', async () => {
        fetchMock.mockResolvedValueOnce(
            jsonResponse({
                status: 200,
                card: hakunaCards[1],
                guest: { ...hakunaGuest, cards: hakunaCards },
            })
        );

        const matches = await searchOrganizerRoster(
            HAKUNA_RECIPE,
            'EKO-MOB001-C2',
            'unique_code'
        );

        expect(calledUrls()).toEqual([
            'https://hakunamatata.wristbandsng.com/api/mobile/card/EKO-MOB001-C2/',
        ]);
        expect(matches).toHaveLength(1);
        expect(matches[0].active_card).toMatchObject({
            token: 'EKO-MOB001-C2',
            name: 'John Member',
            used_days: 1,
            remaining_days: 2,
        });
        expect(matches[0].cards).toHaveLength(2);
    });

    it('falls back to guest search when the scanned value is not a card token', async () => {
        fetchMock
            .mockResolvedValueOnce(
                jsonResponse({ status: 404, message: 'Card not found' }, 404)
            )
            .mockResolvedValueOnce(
                jsonResponse({
                    status: 200,
                    count: 1,
                    guests: [hakunaGuest],
                })
            )
            .mockResolvedValueOnce(
                jsonResponse({
                    status: 200,
                    guest: { ...hakunaGuest, cards: hakunaCards },
                })
            );

        const matches = await searchOrganizerRoster(
            HAKUNA_RECIPE,
            'EKO-MOB001',
            'unique_code'
        );

        expect(calledUrls()[1]).toBe(
            'https://hakunamatata.wristbandsng.com/api/mobile/guests/?q=EKO-MOB001'
        );
        expect(matches).toHaveLength(1);
        expect(matches[0].unique_code).toBe('EKO-MOB001');
        expect(matches[0].cards).toHaveLength(2);
    });

    it('refuses to accredit without a selected accreditation point', async () => {
        await expect(
            accreditGuestWithRecipe(HAKUNA_RECIPE, 1, 'guest_id', {})
        ).rejects.toMatchObject({ status: 400 });
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('sends the selected point and keeps raw types, mapping print and accreditation', async () => {
        fetchMock.mockResolvedValueOnce(
            jsonResponse({
                status: 200,
                message: 'Guest accredited successfully.',
                guest: { ...hakunaGuest, cards: hakunaCards },
                accreditation: {
                    id: 101,
                    accreditation_point: 'Gate A',
                    accredited_at: '2026-12-15 09:30:10',
                    card_used: 'EKO-MOB001',
                },
                print: {
                    guest_name: 'Jane Buyer',
                    accreditation_point_name: 'Gate A',
                    package_type: 'Gold',
                    package_days: '3',
                    family_size: '1',
                    card_used_value: '1 of 3 days',
                    logo_url: 'https://example.test/logo.png',
                    photo_url: 'https://example.test/jane.jpg',
                    date_time: '2026-12-15 09:30:10',
                },
            })
        );

        const result = await accreditGuestWithRecipe(
            HAKUNA_RECIPE,
            1,
            'guest_id',
            { accreditation_point_id: 4 }
        );

        const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        expect(url).toBe(
            'https://hakunamatata.wristbandsng.com/api/mobile/checkin/'
        );
        expect(JSON.parse(String(init.body))).toEqual({
            guest_id: 1,
            accreditation_point_id: 4,
        });
        expect(result.ok).toBe(true);
        expect(result.already_accredited).toBe(false);
        expect(result.guest.is_checked_in_today).toBe(true);
        expect(result.guest.accredited_today).toEqual({
            date: '2026-12-15',
            time: '09:30 AM',
        });
        expect(result.print).toMatchObject({
            guest_name: 'Jane Buyer',
            accreditation_point_name: 'Gate A',
            card_used_value: '1 of 3 days',
        });
    });

    it('sends the registered device name with a check-in', async () => {
        setDeviceNameProvider(() => 'Gate A Scanner 1');
        try {
            fetchMock.mockResolvedValueOnce(
                jsonResponse({
                    status: 200,
                    message: 'Guest accredited successfully.',
                    guest: { ...hakunaGuest, cards: hakunaCards },
                })
            );

            await accreditGuestWithRecipe(HAKUNA_RECIPE, 1, 'guest_id', {
                accreditation_point_id: 4,
            });

            const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
            expect(JSON.parse(String(init.body))).toEqual({
                guest_id: 1,
                accreditation_point_id: 4,
                device_name: 'Gate A Scanner 1',
            });
        } finally {
            setDeviceNameProvider(() => '');
        }
    });

    it('turns a 400 is_already_accredited (no days left) into an already result', async () => {
        fetchMock.mockResolvedValueOnce(
            jsonResponse(
                {
                    status: 400,
                    message: 'Jane Buyer has used all 3 accreditation days.',
                    is_already_accredited: true,
                    guest: { ...hakunaGuest, remaining_accreditation_days: 0 },
                },
                400
            )
        );

        const result = await accreditGuestWithRecipe(
            HAKUNA_RECIPE,
            1,
            'guest_id',
            { accreditation_point_id: 4 }
        );

        expect(result.ok).toBe(false);
        expect(result.already_accredited).toBe(true);
        expect(result.status).toBe(400);
        expect(result.message).toContain('used all 3 accreditation days');
        expect(result.guest.remaining_days).toBe(0);
    });

    it('surfaces a date-window 400 message as an error', async () => {
        fetchMock.mockResolvedValueOnce(
            jsonResponse(
                {
                    status: 400,
                    message:
                        'Accreditation cannot start before check-in date: 2026-12-15.',
                },
                400
            )
        );

        await expect(
            accreditGuestWithRecipe(HAKUNA_RECIPE, 1, 'guest_id', {
                accreditation_point_id: 4,
            })
        ).rejects.toMatchObject({
            status: 400,
            message:
                'Accreditation cannot start before check-in date: 2026-12-15.',
        });
    });

    it('maps the activity log feed', async () => {
        fetchMock.mockResolvedValueOnce(
            jsonResponse({
                status: 200,
                events: [
                    {
                        id: 101,
                        booking_id: 'EKO-MOB001',
                        name: 'Jane Buyer',
                        package_type: 'Gold',
                        accreditation_point: 'Gate A',
                        ok: true,
                        time: '09:30:10',
                        accredited_at: '2026-12-15T09:30:10+01:00',
                        card_used: 'EKO-MOB001-C2',
                    },
                ],
            })
        );

        const log = await fetchOrganizerActivityLog(HAKUNA_RECIPE);

        expect(calledUrls()[0]).toBe(
            'https://hakunamatata.wristbandsng.com/api/mobile/activity-log/'
        );
        expect(log).toEqual([
            {
                id: 101,
                guest_name: 'Jane Buyer',
                category_name: 'Gold',
                verified_by_name: null,
                location_name: 'Gate A',
                date: '2026-12-15',
                time: '09:30:10',
                is_accredited: true,
                booking_code: 'EKO-MOB001',
                card_used: 'EKO-MOB001-C2',
            },
        ]);
    });

    it('applies v2 token auth headers when configured', async () => {
        vi.stubEnv('AKUNA_TOKEN', 'secret-token');
        fetchMock.mockResolvedValueOnce(
            jsonResponse({ status: 200, points: [] })
        );

        await fetchRecipeContextValues(
            {
                ...HAKUNA_RECIPE,
                api: {
                    ...HAKUNA_RECIPE.api,
                    auth: { type: 'bearer', token: '{env:AKUNA_TOKEN}' },
                },
            },
            'accreditation_point_id'
        );

        const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        expect(
            (init.headers as Record<string, string>).Authorization
        ).toBe('Bearer secret-token');
        vi.unstubAllEnvs();
    });
});
