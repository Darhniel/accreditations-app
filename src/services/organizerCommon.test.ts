import { describe, expect, it } from 'vitest';
import { extractOrganizerCode } from './organizerCommon';

const HAKUNA_QR_URL =
    'https://ekochristmasportal.com/verify-card#1a638873-c98e-4526-b5f4-da3f143b5f4a';

describe('extractOrganizerCode', () => {
    it('keeps the complete verify-card URL including its fragment', () => {
        expect(extractOrganizerCode(HAKUNA_QR_URL)).toBe(HAKUNA_QR_URL);
    });

    it('is idempotent for a full URL with a fragment', () => {
        expect(extractOrganizerCode(extractOrganizerCode(HAKUNA_QR_URL))).toBe(
            HAKUNA_QR_URL
        );
    });

    it('extracts an explicit code query parameter from a URL', () => {
        expect(
            extractOrganizerCode(
                'https://example.test/verify?code=ABC%20123&x=1'
            )
        ).toBe('ABC 123');
    });

    it('keeps the last path segment for URLs without a fragment', () => {
        expect(
            extractOrganizerCode('https://example.test/passes/ABC123.png')
        ).toBe('ABC123');
    });

    it('keeps bare tokens and reads JSON payloads', () => {
        expect(extractOrganizerCode('EKO-MOB001-C2')).toBe('EKO-MOB001-C2');
        expect(
            extractOrganizerCode('{"unique_code":"EKO-MOB001"}')
        ).toBe('EKO-MOB001');
    });
});
