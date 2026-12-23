import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { performGuestCheckIn } from './actions';
import { OrganizerApiError } from './organizerApi';
import { setActiveOrganizerProfileKey } from './organizerProfiles';

const dbMocks = vi.hoisted(() => ({
    cacheGuest: vi.fn(async () => undefined),
    cacheStaff: vi.fn(async () => undefined),
    getCachedContextOptions: vi.fn(async () => [] as { value: unknown; label: string }[]),
    hasLocalMealCheckIn: vi.fn(async () => false),
    queueCachedCheckIn: vi.fn(),
    queueCachedGiftCollection: vi.fn(),
    queueCachedStaffCheckIn: vi.fn(),
    recordLocalCheckIn: vi.fn(async () => undefined),
}));

vi.mock('./database', () => ({
    cacheGuest: dbMocks.cacheGuest,
    cacheStaff: dbMocks.cacheStaff,
    getCachedContextOptions: dbMocks.getCachedContextOptions,
    hasLocalMealCheckIn: dbMocks.hasLocalMealCheckIn,
    queueCachedCheckIn: dbMocks.queueCachedCheckIn,
    queueCachedGiftCollection: dbMocks.queueCachedGiftCollection,
    queueCachedStaffCheckIn: dbMocks.queueCachedStaffCheckIn,
    recordLocalCheckIn: dbMocks.recordLocalCheckIn,
}));

vi.mock('./organizerReporting', () => ({
    reportOrganizerAccreditation: vi.fn(async () => undefined),
}));

const fetchMock = vi.fn();

const jsonResponse = (body: unknown, status = 200): Response =>
    ({
        ok: status >= 200 && status < 300,
        status,
        json: async () => body,
    }) as unknown as Response;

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

const queuedGuest = {
    id: 1,
    names: 'Jane Buyer',
    category_name: '',
    category_color: '#6B7280',
    is_checked_in_today: true,
    ticket_number: 'EKO-MOB001',
    unique_code: 'EKO-MOB001',
    has_received_gift_today: false,
};

