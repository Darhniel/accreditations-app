import type { CheckInReportRow, MealDisplayName } from '@/types';
import { getLocalReportCheckIns } from './database';

export type CheckInReportMealFilter = 'All' | MealDisplayName;

export interface CheckInReportFilters {
    eventId: number;
    startDate: string;
    endDate: string;
    meal?: CheckInReportMealFilter;
}

export interface CheckInReportExportResult {
    fileName: string;
    fileUri: string;
    rowCount: number;
}

export const CHECK_IN_REPORT_HEADERS = [
    'Date',
    'Meal',
    'Guest Name',
    'Booking/Unique Code',
    'Stand/Accreditation Point',
    'Check-in Time',
] as const;

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** Returns a user-facing validation message, or null when the range is valid. */
export function validateCheckInReportDates(
    startDate: string,
    endDate: string
): string | null {
    const start = startDate.trim();
    const end = endDate.trim();
    if (!DATE_PATTERN.test(start) || !DATE_PATTERN.test(end)) {
        return 'Enter dates as YYYY-MM-DD.';
    }
    if (start > end) {
        return 'The start date must be on or before the end date.';
    }
    return null;
}

const escapeCsvCell = (value: unknown): string => {
    const text = value === null || value === undefined ? '' : String(value);
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

/** Builds the detailed CSV (header + one row per check-in). */
export function buildCheckInReportCsv(rows: readonly CheckInReportRow[]): string {
    const lines = [
        CHECK_IN_REPORT_HEADERS.join(','),
        ...rows.map((row) =>
            [
                row.date,
                row.meal || 'Unspecified',
                row.guest_name,
                row.booking_code,
                row.stand_label,
                row.time,
            ]
                .map(escapeCsvCell)
                .join(',')
        ),
    ];
    return `${lines.join('\r\n')}\r\n`;
}

export function buildCheckInReportFileName(input: {
    eventName?: string | null;
    startDate: string;
    endDate: string;
    meal?: CheckInReportMealFilter;
}): string {
    const slug =
        (input.eventName ?? '')
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '') || 'event';
    const mealPart =
        input.meal && input.meal !== 'All'
            ? input.meal.toLowerCase()
            : 'all-meals';
    return `${slug}-checkins-${input.startDate.trim()}-to-${input.endDate.trim()}-${mealPart}.csv`;
}

/** Reads the active event's local rows (online, queued, and legacy). */
export async function getCheckInReportRows(
    filters: CheckInReportFilters
): Promise<CheckInReportRow[]> {
    const rows = await getLocalReportCheckIns({
        eventId: filters.eventId,
        startDate: filters.startDate.trim(),
        endDate: filters.endDate.trim(),
    });
    const meal = filters.meal ?? 'All';
    if (meal === 'All') return rows;
    return rows.filter((row) => row.meal === meal);
}

/**
 * Generates the CSV on-device and opens the native Share/Save sheet. Works
 * without connectivity because it only reads the local SQLite database.
 */
export async function exportCheckInReportCsv(
    input: CheckInReportFilters & { eventName?: string | null }
): Promise<CheckInReportExportResult> {
    const validation = validateCheckInReportDates(
        input.startDate,
        input.endDate
    );
    if (validation) throw new Error(validation);

    const rows = await getCheckInReportRows(input);
    const csv = buildCheckInReportCsv(rows);
    const fileName = buildCheckInReportFileName(input);

    const [{ File, Paths }, Sharing] = await Promise.all([
        import('expo-file-system'),
        import('expo-sharing'),
    ]);
    const available = await Sharing.isAvailableAsync();
    if (!available) {
        throw new Error('Sharing is not available on this device.');
    }

    const file = new File(Paths.cache, fileName);
    file.create({ overwrite: true });
    await file.write(csv);
    await Sharing.shareAsync(file.uri, {
        mimeType: 'text/csv',
        UTI: 'public.comma-separated-values-text',
        dialogTitle: 'Export check-in CSV',
    });

    return { fileName, fileUri: file.uri, rowCount: rows.length };
}
