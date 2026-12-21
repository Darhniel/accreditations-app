/**
 * Raised when an event is bound to an organizer this build cannot serve.
 *
 * The app fails closed: it never guesses `flyingfish` for an unknown binding,
 * because a scan sent to the wrong organizer's API is unrecoverable.
 */
export class UnsupportedOrganizerError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'UnsupportedOrganizerError';
    }
}
