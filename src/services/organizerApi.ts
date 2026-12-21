/**
 * The app-facing organizer API.
 *
 * Every function resolves the active organizer's recipe and hands it to the
 * shared engine. There is deliberately no organizer-specific code here: a new
 * organizer is a recipe, not a branch.
 */

import type {
    ActivityLog,
    GuestSummary,
    OrganizerPassCard,
    StaffSummary,
} from '@/types';
import {
    isAbortError,
    isTransientOrganizerError,
    OrganizerApiError,
    toGuestSummary,
    toStaffSummary,
    type GuestListOptions,
    type GuestLookupField,
    type OrganizerAccreditationResponse,
    type OrganizerGiftActionResult,
    type OrganizerGuest,
    type OrganizerGuestActionResult,
    type OrganizerStaff,
    type OrganizerStaffActionResult,
    type RosterProgress,
} from './organizerCommon';
import { getActiveOrganizerRecipe } from './organizerProfiles';
import {
    accreditGuestWithRecipe,
    accreditStaffWithRecipe,
    buildActivityLogFromRoster,
    collectGiftWithRecipe,
    fetchGiftStatus,
    fetchOrganizerActivityLog,
    fetchOrganizerRoster,
    fetchOrganizerStaff,
    fetchRecipeContextValues,
    lookupOrganizerStaffMember,
    searchOrganizerRoster,
    type RecipeContextValue,
} from './organizerRecipes/engine';
import { reportOrganizerAccreditation } from './organizerReporting';
import { applyTodayCheckIns } from './guestMembers';

export {
    OrganizerApiError,
    toGuestSummary,
    toStaffSummary,
    isAbortError,
    isTransientOrganizerError,
};
export type {
    GuestListOptions,
    GuestLookupField,
    OrganizerAccreditationResponse,
    OrganizerGiftActionResult,
    OrganizerGuest,
    OrganizerGuestActionResult,
    OrganizerStaff,
    OrganizerStaffActionResult,
    RecipeContextValue,
    RosterProgress,
};

// ==========================================
// ROSTER
// ==========================================

const todayActivity = async (
    recipe: ReturnType<typeof getActiveOrganizerRecipe>,
    options: { signal?: AbortSignal } = {}
): Promise<ActivityLog[] | null> => {
    if (!recipe.activity) return null;
    return fetchOrganizerActivityLog(recipe, options);
};

export const getOrganizerGuests = async (
    options: GuestListOptions = {}
): Promise<OrganizerGuest[]> => {
    const recipe = getActiveOrganizerRecipe();
    const guests = await fetchOrganizerRoster(recipe, options);
    const activity = await todayActivity(recipe, {
        signal: options.signal,
    });
    if (activity === null) return guests;
    return guests.map((guest) => {
        const updated = applyTodayCheckIns(toGuestSummary(guest), activity);
        return {
            ...guest,
            is_accredited_today: updated.is_checked_in_today,
            accredited_today: updated.accredited_today ?? null,
            cards: updated.cards,
            active_card: updated.active_card ?? null,
        };
    });
};

export const getOrganizerStaff = (options: {
    signal?: AbortSignal;
} = {}): Promise<OrganizerStaff[]> =>
    fetchOrganizerStaff(getActiveOrganizerRecipe(), options);

// ==========================================
// LOOKUPS
// ==========================================

export const lookupOrganizerGuests = async (
    value: string,
    field: GuestLookupField = 'q'
): Promise<GuestSummary[]> => {
    const recipe = getActiveOrganizerRecipe();
    const guests = await searchOrganizerRoster(recipe, value, field);
    const activity = await todayActivity(recipe);
    if (activity === null) return guests;
    return guests.map((guest) => applyTodayCheckIns(guest, activity));
};

export const lookupOrganizerGuestByCode = (
    uniqueCode: string
): Promise<GuestSummary[]> =>
    lookupOrganizerGuests(uniqueCode, 'unique_code');

export const lookupOrganizerStaff = (
    uniqueCode: string
): Promise<StaffSummary | null> =>
    lookupOrganizerStaffMember(getActiveOrganizerRecipe(), uniqueCode);

export const searchOrganizerGuests = (
    query: string
): Promise<GuestSummary[]> => lookupOrganizerGuests(query, 'q');

export const getOrganizerContextOptions = (
    contextKey: string,
    options: { signal?: AbortSignal } = {}
): Promise<RecipeContextValue[]> =>
    fetchRecipeContextValues(
        getActiveOrganizerRecipe(),
        contextKey,
        options
    );

export const getOrganizerGiftStatus = (
    value: string,
    field: GuestLookupField = 'unique_code'
): Promise<GuestSummary | null> =>
    fetchGiftStatus(getActiveOrganizerRecipe(), value, field);

// ==========================================
// ACCREDITATION
// ==========================================

const reportGuest = (
    rawGuest: OrganizerGuest,
    field: GuestLookupField,
    value: string | number,
    card?: OrganizerPassCard | null
): void => {
    const lookup = String(value).trim().toLowerCase();
    const matchedCard =
        card ??
        (rawGuest.cards ?? []).find(
            (item) => item.token.trim().toLowerCase() === lookup
        ) ??
        null;
    const bookingCode = String(rawGuest.unique_code).trim();
    const cardToken =
        matchedCard?.token ??
        (field === 'unique_code' &&
        lookup !== bookingCode.toLowerCase()
            ? String(value).trim()
            : null);
    void reportOrganizerAccreditation({
        guestId: cardToken ?? rawGuest.id,
        guestName: matchedCard?.name ?? rawGuest.name,
        code: cardToken ?? bookingCode,
        accreditedAt: rawGuest.accredited_at ?? undefined,
        source:
            field === 'guest_id' || field === 'name' ? 'manual' : 'scan',
    });
};

export async function accreditOrganizerGuest(
    value: string | number,
    field: GuestLookupField = 'unique_code',
    context: Record<string, unknown> = {},
    card?: OrganizerPassCard | null
): Promise<OrganizerGuestActionResult> {
    const result = await accreditGuestWithRecipe(
        getActiveOrganizerRecipe(),
        value,
        field,
        context
    );
    reportGuest(result.rawGuest, field, value, card);
    return result;
}

export const collectOrganizerGift = (identifier: {
    unique_code?: string;
    guest_id?: number;
}): Promise<OrganizerGiftActionResult> =>
    collectGiftWithRecipe(getActiveOrganizerRecipe(), identifier);

export const accreditOrganizerStaff = (
    uniqueCode: string,
    name?: string
): Promise<OrganizerStaffActionResult> =>
    accreditStaffWithRecipe(getActiveOrganizerRecipe(), uniqueCode, name);

// ==========================================
// ACTIVITY LOG
// ==========================================

export const toOrganizerActivityLog = (
    guests: OrganizerGuest[],
    todayOnly = true
): ActivityLog[] => buildActivityLogFromRoster(guests, todayOnly);

export const getOrganizerActivityLog = (
    options: { signal?: AbortSignal } = {}
): Promise<ActivityLog[]> =>
    fetchOrganizerActivityLog(getActiveOrganizerRecipe(), options);
