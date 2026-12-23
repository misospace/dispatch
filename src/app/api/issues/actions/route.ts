import { NextResponse } from "next/server";
import { errorResponse, readJsonObjectBody } from "@/lib/api-errors";
import { prisma } from "@/lib/prisma";
import { updateIssueLabels } from "@/lib/github";
import { analyzeAssignmentConflict, buildNewLabels } from "@/lib/assignment-conflicts";
import { getLiveIssueLabels } from "@/lib/claim-gate";
import { supersedeOwnershipReleaseIntent } from "@/lib/ownership-reconciliation";
import { withIssueMutationGuard, type FencedRemoteWriteResult } from "@/lib/issue-mutation-guard";
import { AGENT_PREFIX, OWNER_PREFIX } from "@/types";
import { authorizeRequest, getAuthorizedActor, authErrorResponse } from "@/lib/auth";
import { enforceRateLimit } from "@/lib/rate-limit";
import {
  applyEscalationHandoffInvalidationPlan,
  EscalationHandoffInvalidationWriteError,
  planEscalationHandoffInvalidation,
  reconcileEscalationHandoffInvalidation,
  stampEscalationHandoffReportRevocation,
  type EscalationHandoffClient,
  type EscalationHandoffInvalidationPlan,
} from "@/lib/escalation-handoff";

// 30 requests / 10s: this route writes live GitHub labels, so bursts stay tight
// — the same ceiling the other agent-facing mutation routes use (status, claim).
const RATE_LIMIT = { limit: 30, windowMs: 10_000 };

type ActionPayload = {
  issueId?: string;
  repoFullName?: string;
  issueNumber?: number;
  action: "assign_agent" | "assign_owner";
  value: string;
  force_claim?: boolean;
};

