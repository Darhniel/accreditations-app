import type {
    GuestSummary,
    MealName,
    OrganizerPassCard,
    StaffSummary,
} from '@/types';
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
    hasLocalMealCheckIn,
    queueCachedCheckIn,
    queueCachedGiftCollection,
    queueCachedStaffCheckIn,
    recordLocalCheckIn,
} from './database';
import { getActiveOrganizerRecipe } from './organizerProfiles';
import { missingRequiredContext } from './organizerRecipes';
import { recipeScopesCheckInsByStand } from './guestMembers';
import { isMealName, isMealTrackingStand } from './meals';
import { buildLocalSlipPayload } from './slipPayload';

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
    /** Terminal stand (accreditation point label) issuing this check-in. */
    stand?: string | null;
    /** Meal selected at a configured meal-service stand. */
    meal?: MealName | null;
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

    return buildLocalSlipPayload({ guest, card, pointName });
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
    const standLabel = input.stand?.trim() || null;
    const standScoped =
        Boolean(standLabel) && recipeScopesCheckInsByStand();
    const meal =
        input.meal &&
        isMealName(input.meal) &&
        standLabel &&
        isMealTrackingStand(standLabel)
            ? input.meal
            : null;
    const queueOptions = {
        lookupField,
        context,
        slipPrinted,
        ...(cardToken ? { cardToken } : {}),
        ...(standLabel ? { stand: standLabel } : {}),
        ...(meal ? { meal } : {}),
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
        if (meal && standLabel) {
            const duplicate = await hasLocalMealCheckIn({
                eventId: input.eventId,
                stand: standLabel,
                meal,
                cardUsed: identifier,
            });
            if (duplicate) {
                throw new OrganizerApiError(
                    `This guest is already checked in for ${meal} at ${standLabel}.`,
                    409,
                    null
                );
            }
        }
        const data = await accreditOrganizerGuest(
            lookupField === 'guest_id'
                ? (input.guestId ?? identifier)
                : identifier,
            lookupField,
            context,
            input.card ?? null
        );
        await cacheGuest(data.rawGuest);
        if (standScoped && standLabel && !data.already_accredited) {
            const bookingCode =
                data.rawGuest.unique_code ?? data.guest?.unique_code ?? input.uniqueCode;
            await recordLocalCheckIn({
                cardUsed: cardToken ?? bookingCode,
                bookingCode,
                locationName: standLabel,
                eventId: input.eventId,
                ...(meal ? { meal } : {}),
            });
        }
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
