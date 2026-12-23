export interface User {
  id: number;
  email: string;
  full_name: string;
  role: 'admin' | 'ambassador';
  first_login: boolean;
}

export interface Location {
  id: number;
  name: string;
  description: string;
  is_active: boolean;
  order: number;
}

export interface EventOrganizerSummary {
  id: number;
  slug: string;
  name: string;
  api_base_url: string;
}

export interface Event {
  id: number;
  name: string;
  start_date: string;
  end_date: string;
  location_text: string;
  locations: Location[];
  /** Organizer whose API serves this event; null only for legacy rows. */
  organizer_id?: number | null;
  organizer?: EventOrganizerSummary | null;
}

export interface OrganizerTime {
  date: string;
  time: string;
  tickets_printed?: boolean;
  printed_at?: string | null;
}

export interface OrganizerPassCard {
  token: string;
  name?: string;
  member_type?: string;
  is_accredited?: boolean;
  accredited_at?: string | null;
  used_days?: number;
  remaining_days?: number;
  can_accredit?: boolean;
  photo_url?: string;
}

export interface GuestSummary {
  id: number;
  names: string;
  /** @deprecated pre-rename field; the API still sends it for now. */
  adult_names?: string;
  category_name: string;
  category_color: string;
  is_checked_in_today: boolean;
  ticket_number: string;
  unique_code?: string;
  email?: string;
  phone?: string;
  age_band?: string;
  sex?: string;
  location?: string;
  has_received_gift_today?: boolean;
  accredited_today?: OrganizerTime | null;
  gift_today?: OrganizerTime | null;
  /** Per-card / per-person passes returned by multi-card organizers. */
  cards?: OrganizerPassCard[];
  /** The card matched by a scanned QR token, when one was resolved. */
  active_card?: OrganizerPassCard | null;
  used_days?: number;
  remaining_days?: number;
  can_accredit?: boolean;
  package_type?: string;
  booking_status?: string;
  photo_url?: string;
}

export interface StaffSummary {
  id: number;
  name: string;
  email?: string;
  unique_code: string;
  is_accredited: boolean;
  accredited_at: string | null;
  name_provided: boolean;
}

export type PendingActionType = 'guest_checkin' | 'guest_gift' | 'staff_checkin';
export type PendingActionStatus = 'pending' | 'synced' | 'conflict';

/** Meal services tracked at a configured meal stand (Africa/Lagos windows). */
export type MealName = 'Breakfast' | 'Lunch' | 'Dinner';
/** Legacy check-ins that predate meal tracking are reported as Unspecified. */
export type UnspecifiedMeal = 'Unspecified';
export type MealDisplayName = MealName | UnspecifiedMeal;

export interface PendingAction {
  id: number;
  action_type: PendingActionType;
  identifier: string;
  guest_id: number | null;
  staff_id: number | null;
  event_id: number;
  location_id: number | null;
  user_id: number | null;
  staff_name: string | null;
  timestamp: number;
  client_uuid: string | null;
  sync_status: PendingActionStatus;
  attempts: number;
  last_attempt_at: number | null;
  server_message: string | null;
  /** Organizer the action was captured for; null on pre-v5 rows. */
  organizer_id: string | null;
  /** Recipe version the action was captured under. */
  recipe_version: string | null;
  /** Identifier field used when the action was captured (v6). */
  lookup_field?: 'q' | 'unique_code' | 'guest_id' | 'name' | 'email' | 'phone' | null;
  /** Selected organizer context (for example accreditation point) (v6). */
  context_json?: string | null;
  /** 1 when the slip printed at queue time, so replay must not print it (v7). */
  slip_printed?: number | null;
  /** Meal selected for a local meal-stand check-in (v9). */
  meal?: MealName | null;
}

export interface ActivityLog {
  id: number;
  guest_name: string;
  category_name: string;
  verified_by_name: string | null;
  location_name: string | null;
  date: string;
  time: string;
  is_accredited: boolean;
  /** Booking code from an organizer activity event, when present. */
  booking_code?: string;
  /** Card QR token used by an organizer activity event, when present. */
  card_used?: string;
  /** Locally recorded meal; legacy rows without meal data are Unspecified. */
  meal?: MealDisplayName | null;
}

/** Detailed row exported in the local CSV check-in report. */
export interface CheckInReportRow {
  date: string;
  meal: MealDisplayName;
  guest_name: string;
  booking_code: string;
  stand_label: string;
  time: string;
}