export async function POST(request: Request) {
  const auth = await authorizeRequest(request);
  if (!auth.authorized) {
    return authErrorResponse(auth);
  }

  const limited = enforceRateLimit(`issues-actions:${auth.throttleKey}`, RATE_LIMIT);
  if (limited) return limited;

  const auditActor = getAuthorizedActor(auth, request);

  try {
    const parsed = await readJsonObjectBody(request);
    if ("error" in parsed) return parsed.error;
    const payload = parsed.body as ActionPayload;

    // Validate required fields
    if (!payload.action || payload.value == null) {
      return errorResponse("Missing required fields: action, value", 400);
    }

    if (payload.action !== "assign_agent" && payload.action !== "assign_owner") {
      return errorResponse(`Invalid action: ${payload.action}. Allowed: assign_agent, assign_owner`, 400);
    }

    if (typeof payload.value !== "string" || payload.value.length === 0) {
      return errorResponse("value must be a non-empty string", 400);
    }

    const { issueId, repoFullName, issueNumber } = payload;

    if (!issueId || !repoFullName || typeof issueNumber !== "number") {
      return errorResponse("Missing required fields: issueId, repoFullName, issueNumber", 400);
    }

    // Validate value format: must match agent/<name> or owner/<name>
    const expectedPrefix = payload.action === "assign_agent" ? AGENT_PREFIX : OWNER_PREFIX;
    if (!payload.value.startsWith(expectedPrefix)) {
      return errorResponse(`value must start with "${expectedPrefix}" (e.g. "${expectedPrefix}worker")`, 400);
    }

    try {
      // §8.7: the assign path is an intent-free writer, but when it coincides
      // with a pending reconciler release intent it must serialize on the
      // per-issue anchor rather than race the Phase-B delete — under the lock
      // a pending intent is superseded (assign_agent only; assign_owner does
      // not touch agent labels and must not cancel a pending release), then
      // the explicit assignment's own idempotent label write converges the
      // state. Busy means another claim-path writer holds the issue: 409.
      const guarded = await withIssueMutationGuard({ issueId, operation: "assign" }, async (_tx, { runFencedRemoteWrite }): Promise<{ complete: boolean; value: Response }> => {
      // Fetch current issue to get existing labels and state
      const issue = await prisma.issue.findUnique({ where: { id: issueId } });
      if (!issue) {
        return { complete: true, value: errorResponse(`Issue not found: ${issueId}`, 404) };
      }

      // Policy §1: agents may only claim open issues
      if (issue.state !== "open") {
        return { complete: true, value: errorResponse(`Cannot assign to closed issue (state: ${issue.state})`, 400) };
      }

      // #1037: the assignment decision must be made against the labels
      // GitHub currently has, not the Prisma cache — an assignment made
      // directly on GitHub is invisible in the cache until the next sync.
      // Fail closed if GitHub is unreachable: no label writes, no cache update.
      let liveLabels: string[];
      try {
        liveLabels = await getLiveIssueLabels(repoFullName, issueNumber);
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Unknown error";

        // Failed audit entry, consistent with the failure-audit style below
        try {
          await prisma.auditLog.create({
            data: {
              actor: auditActor,
              action: payload.action,
              repoFullName,
              issueNumber,
              issueId,
              beforeLabels: issue.labels,
              afterLabels: [],
              success: false,
              errorMessage: `Could not verify live GitHub labels: ${errorMessage}`,
            },
          });
        } catch {
          // Audit log failure should not mask the real error
        }

        return { complete: true, value: errorResponse(`Could not verify live GitHub labels: ${errorMessage}`, 503) };
      }

      const currentLabels = liveLabels;

      // #1918 review: the revocation and the label write are ONE unit. The
      // plan (read + decision) runs here, before any write lands; a plan
      // that cannot be made refuses the assignment with nothing written, and
      // the operator retries against the untouched hand-off. The revocation
      // itself is applied inside the fenced region below, on the region's
      // transaction client, so it commits atomically with the label PUT: a
      // failed PUT rolls the revocation back and a lost guard never applies
      // it, so a failed assignment cannot silently discard the hand-off.
      const refuseInvalidation = async (
        errorMessage: string,
      ): Promise<{ complete: boolean; value: Response }> => {
        try {
          await prisma.auditLog.create({
            data: {
              actor: auditActor,
              action: payload.action,
              repoFullName,
              issueNumber,
              issueId,
              beforeLabels: currentLabels,
              afterLabels: [],
              success: false,
              errorMessage,
            },
          });
        } catch {
          // Audit log failure should not mask the real error
        }
        return {
          complete: true,
          value: errorResponse(
            "Escalation hand-off invalidation failed; the assignment was not applied — retry shortly",
            409,
          ),
        };
      };
      let invalidationPlan: EscalationHandoffInvalidationPlan = { kind: "not-applicable" };
      if (payload.action === "assign_agent") {
        invalidationPlan = await planEscalationHandoffInvalidation(
          prisma as unknown as EscalationHandoffClient,
          {
            issueId,
            grantedAgentName: payload.value.slice(AGENT_PREFIX.length),
          },
        );
        if (invalidationPlan.kind === "failed") {
          return await refuseInvalidation(
            "Assignment refused: the escalation hand-off invalidation could not be read",
          );
        }
        // §8.7 exemption: a direct operator/pipeline agent assignment
        // supersedes a pending reconciler release intent (audited) rather
        // than racing its Phase-B delete — the explicit human/pipeline
        // choice converges the label state, the abandoned reconciler's
        // intent does not. (assign_owner does not touch agent labels, so
        // the gate below excludes it.)
        await supersedeOwnershipReleaseIntent({
          issueId,
          actor: auditActor,
          reason: "direct assign_agent assignment",
        });
      }

      // Analyze conflicts using the shared conflict resolution module
      const analysis = analyzeAssignmentConflict(currentLabels);

      // Build new label set using the shared module
      const newLabels = buildNewLabels(currentLabels, payload.action, payload.value);

      // #1254: the guard-loss path records a failure audit — the skipped
      // assignment must be visible, not silent — and answers with the route's
      // busy/conflict shape. Best-effort: a failing audit write must not mask
      // the 409.
      const guardLost = async (): Promise<{ complete: boolean; value: Response }> => {
        try {
          await prisma.auditLog.create({
            data: {
              actor: auditActor,
              action: payload.action,
              repoFullName,
              issueNumber,
              issueId,
              beforeLabels: currentLabels,
              afterLabels: [],
              success: false,
              errorMessage: "Assignment was superseded by an operator override before the remote label write",
            },
          });
        } catch {
          // Audit log failure should not mask the real error
        }
        return { complete: true, value: errorResponse("Assignment was superseded by an operator override", 409) };
      };

      // #1254: the remote label write runs inside the FENCED write for EVERY
      // action, not only `assign_agent`. `updateIssueLabels` is a FULL-label-
      // set PUT (it replaces ALL labels), so the set it writes is a snapshot
      // taken before the write: a stale snapshot strips every label another
      // writer added in the meantime — including the `agent/*` label a
      // maintainer force-claim owns. The fence makes the guard check and the
      // write ONE step (the guard row's lock is held across the write), so
      // when the guard is already gone or re-owned the forge function is
      // NEVER called and the route answers with its busy/conflict shape.
      // (This says nothing about GitHub's own lack of a label CAS: the fence
      // closes the "the guard was stolen under me" hole, not the "another
      // writer changed the labels concurrently" one.)
      //
      // #1918 review: the planned hand-off revocation rides in the SAME
      // region, before the PUT, on the region's transaction client — the
      // revocation and the label write commit together or roll back together.
      let written: FencedRemoteWriteResult<boolean>;
      try {
        written = await runFencedRemoteWrite(async (tx) => {
          if (invalidationPlan.kind === "revoke") {
            const applied = await applyEscalationHandoffInvalidationPlan(
              tx as unknown as EscalationHandoffClient,
              invalidationPlan,
            );
            if (applied !== "revoked") throw new EscalationHandoffInvalidationWriteError();
          }
          // Update GitHub labels atomically via updateIssueLabels (replaces all)
          await updateIssueLabels(repoFullName, issueNumber, newLabels);
          return true;
        });
      } catch (error) {
        // The typed refusal rolled back cleanly: the region aborted before
        // the PUT, so nothing landed — refuse the assignment.
        if (error instanceof EscalationHandoffInvalidationWriteError) {
          return await refuseInvalidation(
            "Assignment refused: the escalation hand-off invalidation could not be recorded inside the fenced write",
          );
        }
        // #1918 review: any other region failure is AMBIGUOUS — the PUT may
        // have landed server-side before a GitHub error or a failed COMMIT
        // rolled the revocation back. Reconcile against the live labels:
        // when the assigned label is live, record the revocation durably so
        // a keyed report replay cannot reinstall the old destination over
        // the assignment.
        await reconcileEscalationHandoffInvalidation(
          prisma as unknown as EscalationHandoffClient,
          invalidationPlan,
          () => getLiveIssueLabels(repoFullName, issueNumber),
          payload.value,
        );
        throw error;
      }
      if (written.status === "guard-lost") {
        return await guardLost();
      }
      if (invalidationPlan.kind === "revoke") {
        // Best-effort fast-path stamp for the report retry; the revoked row
        // is authoritative either way.
        await stampEscalationHandoffReportRevocation(
          prisma as unknown as EscalationHandoffClient,
          invalidationPlan.row,
        );
      }

      // Update local cache
      await prisma.issue.update({
        where: { id: issueId },
        data: { labels: newLabels, lastSyncedAt: new Date() },
      });

      // Build audit log notes with conflict analysis and force_claim acknowledgment
      const auditNotesParts: string[] = [];
      if (analysis.hasAgentConflict || analysis.hasOwnerConflict) {
        auditNotesParts.push(
          `conflict: agent=${analysis.hasAgentConflict}, owner=${analysis.hasOwnerConflict}`,
        );
        if (analysis.existingAgents.length > 0) {
          auditNotesParts.push(`existingAgents=[${analysis.existingAgents.join(", ")}]`);
        }
        if (analysis.existingOwners.length > 0) {
          auditNotesParts.push(`existingOwners=[${analysis.existingOwners.join(", ")}]`);
        }
      }
      // Acknowledge force_claim flag in audit trail (policy §4)
      if (payload.force_claim === true) {
        auditNotesParts.push("force_claim=true (accepted per policy §4, no additional blocking applied)");
      }

      await prisma.auditLog.create({
        data: {
          actor: auditActor,
          action: payload.action,
          repoFullName,
          issueNumber,
          issueId,
          beforeLabels: currentLabels,
          afterLabels: newLabels,
          success: true,
          notes: auditNotesParts.length > 0 ? auditNotesParts.join(" | ") : undefined,
        },
      });

      return { complete: true, value: NextResponse.json({ success: true, labels: newLabels }) };
      });

      if (guarded.status === "busy") {
        return errorResponse("Issue mutation is in progress; retry shortly", 409);
      }
      return guarded.value;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : "Unknown error";

      // Write audit log even on failure
      try {
        const issue = await prisma.issue.findUnique({ where: { id: issueId } });
        const beforeLabels = issue?.labels ?? [];

        await prisma.auditLog.create({
          data: {
            actor: auditActor,
            action: payload.action,
            repoFullName: repoFullName!,
            issueNumber: issueNumber!,
            issueId,
            beforeLabels,
            afterLabels: [],
            success: false,
            errorMessage,
          },
        });
      } catch {
        // Audit log failure should not mask the real error
      }

      return errorResponse(errorMessage, 500);
    }
  } catch (error) {
    console.error("Assign agent/owner action failed:", error);
    return errorResponse("Failed to process action", 500);
  }
}
