import type { GuestSummary, OrganizerPassCard } from '@/types';

function compactPrint(
    fields: Record<string, string>
): Record<string, unknown> {
    return Object.fromEntries(
        Object.entries(fields).filter(([, value]) => value.length > 0)
    );
}

/**
 * Builds the same slip fields the organizer sends in a fresh check-in `print`
 * object. Used for offline slips (printed at queue time) and for local
 * reprints from cached guest data.
 */
export function buildLocalSlipPayload({
    guest,
    card,
    pointName,
}: {
    guest: GuestSummary;
    card: OrganizerPassCard | null;
    pointName: string;
}): Record<string, unknown> {
    // The primary card belongs to the main guest, so the slip uses the guest
    // fields. A family member card uses that member's name and day counts.
    const primaryCard =
        card !== null &&
        [guest.unique_code, guest.ticket_number].some(
            (code) =>
                Boolean(code?.trim()) &&
                code?.trim().toLowerCase() === card.token.trim().toLowerCase()
        );
    const used = primaryCard
        ? guest.used_days
        : (card?.used_days ?? guest.used_days);
    const remaining = primaryCard
        ? guest.remaining_days
        : (card?.remaining_days ?? guest.remaining_days);
    const total =
        used !== undefined && remaining !== undefined ? used + remaining : null;

    return compactPrint({
        guest_name: primaryCard
            ? guest.names
            : card?.name?.trim() || guest.names,
        accreditation_point_name: pointName,
        package_type: guest.package_type ?? '',
        package_days: total !== null ? String(total) : '',
        family_size: guest.cards?.length ? String(guest.cards.length) : '',
        card_used_value:
            total !== null && used !== undefined
                ? `${used + 1} of ${total} days`
                : '',
    });
}
