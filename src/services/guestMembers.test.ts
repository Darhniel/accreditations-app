import { afterEach, describe, expect, it } from 'vitest';
import {
    registerOrganizerRecipe,
    setActiveOrganizerProfileKey,
} from './organizerProfiles';
import { HAKUNA_RECIPE } from './organizerRecipes';
import {
    findTodayAccreditationEventAtStand,
    findTodayAccreditationEventsElsewhere,
    guestMemberRows,
    isCardAccreditedToday,
    isCardUnavailable,
    recipeAllowsSameDayRepeats,
    recipeScopesCheckInsByStand,
} from './guestMembers';
import { getServerDate } from './serverTime';
import type {
    ActivityLog,
    GuestSummary,
    OrganizerPassCard,
} from '@/types';

const baseCard: OrganizerPassCard = {
    token: 'https://ekochristmasportal.com/verify-card#uuid',
    name: 'Jane Buyer',
    remaining_days: 0,
    can_accredit: false,
    is_accredited: true,
    accredited_at: `${getServerDate()} 09:30:00`,
};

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
            can_accredit: true,
        },
        {
            token: 'EKO-1-C2',
            name: 'Tom Buyer',
            used_days: 0,
            remaining_days: 4,
            can_accredit: true,
        },
    ],
};

const activityRow = (
    location_name: string,
    card_used: string,
    overrides: Partial<ActivityLog> = {}
): ActivityLog => ({
    id: 1,
    guest_name: 'Jane Buyer',
    category_name: 'Gold',
    verified_by_name: null,
    location_name,
    date: getServerDate(),
    time: '09:30 AM',
    is_accredited: true,
    booking_code: 'EKO-1',
    card_used,
    ...overrides,
});

afterEach(() => {
    setActiveOrganizerProfileKey('flyingfish');
});

describe('isCardUnavailable', () => {
    it('blocks a card already used today for organizers without repeat scans', () => {
        setActiveOrganizerProfileKey('flyingfish');
        expect(isCardUnavailable(baseCard)).toBe(true);
    });

    it('does not block repeated same-day scans when the recipe allows them', () => {
        setActiveOrganizerProfileKey('hakunamatata');
        expect(isCardUnavailable(baseCard)).toBe(false);
    });

    it('still blocks cards that are unavailable without a same-day accreditation', () => {
        setActiveOrganizerProfileKey('hakunamatata');
        expect(
            isCardUnavailable({
                ...baseCard,
                is_accredited: false,
                accredited_at: null,
            })
        ).toBe(true);
    });

    it('still reports that the card was accredited today for display', () => {
        expect(isCardAccreditedToday(baseCard)).toBe(true);
        expect(
            isCardAccreditedToday({
                ...baseCard,
                accredited_at: '2020-01-01 09:30:00',
            })
        ).toBe(false);
    });
});

describe('stand-scoped check-ins', () => {
    it('only enables per-stand tracking for recipes with point context or repeat scans', () => {
        setActiveOrganizerProfileKey('flyingfish');
        expect(recipeScopesCheckInsByStand()).toBe(false);
        setActiveOrganizerProfileKey('hakunamatata');
        expect(recipeScopesCheckInsByStand()).toBe(true);
    });

    it('keeps a point-based recipe stand-scoped when an older cached recipe lacks repeat_same_day', () => {
        const legacyRecipe = {
            ...HAKUNA_RECIPE,
            accreditation: { ...HAKUNA_RECIPE.accreditation },
        };
        delete legacyRecipe.accreditation.repeat_same_day;

        expect(recipeScopesCheckInsByStand(legacyRecipe)).toBe(true);
        expect(recipeAllowsSameDayRepeats(legacyRecipe)).toBe(true);

        registerOrganizerRecipe(legacyRecipe);
        try {
            setActiveOrganizerProfileKey('hakunamatata');
            expect(isCardUnavailable(baseCard)).toBe(false);
        } finally {
            registerOrganizerRecipe(HAKUNA_RECIPE);
            setActiveOrganizerProfileKey('flyingfish');
        }
    });

    it('matches a check-in at the current stand and reports other stands', () => {
        const activity = [
            activityRow('Lobby', 'EKO-1'),
            activityRow('Car Park', 'EKO-1-C2', {
                id: 2,
                time: '10:15 AM',
            }),
        ];

        expect(
            findTodayAccreditationEventAtStand(
                activity,
                guest,
                'EKO-1',
                '  lobby '
            )?.location_name
        ).toBe('Lobby');
        expect(
            findTodayAccreditationEventAtStand(
                activity,
                guest,
                'EKO-1',
                'Hakuna Matata'
            )
        ).toBeNull();

        expect(
            findTodayAccreditationEventsElsewhere(
                activity,
                guest,
                'EKO-1',
                'Hakuna Matata'
            ).map((event) => event.location_name)
        ).toEqual(['Lobby']);
        expect(
            findTodayAccreditationEventsElsewhere(
                activity,
                guest,
                'EKO-1',
                'Lobby'
            )
        ).toEqual([]);
    });

    it('keeps family member cards independent at each stand', () => {
        const activity = [activityRow('Lobby', 'EKO-1')];

        expect(
            findTodayAccreditationEventAtStand(
                activity,
                guest,
                'EKO-1',
                'Lobby'
            )
        ).not.toBeNull();
        expect(
            findTodayAccreditationEventAtStand(
                activity,
                guest,
                'EKO-1-C2',
                'Lobby'
            )
        ).toBeNull();
    });

    it('marks search rows checked in only at the current stand', () => {
        const activity = [activityRow('Lobby', 'EKO-1')];

        const atCarPark = guestMemberRows([guest], '', {
            standScoped: true,
            stand: 'Car Park',
            activity,
        });
        expect(atCarPark.every((row) => !row.checkedIn)).toBe(true);

        const atLobby = guestMemberRows([guest], '', {
            standScoped: true,
            stand: 'Lobby',
            activity,
        });
        expect(
            atLobby.find((row) => row.key === 'guest:1')?.checkedIn
        ).toBe(true);
        expect(
            atLobby.find((row) => row.key === '1:EKO-1-C2')?.checkedIn
        ).toBe(false);
    });

    it('keeps the legacy global roster state when the recipe is not stand-scoped', () => {
        const rows = guestMemberRows([guest], '', {
            standScoped: false,
            stand: 'Lobby',
            activity: [activityRow('Lobby', 'EKO-1')],
        });
        expect(rows.find((row) => row.key === 'guest:1')?.checkedIn).toBe(
            false
        );
    });
});
