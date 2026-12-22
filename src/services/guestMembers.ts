import type { ActivityLog, GuestSummary, OrganizerPassCard } from '@/types';
import { getActiveOrganizerRecipe } from './organizerProfiles';
import { getServerDate, isServerToday } from './serverTime';

export interface GuestMemberRow {
    key: string;
    guest: GuestSummary;
    card: OrganizerPassCard | null;
    /** Value passed to verification; a card row carries the card token. */
    code: string;
    title: string;
    subtitle: string;
    checkedIn: boolean;
}

const cardKey = (card: OrganizerPassCard) => card.token.trim().toLowerCase();

/** True when the card's record says it was already used today. */
export function isCardAccreditedToday(card: OrganizerPassCard): boolean {
    return (
        card.is_accredited === true &&
        (!card.accredited_at ||
            isServerToday(card.accredited_at.slice(0, 10)))
    );
}

function recipeAllowsRepeatSameDay(): boolean {
    try {
        return (
            getActiveOrganizerRecipe().accreditation.repeat_same_day === true
        );
    } catch {
        return false;
    }
}

export function isCardUnavailable(card: OrganizerPassCard): boolean {
    const accreditedToday = isCardAccreditedToday(card);
    // Some organizers (for example Hakuna Matata) allow repeated scans on the
    // same Africa/Lagos date even after the day's allowance is used up. Only
    // the server can tell whether a repeat is valid, so do not block locally.
    if (
        recipeAllowsRepeatSameDay() &&
        accreditedToday
    ) {
        return false;
    }
    return (
        accreditedToday ||
        card.can_accredit === false ||
        card.remaining_days === 0
    );
}

const clearTodayCard = (card: OrganizerPassCard): OrganizerPassCard =>
    card.is_accredited || card.accredited_at
        ? { ...card, is_accredited: false, accredited_at: null }
        : card;

/**
 * Applies today's real check-ins from the organizer activity log.
 * Each event marks only the card it names, so family cards stay independent.
 */
export function applyTodayCheckIns(
    guest: GuestSummary,
    activity: ActivityLog[]
): GuestSummary {
    const today = getServerDate();
    const bookingCode = (
        guest.unique_code ||
        guest.ticket_number ||
        ''
    )
        .trim()
        .toLowerCase();
    const cards = guest.cards ?? [];
    const events = activity.filter((event) => {
        if (!event.is_accredited || event.date !== today || !event.card_used) {
            return false;
        }
        const cardUsed = event.card_used.trim().toLowerCase();
        const eventBooking = (event.booking_code ?? '')
            .trim()
            .toLowerCase();
        return (
            eventBooking === bookingCode ||
            cardUsed === bookingCode ||
            cards.some((card) => cardKey(card) === cardUsed)
        );
    });

    if (events.length === 0) {
        return {
            ...guest,
            ...(guest.cards
                ? { cards: cards.map(clearTodayCard) }
                : {}),
            active_card: guest.active_card
                ? clearTodayCard(guest.active_card)
                : (guest.active_card ?? null),
            is_checked_in_today: false,
            accredited_today: null,
        };
    }

    const primaryCard = cards[0];
    const eventForCard = (card: OrganizerPassCard): ActivityLog | undefined =>
        events.find((event) => {
            const cardUsed = (event.card_used ?? '')
                .trim()
                .toLowerCase();
            if (cardUsed === cardKey(card)) return true;
            return (
                cardUsed === bookingCode &&
                primaryCard?.token === card.token
            );
        });
    const markCard = (card: OrganizerPassCard): OrganizerPassCard => {
        const event = eventForCard(card);
        return event
            ? {
                  ...card,
                  is_accredited: true,
                  accredited_at: `${event.date} ${event.time}`.trim(),
              }
            : clearTodayCard(card);
    };
    const latest = events[0];
    return {
        ...guest,
        ...(guest.cards ? { cards: cards.map(markCard) } : {}),
        active_card: guest.active_card
            ? markCard(guest.active_card)
            : (guest.active_card ?? null),
        is_checked_in_today: true,
        accredited_today: {
            date: latest.date,
            time: latest.time,
        },
    };
}

/**
 * Finds today's activity-log row for the scanned guest card. Used to show the
 * stand and time when a guest was already accredited at another stand.
 */
export function findTodayAccreditationEvent(
    activity: ActivityLog[],
    guest: GuestSummary,
    cardToken: string | null | undefined
): ActivityLog | null {
    const today = getServerDate();
    const bookingCode = (
        guest.unique_code ||
        guest.ticket_number ||
        ''
    )
        .trim()
        .toLowerCase();
    const cards = guest.cards ?? [];
    const token = (cardToken || defaultGuestCardToken(guest) || bookingCode)
        .trim()
        .toLowerCase();
    const primaryToken = (cards[0]?.token ?? bookingCode).trim().toLowerCase();
    const isPrimary =
        Boolean(token) &&
        (token === primaryToken || token === bookingCode);

    const events = activity.filter(
        (event) => event.is_accredited && event.date === today
    );
    return (
        events.find((event) => {
            const cardUsed = (event.card_used ?? '').trim().toLowerCase();
            const eventBooking = (event.booking_code ?? '')
                .trim()
                .toLowerCase();
            if (token && cardUsed === token) return true;
            if (!isPrimary) return false;
            if (!cardUsed && eventBooking && eventBooking === bookingCode) {
                return true;
            }
            return cardUsed === bookingCode;
        }) ?? null
    );
}