beforeEach(() => {
    dbMocks.cacheGuest.mockClear();
    dbMocks.cacheStaff.mockClear();
    dbMocks.getCachedContextOptions.mockReset();
    dbMocks.getCachedContextOptions.mockResolvedValue([
        { value: 4, label: 'Gate A' },
    ]);
    dbMocks.hasLocalMealCheckIn.mockReset();
    dbMocks.hasLocalMealCheckIn.mockResolvedValue(false);
    dbMocks.queueCachedCheckIn.mockReset();
    dbMocks.queueCachedCheckIn.mockResolvedValue(queuedGuest);
    dbMocks.queueCachedGiftCollection.mockReset();
    dbMocks.queueCachedStaffCheckIn.mockReset();
    dbMocks.recordLocalCheckIn.mockClear();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    setActiveOrganizerProfileKey('flyingfish');
});

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('Hakuna Matata guest check-in actions', () => {
    beforeEach(() => {
        setActiveOrganizerProfileKey('hakunamatata', 21);
    });

    it('sends the selected accreditation point and returns the print slip', async () => {
        fetchMock.mockResolvedValueOnce(
            jsonResponse({
                status: 200,
                message: 'Guest accredited successfully.',
                guest: hakunaGuest,
                accreditation: {
                    id: 101,
                    accreditation_point: 'Gate A',
                    accredited_at: '2026-12-15 09:30:10',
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

        const result = await performGuestCheckIn({
            guestId: 1,
            uniqueCode: 'EKO-MOB001',
            eventId: 21,
            online: true,
            context: { accreditation_point_id: 4 },
        });

        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        expect(url).toBe(
            'https://hakunamatata.wristbandsng.com/api/mobile/checkin/'
        );
        expect(init.method).toBe('POST');
        expect(JSON.parse(String(init.body))).toEqual({
            guest_id: 1,
            accreditation_point_id: 4,
        });

        expect(result.status).toBe('success');
        expect(result.message).toBe('Guest accredited successfully.');
        expect(result.guest?.is_checked_in_today).toBe(true);
        expect(result.guest?.remaining_days).toBe(3);
        expect(result.guest?.package_type).toBe('Gold');
        expect(result.print).toEqual(
            expect.objectContaining({
                guest_name: 'Jane Buyer',
                accreditation_point_name: 'Gate A',
                card_used_value: '1 of 3 days',
            })
        );
        expect(dbMocks.cacheGuest).toHaveBeenCalledTimes(1);
        expect(dbMocks.queueCachedCheckIn).not.toHaveBeenCalled();
        expect(dbMocks.recordLocalCheckIn).not.toHaveBeenCalled();
    });

    it('records the terminal stand after an online check-in', async () => {
        fetchMock.mockResolvedValueOnce(
            jsonResponse({
                status: 200,
                message: 'Guest accredited successfully.',
                guest: hakunaGuest,
                accreditation: {
                    id: 101,
                    accreditation_point: 'Lobby',
                    accredited_at: '2026-12-15 09:30:10',
                },
            })
        );

        await performGuestCheckIn({
            guestId: 1,
            uniqueCode: 'EKO-MOB001',
            eventId: 21,
            online: true,
            context: { accreditation_point_id: 4 },
            stand: 'Lobby',
        });

        expect(dbMocks.recordLocalCheckIn).toHaveBeenCalledWith({
            cardUsed: 'EKO-MOB001',
            bookingCode: 'EKO-MOB001',
            locationName: 'Lobby',
            eventId: 21,
        });
    });

    it('records the selected meal at Lobby without sending it to the API', async () => {
        fetchMock.mockResolvedValueOnce(
            jsonResponse({
                status: 200,
                message: 'Guest accredited successfully.',
                guest: hakunaGuest,
                accreditation: {
                    id: 101,
                    accreditation_point: 'Lobby',
                    accredited_at: '2026-12-15 12:30:10',
                },
            })
        );

        const result = await performGuestCheckIn({
            guestId: 1,
            uniqueCode: 'EKO-MOB001',
            eventId: 21,
            online: true,
            context: { accreditation_point_id: 4 },
            stand: 'Lobby',
            meal: 'Lunch',
        });

        expect(result.status).toBe('success');
        const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        expect(JSON.parse(String(init.body))).toEqual({
            guest_id: 1,
            accreditation_point_id: 4,
        });
        expect(dbMocks.hasLocalMealCheckIn).toHaveBeenCalledWith({
            eventId: 21,
            stand: 'Lobby',
            meal: 'Lunch',
            cardUsed: 'EKO-MOB001',
        });
        expect(dbMocks.recordLocalCheckIn).toHaveBeenCalledWith({
            cardUsed: 'EKO-MOB001',
            bookingCode: 'EKO-MOB001',
            locationName: 'Lobby',
            eventId: 21,
            meal: 'Lunch',
        });
    });

    it('blocks a same-card duplicate check-in for the same meal online', async () => {
        dbMocks.hasLocalMealCheckIn.mockResolvedValueOnce(true);

        await expect(
            performGuestCheckIn({
                guestId: 1,
                uniqueCode: 'EKO-MOB001',
                eventId: 21,
                online: true,
                context: { accreditation_point_id: 4 },
                stand: 'Lobby',
                meal: 'Lunch',
            })
        ).rejects.toMatchObject({
            status: 409,
            message: 'This guest is already checked in for Lunch at Lobby.',
        });
        expect(fetchMock).not.toHaveBeenCalled();
        expect(dbMocks.queueCachedCheckIn).not.toHaveBeenCalled();
    });

    it('ignores a meal outside the configured meal stand', async () => {
        fetchMock.mockResolvedValueOnce(
            jsonResponse({
                status: 200,
                message: 'Guest accredited successfully.',
                guest: hakunaGuest,
                accreditation: {
                    id: 101,
                    accreditation_point: 'Gate A',
                    accredited_at: '2026-12-15 12:30:10',
                },
            })
        );

        await performGuestCheckIn({
            guestId: 1,
            uniqueCode: 'EKO-MOB001',
            eventId: 21,
            online: true,
            context: { accreditation_point_id: 4 },
            stand: 'Gate A',
            meal: 'Lunch',
        });

        expect(dbMocks.hasLocalMealCheckIn).not.toHaveBeenCalled();
        expect(dbMocks.recordLocalCheckIn).toHaveBeenCalledWith({
            cardUsed: 'EKO-MOB001',
            bookingCode: 'EKO-MOB001',
            locationName: 'Gate A',
            eventId: 21,
        });
    });

    it('queues the selected meal at Lobby when offline', async () => {
        await performGuestCheckIn({
            guestId: 1,
            uniqueCode: 'EKO-MOB001',
            eventId: 21,
            online: false,
            context: { accreditation_point_id: 4 },
            stand: 'Lobby',
            meal: 'Dinner',
        });

        expect(dbMocks.queueCachedCheckIn).toHaveBeenCalledWith(
            'EKO-MOB001',
            21,
            false,
            expect.objectContaining({ stand: 'Lobby', meal: 'Dinner' })
        );
    });

    it('treats a 400 is_already_accredited (no days left) as an already result', async () => {
        fetchMock.mockResolvedValueOnce(
            jsonResponse(
                {
                    status: 400,
                    message: 'Jane Buyer has used all 3 accreditation days.',
                    is_already_accredited: true,
                    guest: {
                        ...hakunaGuest,
                        remaining_accreditation_days: 0,
                    },
                },
                400
            )
        );

        const result = await performGuestCheckIn({
            guestId: 1,
            uniqueCode: 'EKO-MOB001',
            eventId: 21,
            online: true,
            context: { accreditation_point_id: 4 },
        });

        expect(result.status).toBe('already');
        expect(result.message).toContain('used all 3 accreditation days');
        expect(result.guest?.remaining_days).toBe(0);
        expect(dbMocks.cacheGuest).toHaveBeenCalledTimes(1);
        expect(dbMocks.queueCachedCheckIn).not.toHaveBeenCalled();
    });

    it('surfaces a date-window 400 without queueing it', async () => {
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

        const error = await performGuestCheckIn({
            guestId: 1,
            uniqueCode: 'EKO-MOB001',
            eventId: 21,
            online: true,
            context: { accreditation_point_id: 4 },
        }).catch((caught: unknown) => caught);

        expect(error).toBeInstanceOf(OrganizerApiError);
        expect(error).toMatchObject({
            status: 400,
            message:
                'Accreditation cannot start before check-in date: 2026-12-15.',
        });

        expect(dbMocks.queueCachedCheckIn).not.toHaveBeenCalled();
        expect(dbMocks.cacheGuest).not.toHaveBeenCalled();
    });

    it('requires the accreditation point online and offline', async () => {
        await expect(
            performGuestCheckIn({
                guestId: 1,
                uniqueCode: 'EKO-MOB001',
                eventId: 21,
                online: true,
                context: {},
            })
        ).rejects.toMatchObject({
            status: 400,
            message: 'Select accreditation point before accrediting.',
        });
        expect(fetchMock).not.toHaveBeenCalled();

        await expect(
            performGuestCheckIn({
                guestId: 1,
                uniqueCode: 'EKO-MOB001',
                eventId: 21,
                online: false,
                context: {},
            })
        ).rejects.toMatchObject({
            status: 400,
            message: 'Select accreditation point before accrediting.',
        });
        expect(dbMocks.queueCachedCheckIn).not.toHaveBeenCalled();
    });

    it('queues the lookup field and selected context when offline', async () => {
        const result = await performGuestCheckIn({
            guestId: 1,
            uniqueCode: 'EKO-MOB001',
            eventId: 21,
            online: false,
            context: { accreditation_point_id: 4 },
        });

        expect(result.status).toBe('queued');
        expect(result.guest?.unique_code).toBe('EKO-MOB001');
        expect(dbMocks.queueCachedCheckIn).toHaveBeenCalledWith(
            'EKO-MOB001',
            21,
            false,
            {
                lookupField: 'guest_id',
                context: { accreditation_point_id: 4 },
                slipPrinted: true,
            }
        );
        expect(dbMocks.cacheGuest).not.toHaveBeenCalled();
    });

    it('queues the selected stand when offline', async () => {
        await performGuestCheckIn({
            guestId: 1,
            uniqueCode: 'EKO-MOB001',
            eventId: 21,
            online: false,
            context: { accreditation_point_id: 4 },
            stand: 'Lobby',
        });

        expect(dbMocks.queueCachedCheckIn).toHaveBeenCalledWith(
            'EKO-MOB001',
            21,
            false,
            expect.objectContaining({ stand: 'Lobby' })
        );
        expect(dbMocks.recordLocalCheckIn).not.toHaveBeenCalled();
    });

    it('queues with the context when the organizer service is unreachable', async () => {
        fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));

        const result = await performGuestCheckIn({
            guestId: 1,
            uniqueCode: 'EKO-MOB001',
            eventId: 21,
            online: true,
            context: { accreditation_point_id: 4 },
        });

        expect(result.status).toBe('queued');
        expect(result.message).toContain('unreachable');
        expect(dbMocks.queueCachedCheckIn).toHaveBeenCalledWith(
            'EKO-MOB001',
            21,
            false,
            {
                lookupField: 'guest_id',
                context: { accreditation_point_id: 4 },
                slipPrinted: true,
            }
        );
    });

    it('prints the slip for an offline family member check-in', async () => {
        const memberCard = {
            token: 'QR-MEMBER-2',
            name: 'John Member',
            used_days: 0,
            remaining_days: 3,
        };
        dbMocks.queueCachedCheckIn.mockResolvedValue({
            ...queuedGuest,
            package_type: 'Gold',
            used_days: 0,
            remaining_days: 3,
            cards: [
                { token: 'EKO-MOB001', name: 'Jane Buyer' },
                { ...memberCard, is_accredited: true },
            ],
        });

        const result = await performGuestCheckIn({
            guestId: 1,
            uniqueCode: 'QR-MEMBER-2',
            eventId: 21,
            online: false,
            context: { accreditation_point_id: 4 },
            card: memberCard,
        });

        expect(result.status).toBe('queued');
        expect(result.print).toEqual({
            guest_name: 'John Member',
            accreditation_point_name: 'Gate A',
            package_type: 'Gold',
            package_days: '3',
            family_size: '2',
            card_used_value: '1 of 3 days',
        });
    });

    it('uses guest fields for a main guest card on the offline slip', async () => {
        dbMocks.queueCachedCheckIn.mockResolvedValue({
            ...queuedGuest,
            package_type: 'Gold',
            used_days: 3,
            remaining_days: 3,
            cards: [
                {
                    token: 'EKO-MOB001',
                    name: 'Card Label',
                    used_days: 0,
                    remaining_days: 6,
                },
                { token: 'QR-MEMBER-2', name: 'John Member' },
            ],
        });

        const result = await performGuestCheckIn({
            uniqueCode: 'EKO-MOB001',
            eventId: 21,
            online: false,
            context: { accreditation_point_id: 4 },
            card: {
                token: 'EKO-MOB001',
                name: 'Card Label',
                used_days: 0,
                remaining_days: 6,
            },
        });

        expect(result.print).toEqual({
            guest_name: 'Jane Buyer',
            accreditation_point_name: 'Gate A',
            package_type: 'Gold',
            package_days: '6',
            family_size: '2',
            card_used_value: '4 of 6 days',
        });
    });

    it('does not queue a transient failure when the required context is missing', async () => {
        fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));

        await expect(
            performGuestCheckIn({
                guestId: 1,
                uniqueCode: 'EKO-MOB001',
                eventId: 21,
                online: true,
                context: {},
            })
        ).rejects.toMatchObject({
            status: 400,
            message: 'Select accreditation point before accrediting.',
        });
        expect(dbMocks.queueCachedCheckIn).not.toHaveBeenCalled();
    });
});

