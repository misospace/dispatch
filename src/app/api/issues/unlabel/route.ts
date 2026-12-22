import { NextResponse } from "next/server";
import { errorResponse, readJsonObjectBody } from "@/lib/api-errors";
import { prisma } from "@/lib/prisma";
import { authorizeRequest, getAuthorizedActor, authErrorResponse } from "@/lib/auth";
import { removeIssueLabel } from "@/lib/github-issues";
import { enforceRateLimit } from "@/lib/rate-limit";
import { AGENT_PREFIX } from "@/types";
import {
  invalidateEscalationHandoffOnAssignmentChange,
  type EscalationHandoffClient,
} from "@/lib/escalation-handoff";

const RATE_LIMIT = { limit: 30, windowMs: 10_000 };

/**
 * POST /api/issues/unlabel
 *
 * Removes a label from an issue on GitHub and in the local cache.
 *
 * Payload (matches bridge/claim.py remove_label):
 *   { issueId, repoFullName, issueNumber, label }
 *
 * - Removing a label that is not present is idempotent (removeIssueLabel
 *   tolerates a 404 from the GitHub API for missing labels).
 * - An unknown issue returns 404 naming the issue.
 */
export async function POST(request: Request) {
  const auth = await authorizeRequest(request);
  if (!auth.authorized) {
    return authErrorResponse(auth);
  }

  const limited = enforceRateLimit(`unlabel:${auth.throttleKey}`, RATE_LIMIT);
  if (limited) return limited;

  try {
    const parsed = await readJsonObjectBody(request);
    if ("error" in parsed) return parsed.error;
    const { issueId, repoFullName, issueNumber, label, agentName, actor } =
      parsed.body;

    if (
      !issueId ||
      !repoFullName ||
      typeof issueNumber !== "number" ||
      typeof label !== "string" ||
      !label.trim()
    ) {
      return errorResponse(
        "Missing required fields: issueId, repoFullName, issueNumber, label",
        400,
      );
    }

    const labelName = label.trim();

    const actorName = getAuthorizedActor(
      auth,
      request,
      (actor as string | undefined) ?? (agentName as string | undefined),
    );

    const issue = await prisma.issue.findUnique({
      where: { id: issueId as string },
      include: { repository: true },
    });

    if (!issue) {
      return errorResponse(
        `Issue not found in local cache: ${repoFullName}#${issueNumber} (issueId: ${issueId})`,
        404,
      );
    }

    const effectiveRepo = (issue.repository?.fullName ?? repoFullName) as string;
    const effectiveNumber = issue.number;

    // removeIssueLabel tolerates a 404 (label not present), so this is
    // idempotent.
    await removeIssueLabel(effectiveRepo, effectiveNumber, labelName);
    const labelsToSet = issue.labels.filter((l) => l !== labelName);

    await prisma.issue.update({
      where: { id: issueId as string },
      data: { labels: labelsToSet, lastSyncedAt: new Date() },
    });

    // #1918 review: removing an `agent/*` label IS an assignment change, so
    // it ends the escalation hand-off it was not authorized for: the brief is
    // no longer owed to the identity that lost the issue, and the transfer
    // must not reinstall the label over this removal. The dedicated
    // assignment endpoints record the same change; this generic label route
    // has to as well, or a removal through it leaves every later poll
    // offering the old brief as actionable.
    if (labelName.startsWith(AGENT_PREFIX)) {
      await invalidateEscalationHandoffOnAssignmentChange(
        prisma as unknown as EscalationHandoffClient,
        {
          issueId: issueId as string,
          removedAgentNames: [labelName.slice(AGENT_PREFIX.length)],
        },
      );
    }

    await prisma.auditLog.create({
      data: {
        actor: actorName,
        action: "remove_label",
        repoFullName: effectiveRepo,
        issueNumber: effectiveNumber,
        issueId: issueId as string,
        beforeLabels: issue.labels,
        afterLabels: labelsToSet,
        success: true,
      },
    });

    return NextResponse.json({
      success: true,
      label: labelName,
      labels: labelsToSet,
    });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : "Unknown error";
    console.error("Remove issue label failed:", error);
    return errorResponse(errorMessage, 500);
  }
}