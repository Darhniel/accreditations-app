/**
 * Configuration-driven organizer profiles.
 *
 * A profile is a small view over an organizer recipe: API host, cached
 * database, accreditation lifetime, and UI capability flags. Bundled recipes
 * are registered at startup; a remote recipe replaces its bundled counterpart
 * when one is resolved for an event.
 */

import {
    ACTIVE_BUNDLED_RECIPES,
    profileFromRecipe,
    withBundledRecipeDefaults,
    type OrganizerProfileView,
    type OrganizerRecipe,
} from './organizerRecipes';
import { UnsupportedOrganizerError } from './organizerRecipes/errors';
import { organizerSlugForEvent } from './eventOrganizer';

export type OrganizerProfileKey = string;
export type OrganizerProfile = OrganizerProfileView;

export const ORGANIZER_PROFILES: Record<string, OrganizerProfile> = {};
for (const recipe of ACTIVE_BUNDLED_RECIPES) {
    ORGANIZER_PROFILES[recipe.organizer.slug] = profileFromRecipe(recipe);
}

/** Recipes resolved for specific events during this session. */
const eventProfiles = new Map<number, OrganizerProfile>();

/**
 * Returns the profile for an organizer key.
 *
 * Unknown organizers fail closed: the app never falls back to another
 * organizer's API or database.
 */
export const requireOrganizerProfile = (
    key: OrganizerProfileKey
): OrganizerProfile => {
    const profile = ORGANIZER_PROFILES[key];
    if (!profile) {
        throw new UnsupportedOrganizerError(
            `This event's organizer (${key}) is not supported yet.`
        );
    }
    return profile;
};

export const registerOrganizerRecipe = (
    recipe: OrganizerRecipe,
    eventId?: number
): OrganizerProfile => {
    const mergedRecipe = withBundledRecipeDefaults(recipe);
    const profile = profileFromRecipe(mergedRecipe);
    ORGANIZER_PROFILES[profile.key] = profile;
    const scopedEventId = eventId ?? mergedRecipe.event_id;
    if (typeof scopedEventId === 'number') {
        eventProfiles.set(scopedEventId, profile);
    }
    return profile;
};

/**
 * Returns the profile for an event. Before activation this is the bundled
 * binding; after activation it is the recipe the backend supplied.
 */
export const resolveOrganizerProfileForEvent = (
    eventId: number
): OrganizerProfile => {
    const resolved = eventProfiles.get(eventId);
    if (resolved) return resolved;
    return requireOrganizerProfile(organizerSlugForEvent(eventId));
};

// ==========================================
// ACTIVE PROFILE STATE
// ==========================================

let activeProfileKey: OrganizerProfileKey = 'flyingfish';
let activeEventId: number | null = null;

export const getActiveOrganizerProfile = (): OrganizerProfile => {
    // A per-event recipe can carry credentials (and other event-scoped
    // configuration) that a later registry-list refresh does not. Prefer the
    // recipe resolved for the active event so a redacted list update can never
    // replace what the backend authorized for that event.
    if (activeEventId !== null) {
        const eventProfile = eventProfiles.get(activeEventId);
        if (eventProfile && eventProfile.key === activeProfileKey) {
            return eventProfile;
        }
    }
    return requireOrganizerProfile(activeProfileKey);
};

export const getActiveOrganizerRecipe = (): OrganizerRecipe =>
    getActiveOrganizerProfile().recipe;

export const getActiveOrganizerProfileKey = (): OrganizerProfileKey =>
    activeProfileKey;

/** The event whose organizer API is currently active, if any. */
export const getActiveEventId = (): number | null => activeEventId;

export const setActiveOrganizerProfileKey = (
    key: OrganizerProfileKey,
    eventId: number | null = null
): void => {
    requireOrganizerProfile(key);
    activeProfileKey = key;
    activeEventId = eventId;
};

/**
 * Serializes profile switches against offline-queue replay. A queued scan must
 * never be replayed against a different organizer's API, so the sync batch and
 * the switch take turns instead of running concurrently.
 */
let operationChain: Promise<unknown> = Promise.resolve();

export function withOrganizerProfileLock<T>(
    work: () => Promise<T>
): Promise<T> {
    const run = operationChain.then(work, work);
    operationChain = run.then(
        () => undefined,
        () => undefined
    );
    return run;
}
