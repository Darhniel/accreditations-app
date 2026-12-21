import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setActiveOrganizerProfileKey } from './organizerProfiles';
import {
    subscribeToSync,
    syncPendingActions,
    type SyncEvent,
} from './sync';

const dbMocks = vi.hoisted(() => ({
    getPendingActions: vi.fn(),
    markActionSynced: vi.fn(async () => undefined),
    markActionConflict: vi.fn(async () => undefined),
    markActionRetry: vi.fn(async () => undefined),
    cacheGuest: vi.fn(async () => undefined),
    cacheStaff: vi.fn(async () => undefined),
    getPendingCount: vi.fn(async () => 0),
    getConflictCount: vi.fn(async () => 0),
    findLocalGuestByTicket: vi.fn(async (): Promise<object | null> => null),
    reportOrganizerAccreditation: vi.fn(async () => undefined),
}));

vi.mock('./database', () => ({
    getPendingActions: dbMocks.getPendingActions,
    markActionSynced: dbMocks.markActionSynced,
    markActionConflict: dbMocks.markActionConflict,
    markActionRetry: dbMocks.markActionRetry,
    cacheGuest: dbMocks.cacheGuest,
    cacheStaff: dbMocks.cacheStaff,
    getPendingCount: dbMocks.getPendingCount,
    getConflictCount: dbMocks.getConflictCount,
    findLocalGuestByTicket: dbMocks.findLocalGuestByTicket,
}));

