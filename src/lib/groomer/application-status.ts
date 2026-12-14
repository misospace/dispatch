/**
 * `GroomingApplication.status` values that a reader outside the applier must
 * recognize.
 *
 * Dependency-free on purpose (#1739 review): the operator run view is imported
 * by a client component, so it cannot import the applier (which pulls the
 * Prisma client and the forge helpers into the browser bundle) just to compare
 * a status string. The applier and the undo service re-export this constant.
 */

/**
 * The application status a completed undo leaves behind (dispatch#1738): the
 * mutation is reversed, so the row must not claim it is in effect. A later
 * same-key application re-applies the mutation instead of taking the replay
 * path (which skips every write because the key was "already applied").
 */
export const UNDONE_APPLICATION_STATUS = "undone";
