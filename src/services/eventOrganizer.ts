/**
 * Which organizer serves which event.
 *
 * The backend owns the binding: an event carries `organizer` (and
 * `organizer_id`). The app registers every event it loads so a screen can
 * resolve the organizer without another request. There is no hardcoded
 * event-id table.
 *
 * An event with no binding, or a binding this build cannot name, is an error.
 * The only exception is the opt-in `EXPO_PUBLIC_LEGACY_ORGANIZER_FALLBACK`
 * flag, which restores the old "unbound events are Flying Fish" behavior for a
 * deployment that has not run the organizer backfill migration yet.
 */

import type { Event } from '@/types';
import {
    MOCK_EVENT_ID,
    MOCK_ORGANIZER_ENABLED,
} from './organizerRecipes/bundled';
import { UnsupportedOrganizerError } from './organizerRecipes/errors';

/** Pre-backfill environments only. Off by default. */
export const LEGACY_ORGANIZER_FALLBACK_ENABLED =
    process.env.EXPO_PUBLIC_LEGACY_ORGANIZER_FALLBACK === '1';

export const LEGACY_DEFAULT_ORGANIZER_SLUG = 'flyingfish';

export type EventOrganizerSource = 'backend' | 'legacy';

export interface EventOrganizerBinding {
    eventId: number;
    organizerId: number | null;
    /** `null` when the backend bound an organizer this build cannot name. */
    slug: string | null;
    source: EventOrganizerSource;
}

const bindings = new Map<number, EventOrganizerBinding>();

const mockSlugForEvent = (eventId: number): string | null =>
    MOCK_ORGANIZER_ENABLED && MOCK_EVENT_ID === eventId ? 'mock' : null;

/** Records the organizer an event was loaded with. */
export const registerEventOrganizer = (
    event: Pick<Event, 'id' | 'organizer_id' | 'organizer'>
): EventOrganizerBinding => {
    const boundSlug = event.organizer?.slug?.trim() || null;
    const organizerId = event.organizer?.id ?? event.organizer_id ?? null;
    const source: EventOrganizerSource =
        organizerId === null && !boundSlug ? 'legacy' : 'backend';

    let slug = boundSlug;
    if (!slug && organizerId === null) {
        // No backend binding: only a development mock or the explicit legacy
        // fallback may name an organizer.
        slug =
            mockSlugForEvent(event.id) ??
            (LEGACY_ORGANIZER_FALLBACK_ENABLED
                ? LEGACY_DEFAULT_ORGANIZER_SLUG
                : null);
    }

    const binding: EventOrganizerBinding = {
        eventId: event.id,
        organizerId,
        slug,
        source,
    };
    bindings.set(event.id, binding);
    return binding;
};

export const registerEventOrganizers = (
    events: Pick<Event, 'id' | 'organizer_id' | 'organizer'>[]
): void => {
    for (const event of events) registerEventOrganizer(event);
};

export const getEventOrganizerBinding = (
    eventId: number
): EventOrganizerBinding | null => bindings.get(eventId) ?? null;

/**
 * Resolves the organizer slug for an event.
 *
 * A registered event uses its backend binding; anything else fails closed.
 */
export const organizerSlugForEvent = (eventId: number): string => {
    const binding = bindings.get(eventId);

    if (binding?.slug) return binding.slug;

    // A binding with an organizer id the backend sent no slug for is a build
    // that cannot name the organizer. A binding with no id at all is simply
    // unbound, and gets the reload message below.
    if (binding && binding.organizerId !== null) {
        throw new UnsupportedOrganizerError(
            `Event ${eventId} is assigned to organizer #${String(
                binding.organizerId
            )}, but this build does not know that organizer yet. Update the app to open this event.`
        );
    }

    const mockSlug = mockSlugForEvent(eventId);
    if (mockSlug) return mockSlug;

    if (LEGACY_ORGANIZER_FALLBACK_ENABLED) {
        return LEGACY_DEFAULT_ORGANIZER_SLUG;
    }

    throw new UnsupportedOrganizerError(
        `Event ${eventId} is not bound to an organizer yet. Reload the event list, then try again.`
    );
};

/** Test seam: forget every registered event binding. */
export const clearEventOrganizerBindings = (): void => {
    bindings.clear();
};
