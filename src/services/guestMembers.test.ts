import { afterEach, describe, expect, it } from 'vitest';
import { setActiveOrganizerProfileKey } from './organizerProfiles';
import {
    isCardAccreditedToday,
    isCardUnavailable,
} from './guestMembers';
import { getServerDate } from './serverTime';
import type { OrganizerPassCard } from '@/types';

const baseCard: OrganizerPassCard = {
    token: 'https://ekochristmasportal.com/verify-card#uuid',
    name: 'Jane Buyer',
    remaining_days: 0,
    can_accredit: false,
    is_accredited: true,
    accredited_at: `${getServerDate()} 09:30:00`,
};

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
