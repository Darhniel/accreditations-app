import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CheckInReportRow } from '@/types';
import {
    buildCheckInReportCsv,
    buildCheckInReportFileName,
    CHECK_IN_REPORT_HEADERS,
    getCheckInReportRows,
    validateCheckInReportDates,
} from './checkInReport';

const dbMocks = vi.hoisted(() => ({
    getLocalReportCheckIns: vi.fn(async () => [] as CheckInReportRow[]),
}));

vi.mock('./database', () => ({
    getLocalReportCheckIns: dbMocks.getLocalReportCheckIns,
}));

describe('check-in report CSV', () => {
    beforeEach(() => {
        dbMocks.getLocalReportCheckIns.mockReset();
    });

    it('exports only the required detailed columns', () => {
        expect(CHECK_IN_REPORT_HEADERS).toEqual([
            'Date',
            'Meal',
            'Guest Name',
            'Booking/Unique Code',
            'Stand/Accreditation Point',
            'Check-in Time',
        ]);
    });

    it('builds CSV rows with meal fallback and escaping', () => {
        const csv = buildCheckInReportCsv([
            {
                date: '2026-12-15',
                meal: 'Lunch',
                guest_name: 'Jane Buyer',
                booking_code: 'EKO-MOB001',
                stand_label: 'Lobby',
                time: '12:30',
            },
            {
                date: '2026-12-15',
                meal: 'Unspecified',
                guest_name: 'Doe, "John"',
                booking_code: 'EKO-MOB002',
                stand_label: 'Gate A',
                time: '09:00',
            },
        ]);

        expect(csv).toBe(
            [
                'Date,Meal,Guest Name,Booking/Unique Code,Stand/Accreditation Point,Check-in Time',
                '2026-12-15,Lunch,Jane Buyer,EKO-MOB001,Lobby,12:30',
                '2026-12-15,Unspecified,"Doe, ""John""",EKO-MOB002,Gate A,09:00',
                '',
            ].join('\r\n')
        );
    });

    it('validates date ranges', () => {
        expect(validateCheckInReportDates('2026-12-15', '2026-12-15')).toBeNull();
        expect(validateCheckInReportDates('2026-12-16', '2026-12-15')).toContain(
            'start date'
        );
        expect(validateCheckInReportDates('15/12/2026', '2026-12-15')).toContain(
            'YYYY-MM-DD'
        );
    });

    it('builds a safe report file name', () => {
        expect(
            buildCheckInReportFileName({
                eventName: 'Hakuna Matata (Local Test)',
                startDate: '2026-12-15',
                endDate: '2026-12-15',
                meal: 'Lunch',
            })
        ).toBe(
            'hakuna-matata-local-test-checkins-2026-12-15-to-2026-12-15-lunch.csv'
        );
        expect(
            buildCheckInReportFileName({
                startDate: '2026-12-15',
                endDate: '2026-12-16',
                meal: 'All',
            })
        ).toBe('event-checkins-2026-12-15-to-2026-12-16-all-meals.csv');
    });

    it('filters by optional meal while keeping Unspecified out of meal totals', async () => {
        const rows: CheckInReportRow[] = [
            {
                date: '2026-12-15',
                meal: 'Lunch',
                guest_name: 'Jane Buyer',
                booking_code: 'EKO-MOB001',
                stand_label: 'Lobby',
                time: '12:30',
            },
            {
                date: '2026-12-15',
                meal: 'Unspecified',
                guest_name: 'Legacy Guest',
                booking_code: 'LEGACY-1',
                stand_label: 'Lobby',
                time: '09:00',
            },
        ];
        dbMocks.getLocalReportCheckIns.mockResolvedValue(rows);

        await expect(
            getCheckInReportRows({
                eventId: 21,
                startDate: ' 2026-12-15 ',
                endDate: '2026-12-15',
            })
        ).resolves.toHaveLength(2);
        expect(dbMocks.getLocalReportCheckIns).toHaveBeenLastCalledWith({
            eventId: 21,
            startDate: '2026-12-15',
            endDate: '2026-12-15',
        });

        await expect(
            getCheckInReportRows({
                eventId: 21,
                startDate: '2026-12-15',
                endDate: '2026-12-15',
                meal: 'Lunch',
            })
        ).resolves.toEqual([rows[0]]);
        await expect(
            getCheckInReportRows({
                eventId: 21,
                startDate: '2026-12-15',
                endDate: '2026-12-15',
                meal: 'Dinner',
            })
        ).resolves.toEqual([]);
    });
});
