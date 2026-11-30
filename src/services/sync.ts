import {
    getPendingActions,
    markActionSynced,
    markActionConflict,
    markActionRetry,
    cacheGuest,
    cacheStaff,
    getPendingCount,
    getConflictCount,
} from './database';
import {
    accreditOrganizerGuest,
    accreditOrganizerStaff,
    collectOrganizerGift,
    isAbortError,
    isTransientOrganizerError,
    OrganizerApiError,
} from './organizerApi';
import type { GuestSummary, PendingAction, StaffSummary } from '@/types';

// ==========================================
// EVENT TYPES
// ==========================================

export type SyncEvent =
    | { type: 'sync_start'; total: number }
    | {
        type: 'sync_progress';
        current: number;
        total: number;
        identifier: string;
        actionType: PendingAction['action_type'];
    }
    | {
        type: 'sync_success';
        identifier: string;
        actionType: PendingAction['action_type'];
        guest?: GuestSummary;
        staff?: StaffSummary;
        message: string;
        already: boolean;
    }
    | {
        type: 'sync_conflict';
        identifier: string;
        actionType: PendingAction['action_type'];
        message: string;
    }
    | {
        type: 'sync_error';
        identifier: string;
        actionType: PendingAction['action_type'];
        message: string;
    }
    | { type: 'sync_complete'; remaining: number }
    | {
        type: 'pending_count_changed';
        eventId: number;
        count: number;
        conflicts: number;
    };

// ==========================================
// EVENT EMITTER
// ==========================================

type Listener = (event: SyncEvent) => void;
const listeners = new Set<Listener>();

export const subscribeToSync = (callback: Listener): (() => void) => {
    listeners.add(callback);
    return () => {
        listeners.delete(callback);
    };
};

const emit = (event: SyncEvent) => {
    listeners.forEach((cb) => {
        try {
            cb(event);
        } catch (e) {
            console.error('Sync listener error:', e);
        }
    });
};

// ==========================================
// SYNC STATE
// ==========================================

let isSyncing = false;

export const getIsSyncing = () => isSyncing;

const notifyQueueState = async (eventId: number) => {
    const [count, conflicts] = await Promise.all([
        getPendingCount(eventId),
        getConflictCount(eventId),
    ]);
    emit({ type: 'pending_count_changed', eventId, count, conflicts });
};

// ==========================================
// SYNC LOGIC
// ==========================================

/**
 * Replays every queued action type. Documented `409 already_*` responses are
 * idempotent successes: the server returns the current guest/staff state, and
 * the queue row is resolved instead of being marked as a conflict. Only a 409
 * without a state payload (ambiguous identifier) or a 400/404 is a real
 * conflict.
 */
export const syncPendingActions = async (): Promise<void> => {
    if (isSyncing) return;

    // Claim the flag before the first await: mount + reconnect (or any two
    // triggers in the same tick) must not start two batches at once.
    isSyncing = true;

    let started = false;
    const affectedEventIds = new Set<number>();

    try {
        // The local queue is scoped to the signed-in user and remains empty
        // when there is no authenticated app session.
        const pending = await getPendingActions();
        if (pending.length === 0) return;
        pending.forEach((item) => affectedEventIds.add(item.event_id));

        started = true;
        const total = pending.length;

        emit({ type: 'sync_start', total });

        for (let i = 0; i < pending.length; i++) {
            const item = pending[i];

            emit({
                type: 'sync_progress',
                current: i + 1,
                total,
                identifier: item.identifier,
                actionType: item.action_type,
            });

            try {
                if (item.action_type === 'guest_checkin') {
                    const data = await accreditOrganizerGuest(
                        item.identifier,
                        'unique_code'
                    );
                    await cacheGuest(data.rawGuest);
                    await markActionSynced(item.id);
                    emit({
                        type: 'sync_success',
                        identifier: item.identifier,
                        actionType: item.action_type,
                        guest: data.guest,
                        message: data.message || 'Guest successfully accredited.',
                        already: data.status === 409 || data.already_accredited,
                    });
                } else if (item.action_type === 'guest_gift') {
                    const data = await collectOrganizerGift({
                        unique_code: item.identifier,
                        guest_id: item.guest_id ?? undefined,
                    });
                    await cacheGuest(data.rawGuest);
                    await markActionSynced(item.id);
                    emit({
                        type: 'sync_success',
                        identifier: item.identifier,
                        actionType: item.action_type,
                        guest: data.guest,
                        message: data.message || 'Gift collection recorded.',
                        already: data.status === 409 || data.already_collected,
                    });
                } else {
                    const data = await accreditOrganizerStaff(
                        item.identifier,
                        item.staff_name ?? undefined
                    );
                    await cacheStaff(data.rawStaff);
                    await markActionSynced(item.id);
                    emit({
                        type: 'sync_success',
                        identifier: item.identifier,
                        actionType: item.action_type,
                        staff: data.staff,
                        message: data.message || 'Staff accredited successfully.',
                        already: data.status === 409 || data.already_accredited,
                    });
                }
            } catch (error) {
                if (isAbortError(error)) break;

                const status =
                    error instanceof OrganizerApiError ? error.status : 0;
                const serverMessage =
                    error instanceof Error ? error.message : 'Sync failed.';

                if (isTransientOrganizerError(error)) {
                    await markActionRetry(item.id, serverMessage);
                    emit({
                        type: 'sync_error',
                        identifier: item.identifier,
                        actionType: item.action_type,
                        message: `${serverMessage} Will retry automatically.`,
                    });
                    // A network/server outage affects every remaining action;
                    // stop this batch and let the backoff retry the rest.
                    break;
                }

                if (status === 409 || status === 400 || status === 404) {
                    await markActionConflict(item.id, serverMessage);
                    emit({
                        type: 'sync_conflict',
                        identifier: item.identifier,
                        actionType: item.action_type,
                        message: serverMessage,
                    });
                } else {
                    await markActionConflict(item.id, serverMessage);
                    emit({
                        type: 'sync_conflict',
                        identifier: item.identifier,
                        actionType: item.action_type,
                        message: serverMessage,
                    });
                }
            }

            await notifyQueueState(item.event_id);

            // Small delay between writes to avoid overwhelming the server.
            if (i < pending.length - 1) {
                await new Promise((resolve) => setTimeout(resolve, 600));
            }
        }
    } catch (error) {
        console.error('Sync error:', error);
    } finally {
        isSyncing = false;
        if (started) {
            const remaining = await getPendingCount();
            emit({ type: 'sync_complete', remaining });
            for (const eventId of affectedEventIds) {
                await notifyQueueState(eventId);
            }
        }
    }
};

/** @deprecated kept as an alias for older callers. */
export const syncPendingCheckIns = syncPendingActions;

export const triggerSync = (): void => {
    if (isSyncing) return;

    syncPendingActions().catch((error) => {
        console.error('Sync trigger failed:', error);
    });
};
