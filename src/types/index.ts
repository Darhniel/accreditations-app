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

export interface Event {
  id: number;
  name: string;
  start_date: string;
  end_date: string;
  location_text: string;
  locations: Location[];
}

export interface OrganizerTime {
  date: string;
  time: string;
  tickets_printed?: boolean;
  printed_at?: string | null;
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
}
