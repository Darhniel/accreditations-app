import type { GuestSummary, OrganizerPassCard, StaffSummary } from '@/types';
import {
    accreditOrganizerGuest,
    accreditOrganizerStaff,
    collectOrganizerGift,
    getOrganizerGiftStatus,
    isTransientOrganizerError,
    OrganizerApiError,
} from './organizerApi';
import {
    cacheGuest,
    cacheStaff,
    getCachedContextOptions,
    queueCachedCheckIn,
    queueCachedGiftCollection,
    queueCachedStaffCheckIn,
} from './database';
import { getActiveOrganizerRecipe } from './organizerProfiles';
import { missingRequiredContext } from './organizerRecipes';

export type ActionOutcomeStatus = 'success' | 'already' | 'queued';

export interface ActionResult {
    status: ActionOutcomeStatus;
    message: string;
    guest?: GuestSummary;
    staff?: StaffSummary;
    /** Organizer print payload (for example the Hakuna check-in slip). */
    print?: Record<string, unknown> | null;
}

interface GuestActionInput {
    guestId?: number;
    uniqueCode: string;
    eventId: number;
    online: boolean;
    /** Selected organizer context, for example `accreditation_point_id`. */
    context?: Record<string, unknown>;
    /** Family member / pass card selected for this accreditation. */
    card?: OrganizerPassCard | null;
}

const assertRequiredContext = (context: Record<string, unknown>): void => {
    const missing = missingRequiredContext(getActiveOrganizerRecipe(), context);
    if (missing.length === 0) return;
    throw new OrganizerApiError(
        `Select ${missing
            .map((option) => option.label.toLowerCase())
            .join(', ')} before accrediting.`,
        400,
        null
    );
};

const compactPrint = (
    fields: Record<string, string>
): Record<string, unknown> =>
    Object.fromEntries(
        Object.entries(fields).filter(([, value]) => value.length > 0)
    );

/**
 * Builds the slip payload for a check-in that is queued offline. The organizer
 * sends this payload only in its online check-in response, so the app builds
 * the same fields from the cached guest and the selected family member card.
 * Returns null for organizers without a print payload.
 */
const buildQueuedPrintPayload = async (
    guest: GuestSummary,
    card: OrganizerPassCard | null,
    context: Record<string, unknown>
): Promise<Record<string, unknown> | null> => {
    const recipe = getActiveOrganizerRecipe();
    if (!recipe.responses.print_path) return null;

    const contextKey = Object.keys(context).find(
        (key) => context[key] !== undefined
    );
    let pointName = '';
    if (contextKey) {
        try {
            const options = await getCachedContextOptions(contextKey);
            pointName =
                options.find(
                    (option) =>
                        String(option.value) === String(context[contextKey])
                )?.label ?? '';
        } catch {
            pointName = '';
        }
    }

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
};

export async function performGuestCheckIn(
    input: GuestActionInput
): Promise<ActionResult> {
    const context = input.context ?? {};
    const cardToken = input.card?.token?.trim() || null;
    const lookupField: 'unique_code' | 'guest_id' =
        cardToken || !input.guestId ? 'unique_code' : 'guest_id';
    const identifier = cardToken ?? input.uniqueCode;
    const slipPrinted = Boolean(getActiveOrganizerRecipe().responses.print_path);
    const queueOptions = {
        lookupField,
        context,
        slipPrinted,
        ...(cardToken ? { cardToken } : {}),
    };

    const queueCheckIn = async (message: string): Promise<ActionResult> => {
        assertRequiredContext(context);
        const guest = await queueCachedCheckIn(
            identifier,
            input.eventId,
            false,
            queueOptions
        );
        return {
            status: 'queued',
            message,
            guest,
            print: await buildQueuedPrintPayload(
                guest,
                input.card ?? null,
                context
            ),
        };
    };

    if (!input.online) {
        return queueCheckIn(
            'Check-in queued. The slip prints now and the check-in will be sent to the organizer service when the connection returns.'
        );
    }

    try {
        const data = await accreditOrganizerGuest(
            lookupField === 'guest_id'
                ? (input.guestId ?? identifier)
                : identifier,
            lookupField,
            context,
            input.card ?? null
        );
        await cacheGuest(data.rawGuest);
        return {
            status: data.already_accredited ? 'already' : 'success',
            message: data.message,
            guest: data.guest,
            print: data.print ?? null,
        };
    } catch (error) {
        if (isTransientOrganizerError(error)) {
            return queueCheckIn(
                'The organizer service is unreachable. The slip prints now and the check-in will sync automatically.'
            );
        }
        throw error;
    }
}

export async function performGiftCollection(
    input: GuestActionInput
): Promise<ActionResult> {
    if (!input.online) {
        const guest = await queueCachedGiftCollection(
            input.uniqueCode,
            input.eventId,
            false
        );
        return {
            status: 'queued',
            message:
                'Gift collection queued. It will be sent to the organizer service when the connection returns.',
            guest,
        };
    }

    try {
        const data = await collectOrganizerGift({
            unique_code: input.uniqueCode,
            guest_id: input.guestId,
        });
        await cacheGuest(data.rawGuest);
        return {
            status: data.already_collected ? 'already' : 'success',
            message: data.message,
            guest: data.guest,
        };
    } catch (error) {
        if (isTransientOrganizerError(error)) {
            const guest = await queueCachedGiftCollection(
                input.uniqueCode,
                input.eventId,
                false
            );
            return {
                status: 'queued',
                message:
                    'The organizer service is unreachable. Gift collection queued and will sync automatically.',
                guest,
            };
        }
        throw error;
    }
}

export async function performStaffCheckIn(input: {
    uniqueCode: string;
    eventId: number;
    online: boolean;
    name?: string;
}): Promise<ActionResult> {
    if (!input.online) {
        const staff = await queueCachedStaffCheckIn(
            input.uniqueCode,
            input.eventId,
            input.name
        );
        return {
            status: 'queued',
            message:
                'Staff check-in queued. It will be sent to the organizer service when the connection returns.',
            staff,
        };
    }

    try {
        const data = await accreditOrganizerStaff(
            input.uniqueCode,
            input.name
        );
        await cacheStaff(data.rawStaff);
        return {
            status: data.already_accredited ? 'already' : 'success',
            message: data.message,
            staff: data.staff,
        };
    } catch (error) {
        if (isTransientOrganizerError(error)) {
            const staff = await queueCachedStaffCheckIn(
                input.uniqueCode,
                input.eventId,
                input.name
            );
            return {
                status: 'queued',
                message:
                    'The organizer service is unreachable. Staff check-in queued and will sync automatically.',
                staff,
            };
        }
        throw error;
    }
}

/** Confirms the latest gift/accreditation state from `/api/gifts/status/`. */
export async function refreshGuestStatus(
    uniqueCode: string
): Promise<GuestSummary | null> {
    const guest = await getOrganizerGiftStatus(uniqueCode, 'unique_code');
    if (guest) {
        await cacheGuest(guest);
    }
    return guest;
}
