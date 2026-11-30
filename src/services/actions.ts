import type { GuestSummary, StaffSummary } from '@/types';
import {
    accreditOrganizerGuest,
    accreditOrganizerStaff,
    collectOrganizerGift,
    getOrganizerGiftStatus,
    isTransientOrganizerError,
} from './organizerApi';
import {
    cacheGuest,
    cacheStaff,
    queueCachedCheckIn,
    queueCachedGiftCollection,
    queueCachedStaffCheckIn,
} from './database';

export type ActionOutcomeStatus = 'success' | 'already' | 'queued';

export interface ActionResult {
    status: ActionOutcomeStatus;
    message: string;
    guest?: GuestSummary;
    staff?: StaffSummary;
}

interface GuestActionInput {
    guestId?: number;
    uniqueCode: string;
    eventId: number;
    online: boolean;
}

export async function performGuestCheckIn(
    input: GuestActionInput
): Promise<ActionResult> {
    if (!input.online) {
        const guest = await queueCachedCheckIn(
            input.uniqueCode,
            input.eventId,
            false
        );
        return {
            status: 'queued',
            message:
                'Check-in queued. It will be sent to the organizer service when the connection returns.',
            guest,
        };
    }

    try {
        const data = await accreditOrganizerGuest(
            input.guestId ?? input.uniqueCode,
            input.guestId ? 'guest_id' : 'unique_code'
        );
        await cacheGuest(data.rawGuest);
        return {
            status: data.status === 409 ? 'already' : 'success',
            message: data.message,
            guest: data.guest,
        };
    } catch (error) {
        if (isTransientOrganizerError(error)) {
            const guest = await queueCachedCheckIn(
                input.uniqueCode,
                input.eventId,
                false
            );
            return {
                status: 'queued',
                message:
                    'The organizer service is unreachable. Check-in queued and will sync automatically.',
                guest,
            };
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
            status: data.status === 409 ? 'already' : 'success',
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
            status: data.status === 409 ? 'already' : 'success',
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
