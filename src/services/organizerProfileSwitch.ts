import { initDatabase, runProfileSwitch } from './database';
import {
    getActiveEventId,
    getActiveOrganizerProfile,
    registerOrganizerRecipe,
    setActiveOrganizerProfileKey,
    withOrganizerProfileLock,
    type OrganizerProfileKey,
} from './organizerProfiles';
import { resolveOrganizerRecipeForEvent } from './organizerRecipeRegistry';

/**
 * Activates the organizer recipe bound to an event and opens its database.
 *
 * Resolution may consult the dynamic recipe registry (when enabled). The
 * switch waits for any in-flight sync batch (via the profile lock) and for
 * queued SQLite writes (via runProfileSwitch), then points the database layer
 * at the new profile before any caller reads or writes.
 */
export const activateOrganizerProfileForEvent = (
    eventId: number
): Promise<void> =>
    withOrganizerProfileLock(async () => {
        if (getActiveEventId() === eventId) return;

        const recipe = await resolveOrganizerRecipeForEvent(eventId);
        const profile = registerOrganizerRecipe(recipe, eventId);

        if (getActiveOrganizerProfile().key === profile.key) {
            // Same organizer database; only the event binding changed.
            setActiveOrganizerProfileKey(profile.key, eventId);
            return;
        }

        await runProfileSwitch(async () => {
            setActiveOrganizerProfileKey(profile.key, eventId);
            // Opening here means every later DB/API call sees a ready database
            // instead of racing the first query.
            await initDatabase();
        });
    });

export const setActiveOrganizerProfile = (
    key: OrganizerProfileKey
): Promise<void> =>
    withOrganizerProfileLock(async () => {
        if (getActiveOrganizerProfile().key === key) return;

        await runProfileSwitch(async () => {
            setActiveOrganizerProfileKey(key, null);
            await initDatabase();
        });
    });

/**
 * Fast path for hot call paths (search, verification): only takes the profile
 * lock when the requested event is not already active, so normal scans do not
 * queue behind an unrelated sync batch.
 */
export const ensureOrganizerProfileForEvent = async (
    eventId: number
): Promise<void> => {
    if (getActiveEventId() === eventId) return;
    await activateOrganizerProfileForEvent(eventId);
};
