/**
 * Best-effort mirror of organizer accreditations into the Accredit backend.
 *
 * The organizer API remains the source of truth for the guest; this call only
 * feeds the dashboard reports. It is fire-and-forget: a reporting failure must
 * never turn a successful accreditation into an error for the ambassador.
 */

import * as SecureStore from 'expo-secure-store';
import { API_BASE_URL } from './apiConfig';
import {
    getActiveEventId,
    getActiveOrganizerRecipe,
} from './organizerProfiles';
import { HUB_RECIPES_ENABLED } from './organizerRecipeRegistry';

export interface OrganizerAccreditationReport {
    guestId: number | string;
    guestName?: string;
    code?: string;
    accreditedAt?: string;
    source?: 'scan' | 'manual';
}

export async function reportOrganizerAccreditation(
    report: OrganizerAccreditationReport
): Promise<void> {
    if (!HUB_RECIPES_ENABLED) return;

    const eventId = getActiveEventId();
    if (!eventId || !API_BASE_URL) return;

    const token = await SecureStore.getItemAsync('access_token');
    if (!token) return;

    const accreditedAt = report.accreditedAt ?? new Date().toISOString();
    const scope = getActiveOrganizerRecipe().accreditation.scope;
    const idempotencyKey =
        scope === 'lifetime'
            ? `${eventId}:${report.guestId}:lifetime`
            : `${eventId}:${report.guestId}:${accreditedAt.slice(0, 10)}`;

    try {
        await fetch(
            `${API_BASE_URL}/organizers/events/${eventId}/accreditations/`,
            {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${token}`,
                },
                body: JSON.stringify({
                    guest_external_id: String(report.guestId),
                    guest_name: report.guestName ?? '',
                    code: report.code ?? '',
                    accredited_at: accreditedAt,
                    source: report.source ?? 'scan',
                    idempotency_key: idempotencyKey,
                }),
            }
        );
    } catch {
        // Reporting is best-effort; the organizer write already succeeded.
    }
}