vi.mock('./organizerReporting', () => ({
    reportOrganizerAccreditation: dbMocks.reportOrganizerAccreditation,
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

const basePendingAction = {
    id: 11,
    action_type: 'guest_checkin',
    identifier: 'EKO-MOB001',
    guest_id: 1,
    staff_id: null,
    event_id: 21,
    location_id: null,
    user_id: 7,
    staff_name: null,
    timestamp: 1,
    client_uuid: 'uuid-1',
    sync_status: 'pending',
    attempts: 0,
    last_attempt_at: null,
    server_message: null,
    organizer_id: 'hakunamatata',
    recipe_version: 'schema-2',
    lookup_field: 'guest_id',
    context_json: '{"accreditation_point_id":4}',
    slip_printed: 1,
};

let events: SyncEvent[] = [];
let unsubscribe: (() => void) | null = null;

const findSuccess = () =>
    events.find(
        (event): event is Extract<SyncEvent, { type: 'sync_success' }> =>
            event.type === 'sync_success'
    );

beforeEach(() => {
    dbMocks.getPendingActions.mockReset();
    dbMocks.getPendingActions.mockResolvedValue([basePendingAction]);
    dbMocks.markActionSynced.mockClear();
    dbMocks.markActionConflict.mockClear();
    dbMocks.markActionRetry.mockClear();
    dbMocks.cacheGuest.mockClear();
    dbMocks.cacheStaff.mockClear();
    dbMocks.getPendingCount.mockClear();
    dbMocks.getPendingCount.mockResolvedValue(0);
    dbMocks.getConflictCount.mockClear();
    dbMocks.getConflictCount.mockResolvedValue(0);
    dbMocks.findLocalGuestByTicket.mockReset();
    dbMocks.findLocalGuestByTicket.mockResolvedValue(null);
    dbMocks.reportOrganizerAccreditation.mockClear();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    setActiveOrganizerProfileKey('flyingfish');
    events = [];
    unsubscribe = subscribeToSync((event) => events.push(event));
});

afterEach(() => {
    unsubscribe?.();
    unsubscribe = null;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('syncPendingActions context replay', () => {
    // queueCachedCheckIn keeps the guest id, but a family member check-in
    // stores the card token as identifier with lookup_field unique_code.
    const familyMemberAction = {
        ...basePendingAction,
        id: 13,
        identifier: 'QR-MEMBER-2',
        lookup_field: 'unique_code',
    };

    it('replays a queued guest_id check-in with its stored context', async () => {
        setActiveOrganizerProfileKey('hakunamatata', 21);
        fetchMock.mockResolvedValueOnce(
            jsonResponse({
                status: 200,
                message: 'Guest accredited successfully.',
                guest: hakunaGuest,
                accreditation: {
                    accredited_at: '2026-12-15 09:30:10',
                    accreditation_point: 'Gate A',
                },
                print: {
                    guest_name: 'Jane Buyer',
                    accreditation_point_name: 'Gate A',
                },
            })
        );

        await syncPendingActions();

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
        expect(dbMocks.markActionSynced).toHaveBeenCalledWith(11);
        expect(dbMocks.markActionConflict).not.toHaveBeenCalled();
        expect(dbMocks.cacheGuest).toHaveBeenCalledTimes(1);

        const success = findSuccess();
        expect(success).toMatchObject({
            identifier: 'EKO-MOB001',
            actionType: 'guest_checkin',
            already: false,
            message: 'Guest accredited successfully.',
        });
        expect(success?.guest?.remaining_days).toBe(3);
        // The slip printed when the check-in was queued; replay must not print again.
        expect(success?.print).toBeNull();
        expect(events).toContainEqual({
            type: 'sync_complete',
            remaining: 0,
        });
    });

    it('prints the slip on replay for a check-in queued before offline printing', async () => {
        setActiveOrganizerProfileKey('hakunamatata', 21);
        dbMocks.getPendingActions.mockResolvedValue([
            { ...basePendingAction, slip_printed: 0 },
        ]);
        fetchMock.mockResolvedValueOnce(
            jsonResponse({
                status: 200,
                message: 'Guest accredited successfully.',
                guest: hakunaGuest,
                print: {
                    guest_name: 'Jane Buyer',
                    accreditation_point_name: 'Gate A',
                },
            })
        );

        await syncPendingActions();

        expect(findSuccess()?.print).toEqual({
            guest_name: 'Jane Buyer',
            accreditation_point_name: 'Gate A',
        });
    });

    it('replays a queued family member check-in with the card token, context, and card report', async () => {
        setActiveOrganizerProfileKey('hakunamatata', 21);
        dbMocks.getPendingActions.mockResolvedValue([familyMemberAction]);
        dbMocks.findLocalGuestByTicket.mockResolvedValue({
            active_card: { token: 'QR-MEMBER-2', name: 'John Member' },
        });
        fetchMock.mockResolvedValueOnce(
            jsonResponse({
                status: 200,
                message: 'Guest accredited successfully.',
                guest: hakunaGuest,
            })
        );

        await syncPendingActions();

        const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        expect(url).toBe(
            'https://hakunamatata.wristbandsng.com/api/mobile/checkin/'
        );
        expect(JSON.parse(String(init.body))).toEqual({
            unique_code: 'QR-MEMBER-2',
            accreditation_point_id: 4,
        });
        expect(dbMocks.markActionSynced).toHaveBeenCalledWith(13);
        expect(findSuccess()?.identifier).toBe('QR-MEMBER-2');
        expect(dbMocks.reportOrganizerAccreditation).toHaveBeenCalledWith(
            expect.objectContaining({
                guestId: 'QR-MEMBER-2',
                guestName: 'John Member',
                code: 'QR-MEMBER-2',
            })
        );
    });

    it('reports the card token when the cached card lookup fails', async () => {
        setActiveOrganizerProfileKey('hakunamatata', 21);
        dbMocks.getPendingActions.mockResolvedValue([familyMemberAction]);
        dbMocks.findLocalGuestByTicket.mockRejectedValue(
            new Error('cache failed')
        );
        fetchMock.mockResolvedValueOnce(
            jsonResponse({
                status: 200,
                message: 'Guest accredited successfully.',
                guest: hakunaGuest,
            })
        );

        await syncPendingActions();

        expect(dbMocks.markActionSynced).toHaveBeenCalledWith(13);
        expect(dbMocks.reportOrganizerAccreditation).toHaveBeenCalledWith(
            expect.objectContaining({
                guestId: 'QR-MEMBER-2',
                code: 'QR-MEMBER-2',
            })
        );
    });

    it('treats a Hakuna 400 is_already_accredited replay as an idempotent success', async () => {
        setActiveOrganizerProfileKey('hakunamatata', 21);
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

        await syncPendingActions();

        expect(dbMocks.markActionSynced).toHaveBeenCalledWith(11);
        expect(dbMocks.markActionConflict).not.toHaveBeenCalled();
        expect(dbMocks.cacheGuest).toHaveBeenCalledTimes(1);

        const success = findSuccess();
        expect(success).toMatchObject({
            identifier: 'EKO-MOB001',
            already: true,
            message: 'Jane Buyer has used all 3 accreditation days.',
        });
        expect(success?.guest?.remaining_days).toBe(0);
        expect(
            events.some((event) => event.type === 'sync_conflict')
        ).toBe(false);
    });

    it('marks a Hakuna date-window 400 as a non-retryable conflict with the server message', async () => {
        setActiveOrganizerProfileKey('hakunamatata', 21);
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

        await syncPendingActions();

        expect(dbMocks.markActionConflict).toHaveBeenCalledWith(
            11,
            'Accreditation cannot start before check-in date: 2026-12-15.'
        );
        expect(dbMocks.markActionSynced).not.toHaveBeenCalled();
        expect(dbMocks.markActionRetry).not.toHaveBeenCalled();
        expect(dbMocks.cacheGuest).not.toHaveBeenCalled();
        expect(findSuccess()).toBeUndefined();
        expect(events).toContainEqual({
            type: 'sync_conflict',
            identifier: 'EKO-MOB001',
            actionType: 'guest_checkin',
            message:
                'Accreditation cannot start before check-in date: 2026-12-15.',
        });
    });

    it('falls back to unique_code when legacy queued rows have no lookup_field or context_json', async () => {
        setActiveOrganizerProfileKey('flyingfish', 16);
        dbMocks.getPendingActions.mockResolvedValue([
            {
                ...basePendingAction,
                id: 12,
                identifier: 'FF-9',
                guest_id: 9,
                event_id: 16,
                organizer_id: 'flyingfish',
                recipe_version: 'schema-1',
                lookup_field: null,
                context_json: null,
            },
        ]);
        fetchMock.mockResolvedValueOnce(
            jsonResponse({
                ok: true,
                message: 'Guest accredited.',
                guest: {
                    id: 9,
                    name: 'Ada',
                    unique_code: 'FF-9',
                    is_accredited_today: true,
                    has_received_gift_today: false,
                },
            })
        );

        await syncPendingActions();

        const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        expect(url).toBe(
            'https://flyingfishsurprisinglygoodsets.com/api/guests/accredit/'
        );
        expect(JSON.parse(String(init.body))).toEqual({
            unique_code: 'FF-9',
        });
        expect(dbMocks.markActionSynced).toHaveBeenCalledWith(12);
        expect(findSuccess()).toMatchObject({
            identifier: 'FF-9',
            already: false,
        });
    });

    it('refuses to replay a queued action for another organizer', async () => {
        setActiveOrganizerProfileKey('hakunamatata', 21);
        dbMocks.getPendingActions.mockResolvedValue([
            {
                ...basePendingAction,
                organizer_id: 'flyingfish',
            },
        ]);

        await syncPendingActions();

        expect(fetchMock).not.toHaveBeenCalled();
        expect(dbMocks.markActionConflict).toHaveBeenCalledWith(
            11,
            'Queued for organizer flyingfish, but hakunamatata is active. The action was not sent.'
        );
        expect(dbMocks.markActionSynced).not.toHaveBeenCalled();
        expect(events).toContainEqual({
            type: 'sync_conflict',
            identifier: 'EKO-MOB001',
            actionType: 'guest_checkin',
            message:
                'Queued for organizer flyingfish, but hakunamatata is active. The action was not sent.',
        });
    });
});