describe('existing Flying Fish guest check-in actions', () => {
    it('accredits online with guest_id and no print slip', async () => {
        fetchMock.mockResolvedValueOnce(
            jsonResponse({
                ok: true,
                message: 'Guest accredited.',
                guest: {
                    id: 5,
                    name: 'Ada',
                    unique_code: 'FF-5',
                    is_accredited_today: true,
                    has_received_gift_today: false,
                },
            })
        );

        const result = await performGuestCheckIn({
            guestId: 5,
            uniqueCode: 'FF-5',
            eventId: 16,
            online: true,
        });

        const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        expect(url).toBe(
            'https://flyingfishsurprisinglygoodsets.com/api/guests/accredit/'
        );
        expect(init.method).toBe('POST');
        expect(JSON.parse(String(init.body))).toEqual({ guest_id: 5 });
        expect(result.status).toBe('success');
        expect(result.print).toBeNull();
        expect(result.guest?.unique_code).toBe('FF-5');
        expect(result.guest?.is_checked_in_today).toBe(true);
        expect(dbMocks.cacheGuest).toHaveBeenCalledTimes(1);
    });

    it('turns a 409 already_accredited into an already result', async () => {
        fetchMock.mockResolvedValueOnce(
            jsonResponse(
                {
                    ok: false,
                    message: 'Guest was already accredited today.',
                    guest: {
                        id: 5,
                        name: 'Ada',
                        unique_code: 'FF-5',
                        is_accredited_today: true,
                        has_received_gift_today: false,
                    },
                },
                409
            )
        );

        const result = await performGuestCheckIn({
            guestId: 5,
            uniqueCode: 'FF-5',
            eventId: 16,
            online: true,
        });

        expect(result.status).toBe('already');
        expect(result.message).toBe('Guest was already accredited today.');
        expect(result.guest?.is_checked_in_today).toBe(true);
        expect(dbMocks.cacheGuest).toHaveBeenCalledTimes(1);
    });
});
