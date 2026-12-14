import { NextResponse } from "next/server";

import { errorResponse, handleApiError } from "@/lib/api-errors";
import { authorizeGroomerRequest } from "@/lib/auth";
import {
  planUndoPreview,
  resolveUndoPreviewLocalState,
  type UndoPreviewDimension,
  type UndoPreviewRefusalReason,
} from "@/lib/groomer/undo-preview";
import { undoPreviewGitHub, undoPreviewStore } from "@/lib/groomer/undo-preview-store";
import { enforceRateLimit } from "@/lib/rate-limit";

/** The application key is an opaque token; only its shape is validated here. */
const APPLICATION_KEY_PATTERN = /^[A-Za-z0-9_-]+$/;
const MAX_APPLICATION_KEY_LENGTH = 128;

const REFUSAL_STATUS: Record<UndoPreviewRefusalReason, number> = {
  unknown_application: 404,
  not_undoable: 409,
  unsupported_mutation_class: 409,
  in_progress: 409,
  stale: 409,
  already_undone: 409,
  unavailable: 503,
};

function refusalResponse(
  applicationKey: string,
  application: { repoFullName: string; issueNumber: number } | null,
  reason: UndoPreviewRefusalReason,
  message: string,
  dimensions: UndoPreviewDimension[],
) {
  return NextResponse.json(
    {
      error: message,
      outcome: "refused",
      applicationKey,
      repoFullName: application?.repoFullName ?? null,
      issueNumber: application?.issueNumber ?? null,
      undoable: false,
      reason,
      message,
      dimensions,
    },
    { status: REFUSAL_STATUS[reason] },
  );
}

/**
 * Read-only preview of the undo of one applied groomer mutation (#1737).
 *
 * Answers what an undo would change, never changes anything: the route reads
 * the stored pre/post state, reads the live labels and lane, and reports the
 * inverse diff. It writes no row and makes no GitHub write.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ applicationKey: string }> },
) {
  const auth = await authorizeGroomerRequest(request);
  if (!auth.authorized) {
    return errorResponse(
      "Forbidden: this endpoint requires a maintainer token (DISPATCH_AGENT_TOKEN); worker tokens (DISPATCH_WORKER_TOKEN) are restricted",
      403,
    );
  }

  const limited = enforceRateLimit(`groomer/undo-preview:${auth.throttleKey}`, {
    limit: 30,
    windowMs: 60_000,
  });
  if (limited) return limited;

  const { applicationKey } = await params;
  if (!APPLICATION_KEY_PATTERN.test(applicationKey) || applicationKey.length > MAX_APPLICATION_KEY_LENGTH) {
    return errorResponse("Invalid application key", 400);
  }

  try {
    const application = await undoPreviewStore.findApplication(applicationKey);
    if (!application) {
      return refusalResponse(
        applicationKey,
        null,
        "unknown_application",
        "No grooming application found for that key",
        [],
      );
    }

    const runs = await undoPreviewStore.listLandingRuns(applicationKey);
    const snapshots = await undoPreviewStore.listSnapshots(applicationKey);

    // The stored rows decide most refusals on their own, so a preview that
    // cannot be planned never costs a live read.
    const local = resolveUndoPreviewLocalState({ application, runs, snapshots });
    if (local.refusal) {
      return refusalResponse(
        applicationKey,
        application,
        local.refusal.reason,
        local.refusal.message,
        [],
      );
    }

    const liveIssue = await undoPreviewStore.readIssue(application.issueId);
    const liveLabels = await undoPreviewGitHub.fetchLabels(
      application.repoFullName,
      application.issueNumber,
    );

    const preview = planUndoPreview({ application, runs, snapshots, liveLabels, liveIssue });

    if (!preview.undoable && preview.reason !== null) {
      return refusalResponse(
        applicationKey,
        application,
        preview.reason,
        preview.message ?? "the undo cannot be previewed",
        preview.dimensions,
      );
    }

    return NextResponse.json({
      applicationKey,
      repoFullName: application.repoFullName,
      issueNumber: application.issueNumber,
      undoable: preview.undoable,
      reason: preview.reason,
      message: preview.message,
      dimensions: preview.dimensions,
    });
  } catch (error) {
    return handleApiError("preview groomer undo", error);
  }
}