export function defaultGuestCardToken(guest: GuestSummary): string | null {
    if (guest.active_card?.token) return guest.active_card.token;
    const cards = guest.cards ?? [];
    if (cards.length === 0) return null;
    const code = (guest.unique_code || guest.ticket_number || '').toLowerCase();
    return (
        cards.find((card) => card.token.toLowerCase() === code)?.token ??
        cards[0].token
    );
}

/**
 * Picks the card that matches a search query or scanned code. Falls back to
 * the default card when the query points at the main guest.
 */
export function guestCardTokenForQuery(
    guest: GuestSummary,
    query: string
): string | null {
    const needle = query.trim().toLowerCase();
    const cards = guest.cards ?? [];
    if (!needle || cards.length === 0) return defaultGuestCardToken(guest);

    const tokenMatch = cards.find(
        (card) => card.token.trim().toLowerCase() === needle
    );
    if (tokenMatch) return tokenMatch.token;

    const guestValues = [
        guest.names,
        guest.adult_names,
        guest.email,
        guest.phone,
        guest.unique_code,
        guest.ticket_number,
    ];
    if (
        guestValues.some((value) =>
            (value ?? '').toLowerCase().includes(needle)
        )
    ) {
        return defaultGuestCardToken(guest);
    }

    const matches = cards.filter(
        (card) =>
            (card.name ?? '').toLowerCase().includes(needle) ||
            card.token.toLowerCase().includes(needle) ||
            (card.member_type ?? '').toLowerCase().includes(needle)
    );
    return matches.length === 1
        ? matches[0].token
        : defaultGuestCardToken(guest);
}

export function resolveGuestCard(
    guest: GuestSummary,
    selectedToken: string | null
): OrganizerPassCard | null {
    const cards = guest.cards ?? [];
    if (cards.length === 0) return null;
    return (
        cards.find((card) => card.token === selectedToken) ??
        cards.find((card) => card.token === defaultGuestCardToken(guest)) ??
        cards[0]
    );
}

export function markGuestCardAccredited(
    guest: GuestSummary,
    token: string,
    date: string = getServerDate()
): GuestSummary {
    const marked = { is_accredited: true, accredited_at: date };
    const cards = guest.cards?.map((card) =>
        card.token === token ? { ...card, ...marked } : card
    );
    const activeCard =
        guest.active_card && guest.active_card.token === token
            ? { ...guest.active_card, ...marked }
            : guest.active_card;
    return {
        ...guest,
        ...(cards ? { cards } : {}),
        ...(activeCard ? { active_card: activeCard } : {}),
    };
}

/**
 * Turns roster guests into individual search rows. A booking guest is one row
 * and each family member card that matches the query is its own row, so a
 * family member can be found and accredited separately. Organizers without
 * cards get only the booking row.
 */
export function guestMemberRows(
    guests: GuestSummary[],
    query: string
): GuestMemberRow[] {
    const needle = query.trim().toLowerCase();
    const rows: GuestMemberRow[] = [];
    const seenCards = new Set<string>();

    for (const guest of guests) {
        const primaryCode = guest.unique_code || guest.ticket_number;
        const primaryKey = primaryCode.trim().toLowerCase();

        for (const card of guest.cards ?? []) {
            const tokenKey = cardKey(card);
            if (!tokenKey || tokenKey === primaryKey || seenCards.has(tokenKey)) {
                continue;
            }
            const matches =
                !needle ||
                (card.name ?? '').toLowerCase().includes(needle) ||
                tokenKey.includes(needle) ||
                (card.member_type ?? '').toLowerCase().includes(needle);
            if (!matches) continue;
            seenCards.add(tokenKey);
            rows.push({
                key: `${guest.id}:${card.token}`,
                guest,
                card,
                code: card.token,
                title: card.name || guest.names,
                subtitle: [
                    card.member_type,
                    guest.names,
                    guest.package_type,
                ]
                    .filter(Boolean)
                    .join(' · '),
                checkedIn: isCardUnavailable(card),
            });
        }

        const primaryMatches =
            !needle ||
            guest.names.toLowerCase().includes(needle) ||
            (guest.adult_names ?? '').toLowerCase().includes(needle) ||
            primaryKey.includes(needle) ||
            (guest.email ?? '').toLowerCase().includes(needle) ||
            (guest.phone ?? '').toLowerCase().includes(needle);
        if (!primaryMatches) continue;

        const guestCards = guest.cards ?? [];
        const primaryCard =
            guestCards.find((card) => cardKey(card) === primaryKey) ??
            guestCards[0];
        rows.push({
            key: `guest:${guest.id}`,
            guest,
            card: null,
            code: primaryCode,
            title: guest.names || guest.adult_names || primaryCode,
            subtitle:
                [guest.package_type, guest.email, guest.phone]
                    .filter(Boolean)
                    .join(' · ') || guest.ticket_number,
            checkedIn: primaryCard
                ? isCardUnavailable(primaryCard)
                : guest.is_checked_in_today,
        });
    }

    return rows;
}
