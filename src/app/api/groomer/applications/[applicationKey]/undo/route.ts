import { NextResponse } from "next/server";
import { errorResponse } from "@/lib/api-errors";
import { authorizeRequest, authErrorResponse } from "@/lib/auth";
import { enforceRateLimit } from "@/lib/rate-limit";
import { undoGroomingApplication, type UndoRefusalReason } from "@/lib/groomer/undo";
import { undoApplicationStore, undoGitHub, undoMutationGuard, undoStore } from "@/lib/groomer/undo-store";

const RATE_LIMIT = { limit: 10, windowMs: 60_000 };
const APPLICATION_KEY_PATTERN = /^[A-Za-z0-9_-]+$/;
const MAX_APPLICATION_KEY_LENGTH = 128;
const MAX_NOTE_LENGTH = 500;

const REFUSAL_STATUS: Record<UndoRefusalReason, number> = {
  unknown_application: 404,
  issue_missing: 404,
  busy: 409,
  issue_claimed: 409,
  no_inverse: 409,
  unsupported_mutation_class: 409,
  drift: 409,
  labels_unavailable: 503,
};

function isValidApplicationKey(applicationKey: string): boolean {
  return (
    applicationKey.length > 0 &&
    applicationKey.length <= MAX_APPLICATION_KEY_LENGTH &&
    APPLICATION_KEY_PATTERN.test(applicationKey)
  );
}

/** The operator note is optional and advisory: an unreadable body is not a refusal. */
async function readNote(request: Request): Promise<string | undefined> {
  let parsed: unknown;
  try {
    parsed = await request.json();
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const note = (parsed as Record<string, unknown>).note;
  if (typeof note !== "string") return undefined;
  const trimmed = note.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, MAX_NOTE_LENGTH);
}

export async function POST(
  request: Request,
  context: { params: Promise<{ applicationKey: string }> },
) {
  try {
    // Standard maintainer authorization only (#1738 review): this is an
    // operator endpoint, not a scheduler operation, so the dedicated
    // groomer credential (DISPATCH_GROOMER_TOKEN) is not accepted here even
    // though the groomer routes take it. A worker token is refused 403 by the
    // tier table, an anonymous caller 401.
    const auth = await authorizeRequest(request);
    if (!auth.authorized) return authErrorResponse(auth);

    const limited = enforceRateLimit(`groomer/undo:${auth.throttleKey}`, RATE_LIMIT);
    if (limited) return limited;

    const { applicationKey } = await context.params;
    if (!isValidApplicationKey(applicationKey)) return errorResponse("Invalid application key", 400);

    const note = await readNote(request);

    const result = await undoGroomingApplication(
      {
        store: undoStore,
        github: undoGitHub,
        applicationStore: undoApplicationStore,
        mutationGuard: undoMutationGuard,
      },
      { applicationKey, actor: auth.actor, note },
    );

    if (result.status === "refused") {
      // Same identity fields the undo-preview refusal carries (#1738 review),
      // so an operator can see which application was refused without a lookup.
      return NextResponse.json(
        {
          error: result.message,
          outcome: "refused",
          reason: result.reason,
          applicationKey,
          repoFullName: result.application?.repoFullName ?? null,
          issueNumber: result.application?.issueNumber ?? null,
        },
        { status: REFUSAL_STATUS[result.reason] },
      );
    }

    const body = {
      applicationKey: result.applicationKey,
      outcome: result.outcome,
      repoFullName: result.repoFullName,
      issueNumber: result.issueNumber,
      steps: result.steps,
      auditLogId: result.auditLogId,
    };
    if (result.outcome === "complete" || result.outcome === "already_undone") {
      return NextResponse.json(body);
    }
    // #1738 review: a partial undo landed part of the inverse, so it is not a
    // transient server failure to retry blindly — it is the same "current state
    // prevents completion" class as the refusal table. The steps list says what
    // landed; a retry recomputes from the live state and converges or drifts to
    // a refusal, never compounding. Only a nothing-landed failure stays 500.
    if (result.outcome === "partial") {
      return NextResponse.json({ error: "Undo partially applied", ...body }, { status: 409 });
    }
    return NextResponse.json({ error: "Undo did not complete", ...body }, { status: 500 });
  } catch (error) {
    console.error("Failed to undo groomer application:", error);
    return errorResponse("Failed to undo groomer application", 500);
  }
}
