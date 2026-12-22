import type { ActivityLog, GuestSummary } from '@/types';
import { cacheGuest, findLocalGuestByTicket } from './database';
import { lookupOrganizerGuestByCode } from './organizerApi';
import { getActiveOrganizerRecipe } from './organizerProfiles';
import { buildLocalSlipPayload } from './slipPayload';

const activityCodes = (activity: ActivityLog): string[] =>
    [activity.card_used, activity.booking_code]
        .map((code) => code?.trim() ?? '')
        .filter((code, index, list) => code.length > 0 && list.indexOf(code) === index);

/**
 * Builds a reprint slip from the cached roster and the activity row. When
 * online and the guest is not cached yet (for example a guest checked in on
 * another device), it refreshes the guest from the organizer API first.
 * Returns null when the organizer has no slip or no guest data is available.
 */
export async function buildReprintSlipPayload(
    activity: ActivityLog,
    options: { online?: boolean } = {}
): Promise<Record<string, unknown> | null> {
    const recipe = getActiveOrganizerRecipe();
    if (!recipe.responses.print_path) return null;

    const codes = activityCodes(activity);
    if (codes.length === 0) return null;

    let guest: GuestSummary | null = null;
    for (const code of codes) {
        guest = await findLocalGuestByTicket(code);
        if (guest) break;
    }

    if (!guest && options.online) {
        for (const code of codes) {
            try {
                const matches = await lookupOrganizerGuestByCode(code);
                if (matches.length > 0) {
                    guest = matches[0];
                    await cacheGuest(guest);
                    break;
                }
            } catch (error) {
                console.warn('Reprint guest refresh failed:', error);
            }
        }
    }

    if (!guest) return null;

    const cardUsed = activity.card_used?.trim().toLowerCase() ?? '';
    const cards = [
        ...(guest.cards ?? []),
        ...(guest.active_card ? [guest.active_card] : []),
    ];
    const card =
        cards.find(
            (item) => item.token.trim().toLowerCase() === cardUsed
        ) ??
        guest.active_card ??
        null;

    return buildLocalSlipPayload({
        guest,
        card,
        pointName: activity.location_name ?? '',
    });
}
