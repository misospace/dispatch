import { NextResponse } from "next/server";
import { errorResponse, readJsonObjectBody } from "@/lib/api-errors";
import { prisma } from "@/lib/prisma";
import { authorizeRequest, getAuthorizedActor, authErrorResponse } from "@/lib/auth";
import { addIssueLabel, removeIssueLabel } from "@/lib/github-issues";
import { enforceRateLimit } from "@/lib/rate-limit";
import { withIssueMutationGuard } from "@/lib/issue-mutation-guard";
import { AGENT_PREFIX } from "@/types";
import {
  invalidateEscalationHandoffOnAssignmentChange,
  type EscalationHandoffClient,
} from "@/lib/escalation-handoff";

const RATE_LIMIT = { limit: 30, windowMs: 10_000 };

/**
 * POST /api/issues/label
 *
 * Applies (or, with `action: "remove"`, clears) a single label on an issue,
 * on GitHub and in the local cache.
 *
 * Payload (matches bridge/claim.py add_label / remove_label):
 *   { issueId, repoFullName, issueNumber, label, action?: "add" | "remove" }
 *
 * - Adding a label that is already present succeeds (idempotent — the bridge
 *   retries parks on later ticks).
 * - A label that does not exist in the repo is created by the GitHub API
 *   (POST /issues/{n}/labels auto-creates missing labels).
 * - An unknown issue returns 404 naming the issue.
 */
export async function POST(request: Request) {
  const auth = await authorizeRequest(request);
  if (!auth.authorized) return authErrorResponse(auth);

  const limited = enforceRateLimit(`label:${auth.throttleKey}`, RATE_LIMIT);
  if (limited) return limited;

  try {
    const parsed = await readJsonObjectBody(request);
    if ("error" in parsed) return parsed.error;
    const { issueId, repoFullName, issueNumber, label, action, agentName, actor } = parsed.body;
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

    const op = action === "remove" ? "remove" : "add";
    const labelName = label.trim();

    // Guard (#916): an external emitter used to auto-create a fresh
    // blocked/infra-attempt/<N> / blocked/infra-model/<name> label per failed
    // GHA attempt, accumulating ~95 dead labels. The GitHub API auto-creates
    // missing labels on add, so reject that shape here before it can be
    // created. The blocked/infra umbrella is allowed, and removal is always
    // allowed so existing drift can still be cleaned up.
    if (op === "add" && /^blocked\/infra-(attempt|model)\//.test(labelName)) {
      return errorResponse(
        `Label "${labelName}" is not allowed: per-attempt/per-model infra labels are unmanaged drift. Use the "blocked/infra" umbrella label instead.`,
        400,
      );
    }

    const actorName = getAuthorizedActor(
      auth,
      request,
      (actor as string | undefined) ?? (agentName as string | undefined),
    );
    const guarded = await withIssueMutationGuard(
      { issueId: issueId as string, operation: "label" },
      async (_tx, { runFencedRemoteWrite }): Promise<{ complete: boolean; value: Response }> => {
        const issue = await prisma.issue.findUnique({
          where: { id: issueId as string },
          include: { repository: true },
        });
        if (!issue) {
          return {
            complete: true,
            value: errorResponse(
              `Issue not found in local cache: ${repoFullName}#${issueNumber} (issueId: ${issueId})`,
              404,
            ),
          };
        }
        const effectiveRepo = (issue.repository?.fullName ?? repoFullName) as string;
        const effectiveNumber = issue.number;
        let labelsToSet: string[];
        if (op === "add") {
          if (issue.labels.includes(labelName)) {
            labelsToSet = issue.labels;
          } else {
            const written = await runFencedRemoteWrite(async () => {
              await addIssueLabel(effectiveRepo, effectiveNumber, labelName);
              return true;
            });
            if (written.status === "guard-lost") {
              return { complete: true, value: errorResponse("Issue mutation was superseded; retry shortly", 409) };
            }
            labelsToSet = [...issue.labels, labelName];
          }
        } else {
          const written = await runFencedRemoteWrite(async () => {
            await removeIssueLabel(effectiveRepo, effectiveNumber, labelName);
            return true;
          });
          if (written.status === "guard-lost") {
            return { complete: true, value: errorResponse("Issue mutation was superseded; retry shortly", 409) };
          }
          labelsToSet = issue.labels.filter((entry) => entry !== labelName);
        }

        await prisma.issue.update({
          where: { id: issueId as string },
          data: { labels: labelsToSet, lastSyncedAt: new Date() },
        });
        if (op === "remove" && labelName.startsWith(AGENT_PREFIX)) {
          await invalidateEscalationHandoffOnAssignmentChange(
            prisma as unknown as EscalationHandoffClient,
            { issueId: issueId as string, removedAgentNames: [labelName.slice(AGENT_PREFIX.length)] },
          );
        }
        await prisma.auditLog.create({
          data: {
            actor: actorName,
            action: op === "add" ? "add_label" : "remove_label",
            repoFullName: effectiveRepo,
            issueNumber: effectiveNumber,
            issueId: issueId as string,
            beforeLabels: issue.labels,
            afterLabels: labelsToSet,
            success: true,
          },
        });
        return {
          complete: true,
          value: NextResponse.json({ success: true, action: op, label: labelName, labels: labelsToSet }),
        };
      },
    );
    if (guarded.status === "busy") return errorResponse("Issue mutation is in progress; retry shortly", 409);
    return guarded.value;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : "Unknown error";
    console.error("Set issue label failed:", error);
    return errorResponse(errorMessage, 500);
  }
}
