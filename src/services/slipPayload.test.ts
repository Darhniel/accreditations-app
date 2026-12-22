import { describe, expect, it } from 'vitest';
import { buildLocalSlipPayload } from './slipPayload';
import { findTodayAccreditationEvent } from './guestMembers';
import type { ActivityLog, GuestSummary } from '@/types';
import { getServerDate } from './serverTime';

const guest: GuestSummary = {
    id: 1,
    names: 'Jane Buyer',
    category_name: 'Gold',
    category_color: '#000',
    is_checked_in_today: false,
    ticket_number: 'EKO-1',
    unique_code: 'EKO-1',
    package_type: 'Gold',
    used_days: 1,
    remaining_days: 4,
    cards: [
        {
            token: 'EKO-1',
            name: 'Jane Buyer',
            used_days: 1,
            remaining_days: 4,
        },
        {
            token: 'EKO-1-C2',
            name: 'Tom Buyer',
            used_days: 0,
            remaining_days: 4,
        },
    ],
};

describe('local slip payload', () => {
    it('uses guest fields for the main guest card', () => {
        const payload = buildLocalSlipPayload({
            guest,
            card: guest.cards?.[0] ?? null,
            pointName: 'Lobby',
        });
        expect(payload).toMatchObject({
            guest_name: 'Jane Buyer',
            accreditation_point_name: 'Lobby',
            package_days: '5',
            family_size: '2',
            card_used_value: '2 of 5 days',
        });
    });

    it('uses card fields for a family member and still adds the check-in day', () => {
        const payload = buildLocalSlipPayload({
            guest,
            card: guest.cards?.[1] ?? null,
            pointName: 'Lobby',
        });
        expect(payload).toMatchObject({
            guest_name: 'Tom Buyer',
            card_used_value: '1 of 4 days',
        });
    });
});

describe('findTodayAccreditationEvent', () => {
    const today = getServerDate();
    const activity: ActivityLog[] = [
        {
            id: 9,
            guest_name: 'Jane Buyer',
            category_name: 'Gold',
            verified_by_name: null,
            location_name: 'Car Park',
            date: today,
            time: '09:30 AM',
            is_accredited: true,
            booking_code: 'EKO-1',
            card_used: 'EKO-1',
        },
    ];

    it('finds the stand and time for the primary guest', () => {
        const event = findTodayAccreditationEvent(activity, guest, 'EKO-1');
        expect(event?.location_name).toBe('Car Park');
        expect(event?.time).toBe('09:30 AM');
    });

    it('does not reuse the primary event for an uncredited family member', () => {
        expect(
            findTodayAccreditationEvent(activity, guest, 'EKO-1-C2')
        ).toBeNull();
    });
});
