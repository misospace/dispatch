import { NextResponse } from "next/server";
import { errorResponse, readJsonObjectBody } from "@/lib/api-errors";
import { prisma } from "@/lib/prisma";
import { addIssueLabel, removeIssueLabel } from "@/lib/github";
import { analyzeAssignmentConflict, buildNewLabels } from "@/lib/assignment-conflicts";
import { getLiveIssueLabels } from "@/lib/claim-gate";
import { AGENT_PREFIX } from "@/types";
import { authorizeRequest, authErrorResponse, getAuthorizedActor } from "@/lib/auth";
import { enforceWorkerAgentScope } from "@/lib/worker-identity";
import { upsertLease, findActiveLeasesForIssue, releaseExpiredLeases } from "@/lib/lease";
import { findAndReleaseStaleAgentWorkForIssue } from "@/lib/agent-work";
import { transitionIssueStatus } from "@/lib/issue-status";
import { recordClaimEvent } from "@/lib/issue-lifecycle";
import { enforceRateLimit } from "@/lib/rate-limit";
import { withIssueMutationGuard, type FencedRemoteWriteResult } from "@/lib/issue-mutation-guard";
import { supersedeOwnershipReleaseIntent } from "@/lib/ownership-reconciliation";
import { clearNoPrConclusionPark, getLiveNoPrConclusion, getNoPrConclusionMode } from "@/lib/no-pr-conclusion";
import { clearBlockedExternalPark, getBlockedExternalParkMode, getLiveBlockedExternalPark } from "@/lib/blocked-external-park";
import {
  applyEscalationHandoffInvalidationPlan,
  EscalationHandoffInvalidationWriteError,
  hasValidEscalationHandoffVersion,
  isEscalationHandoffClaimAcknowledged,
  markEscalationHandoffConsumed,
  planEscalationHandoffInvalidation,
  readEscalationHandoff,
  reconcileEscalationHandoffInvalidation,
  stampEscalationHandoffReportRevocation,
  type EscalationHandoffClient,
  type EscalationHandoffInvalidationPlan,
  type EscalationHandoffRow,
} from "@/lib/escalation-handoff";
import { isIssueExcludedByLabels } from "@/lib/issue-filters";
import { parseExcludedLabels } from "@/lib/config";
import { parseEscalationBrief, type EscalationBrief } from "@/lib/escalation-outcome";

const IN_PROGRESS_STATUS = "status/in-progress";
const RATE_LIMIT = { limit: 30, windowMs: 10_000 };

export async function POST(request: Request) {
  const auth = await authorizeRequest(request);
  if (!auth.authorized) {
    return authErrorResponse(auth);
  }

  const limited = enforceRateLimit(`claim:${auth.throttleKey}`, RATE_LIMIT);
  if (limited) return limited;

  try {
    const parsed = await readJsonObjectBody(request);
    if ("error" in parsed) return parsed.error;

    const { issueId, repoFullName: bodyRepoFullName, issueNumber: bodyIssueNumber, agentName: rawAgentName, force } = parsed.body;

    // #1412: normalize the operator-supplied agent name before it is written
    // anywhere. `Lease.agentName`, `AgentWork.agentName`, the claim lifecycle
    // event and the `agent/*` label all store the agent's canonical name, and
    // every later name-keyed consumer — `releaseLeaseByAgentAndIssue`,
    // `releaseAllLeasesByAgent`, `releaseAgentWorkByAgentAndIssue`, the
    // agent-work queue and the operator release path — looks rows up under
    // that canonical form. A padded value used to be stored verbatim, so
    // those consumers missed the rows a padded claim created. Trimming here,
    // before the write-side consumers run, keeps the stored form canonical by
    // construction — matching the operator release (#1402) and reassign
    // (#1406) paths and the worker parsers in `src/lib/agent-work.ts`. A
    // whitespace-only value is absent, like those paths.
    const agentName = typeof rawAgentName === "string" ? rawAgentName.trim() : null;

    // Validate required fields
    if (!issueId || !bodyRepoFullName || typeof bodyIssueNumber !== "number" || !agentName) {
      return errorResponse("Missing required fields: issueId, repoFullName, issueNumber, agentName", 400);
    }

    // A bound worker credential may only claim for its own agent; an unbound
    // legacy worker token is refused here (#1129).
    const scopeError = await enforceWorkerAgentScope(auth, agentName);
    if (scopeError) return scopeError;

    let escalationBrief: EscalationBrief | null = null;
    const rawEscalationBrief = parsed.body.escalationBrief;
    if (rawEscalationBrief !== undefined && rawEscalationBrief !== null) {
      const parsedBrief = parseEscalationBrief(rawEscalationBrief);
      if (!parsedBrief.ok) return errorResponse(parsedBrief.reason, 400);
      escalationBrief = parsedBrief.brief;
    }

    // The audit actor is the immutable token-derived identity for a bound
    // worker; operators/maintainers keep the body-supplied agent name.
    const actor = getAuthorizedActor(auth, request, agentName);

    // Worker tokens may only claim normally: force-claiming over another
    // agent's lease/assignment requires a maintainer token (#1111).
    if (force === true && auth.type === "bearer" && auth.tier === "worker") {
      try {
        await prisma.auditLog.create({
          data: {
            actor,
            action: "claim_issue",
            repoFullName: bodyRepoFullName as string,
            issueNumber: bodyIssueNumber as number,
            issueId: issueId as string,
            beforeLabels: [],
            afterLabels: [],
            success: false,
            errorMessage: "Force claim requires a maintainer token",
          },
        });
      } catch {
        // Audit log failure should not mask the 403
      }
      return errorResponse("Force claim requires a maintainer token", 403);
    }

    // Maintainer force-claims may take over a guard left `executing` by a
    // crashed process — the deliberate operator decision the fail-closed
    // guard posture defers to (#1254). Automation never overrides.
    const guarded = await withIssueMutationGuard({ issueId: issueId as string, operation: "claim", agentName, override: force === true }, async (_tx, { resuming, runFencedRemoteWrite }) => {
    let remoteStarted = false;
    let observedEscalationHandoff: EscalationHandoffRow | null = null;
    const value = await (async (): Promise<Response> => {
    // Fetch the issue from the local database to check its state and current labels
    const issue = await prisma.issue.findUnique({
      where: { id: issueId as string },
      include: { repository: true },
    });

    if (!issue) {
      return errorResponse("Issue not found in local cache", 404);
    }

    // Cross-issue identity invariant (#1129 review): derive the canonical
    // GitHub repo and issue number from the loaded DB record rather than
    // trusting the body. A bound worker passing `issueId` of A and
    // `repoFullName`/`issueNumber` of B (or any other cross-reference) must
    // not be able to mutate B on GitHub while claiming A locally — the
    // subsequent GitHub label writes and the audit row both flow through
    // the canonical values. Reject any mismatch before any write so a
    // happy-path worker cannot be steered onto a foreign issue.
    const repoFullName = issue.repository.fullName;
    const issueNumber = issue.number;
    if (
      bodyRepoFullName !== repoFullName ||
      bodyIssueNumber !== issueNumber
    ) {
      return errorResponse(
        `issueId does not match repoFullName/issueNumber; expected ${repoFullName}#${issueNumber}`,
        400,
      );
    }

    // Refuse closed issues (cached state is fine for this check)
    if (issue.state === "closed") {
      return errorResponse("Cannot claim a closed issue", 400);
    }

    // #1604: every reader hides issues whose cached labels match
    // DISPATCH_EXCLUDED_LABELS; a claim by issue id is the last door. The
    // sync keeps such a row while dependent work blocks its prune, so the
    // claim itself must refuse it, with the same predicate the sync prune
    // and the queue filter use. Force does not exempt it: the excluded set
    // is an operator visibility opt-out, not a claim conflict to override —
    // work the issue after removing it from the set, like the readers do.
    if (isIssueExcludedByLabels(issue.labels, parseExcludedLabels(process.env.DISPATCH_EXCLUDED_LABELS))) {
      return errorResponse("Issue labels match DISPATCH_EXCLUDED_LABELS; the issue is not claimable", 400);
    }

    // #1506: a live terminal no-PR conclusion is the durable stop against
    // re-offering concluded work. In enforce mode it holds every non-force
    // claim (a stale or absent park has no effect — the queue filter is the
    // first line, this is the enforcement), and the maintainer force-claim
    // is the sole deliberate override: like the §8.7 intent barrier below it
    // is superseded (audited), not raced. The override discharges the park
    // only after its own claim commit.
    if (getNoPrConclusionMode() === "enforce" && force !== true) {
      const park = await getLiveNoPrConclusion({ id: issue.id, title: issue.title, body: issue.body });
      if (park) {
        return errorResponse(
          `Issue is parked by ${park.agentName}'s terminal no-PR conclusion (${park.outcome}); an operator can clear it with DELETE /api/issues/${issue.id}/no-pr-conclusion or by setting the issue's status`,
          409,
        );
      }
    }

    // #1562: a live repeated-blocked-settlement park is the same class of
    // durable stop — the same enforce-mode 409 and the same sole override.
    // A stale or below-threshold row (a mid-accumulation counter) has no
    // effect here; the queue filter is the first line, this is the
    // enforcement.
    if (getBlockedExternalParkMode() === "enforce" && force !== true) {
      const blockedPark = await getLiveBlockedExternalPark({ id: issue.id, title: issue.title, body: issue.body });
      if (blockedPark) {
        return errorResponse(
          `Issue is parked after ${blockedPark.consecutiveCount} consecutive blocked settlements (${blockedPark.outcome} by ${blockedPark.agentName}); an operator can clear it with DELETE /api/issues/${issue.id}/blocked-external or by setting the issue's status`,
          409,
        );
      }
    }

    // §8.7 Claim side: a pending reconciler release intent holds ANY claim on
    // this issue with a retryable 409 until the Phase C settle lifts the
    // barrier — a claim that slips in behind an in-flight release could have
    // its fresh label deleted by the release's Phase B. The maintainer
    // force-claim is the one deliberate exemption: under the anchor it
    // supersedes the intent (audited) rather than racing it, and its own
    // idempotent label writes converge the state (docs/ownership-reconciliation.md).
    const pendingReleaseIntent = await prisma.ownershipReleaseIntent.findFirst({
      where: { issueId: issueId as string, phase: "pending" },
    });
    if (pendingReleaseIntent) {
      if (force === true) {
        await supersedeOwnershipReleaseIntent({
          issueId: issueId as string,
          actor,
          reason: "maintainer force-claim superseded the pending reconciler release intent",
        });
      } else {
        return errorResponse(
          "Ownership release is pending on this issue; retry shortly",
          409,
        );
      }
    }

    // #1037: the claim decision must be made against the labels GitHub
    // currently has, not the Prisma cache — a claim made directly on GitHub
    // is invisible in the cache until the next sync. Fail closed if GitHub
    // is unreachable: no label writes, no cache update, no lease.
    let liveLabels: string[];
    try {
      liveLabels = await getLiveIssueLabels(repoFullName, issueNumber);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : "Unknown error";

      // Failed audit entry, consistent with the failure-audit style below
      try {
        await prisma.auditLog.create({
          data: {
            actor,
            action: "claim_issue",
            repoFullName,
            issueNumber,
            issueId: issueId as string,
            beforeLabels: issue.labels,
            afterLabels: [],
            success: false,
            errorMessage: `Could not verify live GitHub labels: ${errorMessage}`,
          },
        });
      } catch {
        // Audit log failure should not mask the real error
      }

      return errorResponse(`Could not verify live GitHub labels: ${errorMessage}`, 503);
    }

    // Refuse human holds (live labels are authoritative), including on a retry
    // after GitHub succeeded but the local mirror failed.
    if (liveLabels.includes("status/blocked")) {
      return errorResponse("Cannot claim a blocked issue", 400);
    }
    if (liveLabels.includes("status/done")) {
      return errorResponse("Cannot claim a done issue", 400);
    }

    try {
      observedEscalationHandoff = await readEscalationHandoff(
        prisma as unknown as EscalationHandoffClient,
        issueId as string,
      );
      const handoff = observedEscalationHandoff;
      if (handoff && handoff.consumedAt == null && handoff.state !== "revoked") {
        if (
          !hasValidEscalationHandoffVersion(handoff) ||
          (handoff.state !== "pending" && handoff.state !== "applied")
        ) {
          return errorResponse("Escalation hand-off state could not be verified; retry shortly", 409);
        }
        if (handoff.identity === agentName) {
          if (handoff.state === "pending") {
            return errorResponse("Escalation transfer is still recovering; retry shortly", 409);
          }
          if (!isEscalationHandoffClaimAcknowledged(handoff, agentName, escalationBrief)) {
            return errorResponse(
              "Escalation brief acknowledgment required; claim again with the exact escalationBrief from the task",
              409,
            );
          }
        }
      }
    } catch (error) {
      if ((error as { code?: string })?.code !== "P2021") throw error;
      observedEscalationHandoff = null;
    }

    const alreadyOwned = liveLabels.includes(`${AGENT_PREFIX}${agentName}`);
    const hasOtherOwner = liveLabels.some((label) => label.startsWith(AGENT_PREFIX) && label !== `${AGENT_PREFIX}${agentName}`);
    if (resuming && (!alreadyOwned || hasOtherOwner)) {
      return errorResponse("Cannot resume claim because live issue ownership changed", 409);
    }

    // Check for active leases from OTHER agents — refuse unless force=true
    const activeLeases = await findActiveLeasesForIssue(issueId as string);
    const otherAgentLeases = activeLeases.filter((l) => l.agentName !== agentName);

    if (otherAgentLeases.length > 0 && force !== true) {
      return errorResponse(`Issue is actively leased to ${otherAgentLeases[0].agentName}. Use force=true to override.`, 409);
    }

    // Always clean up expired leases (stale recovery). #1417: cleanup
    // TOMBSTONES the expired rows (system-stamped `disposition: "expired"`)
    // instead of deleting them, so the claim's liveness evidence survives for
    // the ownership reconciler instead of stranding the issue forever.
    const expiredCount = await releaseExpiredLeases(issueId as string);
    if (expiredCount > 0) {
      console.warn(`Tombstoned ${expiredCount} expired lease(s) for issue #${issueNumber}`);
    }

    // Clean up stale AgentWork records (no matching active Lease).
    //
    // #1390: the cleanup ABORTS (throws) when its post-consume verification
    // sees a protecting lease for a row it had consumed — a live agent resumed
    // mid-cleanup and the transaction rolled everything back. That failure is
    // converted to a retryable 503 HERE, inside the guarded callback and
    // before `remoteStarted`, rather than allowed to escape: an escaped throw
    // demotes the claim guard to `executing: false` (the guard catch does not
    // delete for operation "claim"), and a demoted claim guard wedges every
    // other-agent claim, force-claim (the override only clears `executing`
    // guards), and lease/ownership writer on the issue with no
    // operator-visible clear — the #1361/#1367 wedge class. Returning here
    // makes the callback complete normally, which releases the guard; the
    // claimer simply retries.
    let staleWorkCount: number;
    try {
      staleWorkCount = await findAndReleaseStaleAgentWorkForIssue(prisma, issueId as string, repoFullName);
    } catch (error) {
      const cleanupError = error instanceof Error ? error.message : "Unknown error";
      console.error(`Stale AgentWork cleanup failed for issue #${issueNumber}:`, cleanupError);
      try {
        await prisma.auditLog.create({
          data: {
            actor,
            action: "claim_issue",
            repoFullName,
            issueNumber,
            issueId: issueId as string,
            beforeLabels: liveLabels,
            afterLabels: [],
            success: false,
            errorMessage: `Stale AgentWork cleanup failed before the claim was taken: ${cleanupError}`,
          },
        });
      } catch {
        // Audit log failure should not mask the 503
      }
      return errorResponse(`Stale-work cleanup failed; retry the claim: ${cleanupError}`, 503);
    }
    if (staleWorkCount > 0) {
      console.warn(`Released ${staleWorkCount} stale AgentWork record(s) for issue #${issueNumber}`);
    }

    // Analyze assignment conflicts using the shared conflict resolution module,
    // against the live GitHub labels (authoritative base — #1037).
    // Passing this agent's own label makes a re-claim idempotent: an issue still
    // carrying agent/<this agent> is ours to take, not a conflict to 409 on.
    const analysis = analyzeAssignmentConflict(liveLabels, `${AGENT_PREFIX}${agentName}`);

    // #1254: the shared supersede tripwire for the pre-write re-checks. When a
    // maintainer force-claim has taken this holder's guard away, the callback
    // must not commit remote ownership writes: it deletes the lease receipt it
    // MINTED, records a failure audit, then 409s. No GitHub label is written
    // — the override's own claim converges the state. The invalidation-refusal
    // path below reuses the same minted-receipt drop.
    type LeaseReceipt = {
      lease?: { id: string; claimToken?: string | null; renewedAt?: Date | null };
      mintedToken?: boolean;
    };
    // Mint-based rule: the row is deleted ONLY when THIS attempt minted the
    // receipt (`upsertLease` reports `mintedToken`). A plain renewal merely
    // echoed a live attempt's own token, so its row belongs to that attempt
    // and must survive. The `{id, claimToken, renewedAt}` CAS stays as a
    // second fence, but it alone was NOT sufficient: renewals deliberately
    // KEEP the claim token (#1256) and the losing attempt's own renewal
    // re-stamps `renewedAt` AFTER the winner's renewal, so the fence could
    // still match a live attempt's row and delete it.
    const dropMintedLease = async (receipt?: LeaseReceipt): Promise<void> => {
      const leaseRow = receipt?.lease;
      const mintedToken = receipt?.mintedToken === true;
      if (leaseRow?.id && mintedToken) {
        try {
          await prisma.lease.deleteMany({
            where: { id: leaseRow.id, claimToken: leaseRow.claimToken ?? null, renewedAt: leaseRow.renewedAt ?? null },
          });
        } catch {
          // Best-effort: a failed cleanup must not mask the refusal.
        }
      }
    };
    const superseded = async (receipt?: LeaseReceipt): Promise<Response> => {
      await dropMintedLease(receipt);
      try {
        await prisma.auditLog.create({
          data: {
            actor,
            action: "claim_issue",
            repoFullName,
            issueNumber,
            issueId: issueId as string,
            beforeLabels: liveLabels,
            afterLabels: [],
            success: false,
            errorMessage:
              receipt?.lease?.id && receipt.mintedToken !== true
                ? "Claim was superseded by an operator override before the remote label write; the lease receipt belongs to a live attempt and was left intact"
                : "Claim was superseded by an operator override before the remote label write",
          },
        });
      } catch {
        // A failing audit write must not mask the 409.
      }
      return errorResponse("Claim was superseded by an operator override before the remote label write", 409);
    };
    // #1918 review: the foreign claim's revocation could not be recorded
    // inside the fenced add region. The region rolled back — no revocation,
    // no label add — so drop the lease this attempt minted and refuse the
    // claim; the hand-off is untouched for the retry.
    const invalidationRefused = async (receipt?: LeaseReceipt): Promise<Response> => {
      await dropMintedLease(receipt);
      try {
        await prisma.auditLog.create({
          data: {
            actor,
            action: "claim_issue",
            repoFullName,
            issueNumber,
            issueId: issueId as string,
            beforeLabels: liveLabels,
            afterLabels: [],
            success: false,
            errorMessage:
              "Claim refused: the escalation hand-off invalidation could not be recorded; no label write landed",
          },
        });
      } catch {
        // A failing audit write must not mask the 409.
      }
      return errorResponse("Escalation hand-off invalidation failed; the claim was not applied — retry shortly", 409);
    };

    // Check for agent conflict — if another agent is assigned, require force-claim
    if (analysis.hasAgentConflict) {
      if (force === true) {
        // #1254: the remote removals run inside FENCED writes: the guard
        // check and the forge write share one transaction that holds the
        // guard row's lock, so a maintainer force-claim can neither take this
        // holder's guard between the check and the write nor land its own
        // claim while these removals are in flight. If the guard is already
        // gone/re-owned, `runFencedRemoteWrite` reports `guard-lost` and the
        // forge function was NEVER called — do not start a remote mutation
        // this holder no longer owns. ONE removal per fenced region (each of
        // this route's regions carries exactly one mutating forge call, so
        // the region's transaction budget always covers the call it holds).
        // The removal
        // SET is therefore NOT atomic: a steal that lands between two
        // removals leaves the earlier ones applied — the guard loss is
        // detected on the next region's fence, and the override's own claim
        // converges the label state.
        remoteStarted = true;
        // Force claim: remove ALL stale agent labels first.
        // buildNewLabels below drops every conflicting agent label from the
        // cache, so GitHub must lose all of them too — leaving extras behind
        // is the same GitHub/cache divergence class #1037 fights.
        for (const staleAgentLabel of analysis.existingAgents) {
          const removal = await runFencedRemoteWrite(async () => {
            try {
              await removeIssueLabel(repoFullName, issueNumber, staleAgentLabel);
            } catch (e) {
              console.error(`Failed to remove stale agent label ${staleAgentLabel} during force claim:`, e);
              // Non-fatal: continue with force claim even if label removal fails
            }
            return true;
          });
          if (removal.status === "guard-lost") {
            return superseded();
          }
        }
      } else {
        return errorResponse(`Issue is already assigned to ${analysis.existingAgents[0].replace("agent/", "")}. Use force=true to override.`, 409);
      }
    }

    // Build updated labels using the shared conflict resolution module,
    // from the live GitHub labels (authoritative base — #1037)
    const agentLabel = `agent/${agentName}`;
    const labelsWithAgent = buildNewLabels(liveLabels, "assign_agent", agentLabel);
    const updatedLabels = [...labelsWithAgent.filter((l) => !l.startsWith("status/")), IN_PROGRESS_STATUS];

    try {
      // §8.7 Claim side, step 2: commit the claim intent — the lease row
      // carrying the fresh attempt token — BEFORE the remote label add, in
      // this same anchor window. The previous ordering wrote the lease after
      // GitHub, which left no persisted claim intent a crash could replay.
      // The lease is now the claim-side intent; the retry path replays the
      // idempotent add below (crash-matrix "claim side" row).
      const lease = await upsertLease({
        agentName,
        issueId: issueId as string,
        checkpoint: "issue_claimed",
        mutationGuardHeld: true,
      });

      // #1918 review: the foreign claim's revocation rides INSIDE the fenced
      // add region below, on the region's transaction client: the revocation
      // and the ownership label add commit together, or neither lands. The
      // plan carries the pre-claim row version and performs no read, so it
      // cannot fail before the region; a revocation that cannot be written
      // aborts the region before the add and refuses the claim, so a failed
      // claim leaves the hand-off untouched and a landed claim can never
      // leave a pending hand-off for a report retry to reinstall over.
      const invalidationPlan: EscalationHandoffInvalidationPlan = observedEscalationHandoff
        ? await planEscalationHandoffInvalidation(
            prisma as unknown as EscalationHandoffClient,
            {
              issueId: issueId as string,
              grantedAgentName: agentName,
              expectedRow: observedEscalationHandoff,
            },
          )
        : { kind: "not-applicable" };

      // #1254: the remote add runs inside the FENCED write. A maintainer
      // force-claim can take this holder's guard between the claim-intent
      // (lease) commit and the label write; the fenced write makes the guard
      // check and the label add ONE atomic step (the guard row's lock is held
      // across the add), so the add can never land after the guard was
      // stolen. When the guard is already gone/re-owned, the forge function
      // is never called: back off, delete the lease we minted ourselves and
      // 409 — the add is idempotent, so the override's own claim lands the
      // label. A receipt we did NOT mint (a plain renewal of a live attempt's
      // row) is left intact.
      remoteStarted = true;
      let added: FencedRemoteWriteResult<boolean>;
      try {
        added = await runFencedRemoteWrite(async (tx) => {
          if (invalidationPlan.kind === "revoke") {
            const applied = await applyEscalationHandoffInvalidationPlan(
              tx as unknown as EscalationHandoffClient,
              invalidationPlan,
            );
            if (applied !== "revoked") throw new EscalationHandoffInvalidationWriteError();
          }
          // The add is idempotent: a fresh claim lands it once; a resumed claim
          // replays it, repairing a crash that died between the lease (intent)
          // commit and the remote add without creating a second owner.
          await addIssueLabel(repoFullName, issueNumber, agentLabel);
          return true;
        });
      } catch (error) {
        // The typed refusal rolled back cleanly: the region aborted before
        // the add, so nothing landed — refuse the claim, hand-off untouched.
        if (error instanceof EscalationHandoffInvalidationWriteError) {
          return await invalidationRefused(lease);
        }
        // #1918 review: any other region failure is AMBIGUOUS — the add may
        // have landed server-side before a GitHub error or a failed COMMIT
        // rolled the revocation back. Reconcile against the live labels:
        // when the claimant's label is live, record the revocation durably
        // so a keyed report replay cannot reinstall the old destination
        // over the claim.
        await reconcileEscalationHandoffInvalidation(
          prisma as unknown as EscalationHandoffClient,
          invalidationPlan,
          () => getLiveIssueLabels(repoFullName, issueNumber),
          agentLabel,
        );
        throw error;
      }
      if (added.status === "guard-lost") {
        return superseded(lease);
      }
      if (invalidationPlan.kind === "revoke") {
        // Best-effort fast-path stamp for the report retry; the revoked row
        // is authoritative either way.
        await stampEscalationHandoffReportRevocation(
          prisma as unknown as EscalationHandoffClient,
          invalidationPlan.row,
        );
      }

      // Remove ALL existing status labels (not just the first) before adding
      // status/in-progress — keeps GitHub and the Prisma cache from
      // diverging when an issue carries more than one status label.
      // Base is the live GitHub label set (authoritative — #1037).
      //
      // #1254: this status transition is deliberately OUTSIDE the fenced
      // write. Status labels are disjoint from `agent/*` (the fence protects
      // OWNERSHIP writes), and the fenced add above already proved — under
      // the guard row's lock — that this holder owns the claim at that
      // moment. The override's silence fence (5 minutes without a stamp)
      // cannot elapse across it either: the fenced add re-stamped the guard
      // row, and this holder's heartbeat keeps stamping it every
      // `GUARD_HEARTBEAT_MS` while the transition runs.
      if (!resuming || !liveLabels.includes(IN_PROGRESS_STATUS)) {
        await transitionIssueStatus(repoFullName, issueNumber, liveLabels, IN_PROGRESS_STATUS);
      }

      // Update local cache and record the lifecycle event in one transaction:
      // a claim whose event failed to commit would leave the stream missing an
      // attempt, and an event without the claim would describe work that never
      // landed (#1202). A redelivered claim of an already-claimed issue is a
      // no-op for both — the transition guard inside recordClaimEvent sees an
      // unchanged status and an unchanged agent label.
      await prisma.$transaction(async (tx) => {
        await tx.issue.update({
          where: { id: issueId as string },
          data: { labels: updatedLabels, lastSyncedAt: new Date() },
        });

        await recordClaimEvent(tx, {
          issueId: issueId as string,
          repoFullName,
          issueNumber,
          kind: "claim",
          source: "api:claim",
          actor: agentName,
          agentName,
          before: liveLabels,
          after: updatedLabels,
          // The GitHub writes above are already outside this transaction, so a
          // failure here rolls the mirror back while GitHub keeps the claim —
          // and the retry reads those live labels as "already claimed". The
          // cache row is written inside the transaction, so on the retry it
          // still holds the pre-claim set and can supply the before-state this
          // attempt is missing. Decision logic stays on liveLabels above.
          mirroredBefore: issue.labels,
          metadata: force === true ? { force: true } : null,
        });
      });

      // #1917: the consumption mark uses the row version checked before the
      // claim, so it cannot consume a replacement epoch. The foreign claim's
      // revocation already rode in the fenced add region above (#1918 review).
      if (observedEscalationHandoff) {
        await markEscalationHandoffConsumed(prisma as unknown as EscalationHandoffClient, {
          issueId: issueId as string,
          agentName,
          brief: escalationBrief,
          expectedRow: observedEscalationHandoff,
        });
      }

      // #1506: a force-claim is the operator's deliberate override of a
      // terminal no-PR park, so it discharges the park — but only after the
      // claim transaction committed above, so a failed claim can never
      // discharge a live park. Best-effort: a failing clear must not mask a
      // landed claim, and a surviving row expires on content edit or an
      // operator clear anyway.
      if (force === true) {
        try {
          await clearNoPrConclusionPark({
            issueId: issueId as string,
            repoFullName,
            issueNumber,
            actor,
            source: "api:claim",
            reason: "force-claim supersedes the terminal no-PR conclusion",
          });
        } catch (error) {
          console.warn(`no-PR conclusion park clear failed after force claim on issue #${issueNumber}:`, error);
        }
        // #1562: the same override discharges a blocked-external park.
        try {
          await clearBlockedExternalPark({
            issueId: issueId as string,
            repoFullName,
            issueNumber,
            actor,
            source: "api:claim",
            reason: "force-claim supersedes the blocked-external park",
          });
        } catch (error) {
          console.warn(`blocked-external park clear failed after force claim on issue #${issueNumber}:`, error);
        }
      }

      // Create or renew a lease for this agent (issue #166) — done above, as
      // the §8.7 claim intent committed before the remote add.
      // #1256: the lease carries the opaque claim token that fences a later
      // capacity-handoff release to THIS exact claim; echo it to the worker.

      // Write audit log with conflict analysis details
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
      if (force === true && analysis.hasAgentConflict) {
        auditNotesParts.push("force_claim=true");
      }

      await prisma.auditLog.create({
        data: {
          actor: agentName,
          action: "claim_issue",
          repoFullName,
          issueNumber,
          issueId: issueId as string,
          beforeLabels: liveLabels,
          afterLabels: updatedLabels,
          success: true,
          notes: auditNotesParts.length > 0 ? auditNotesParts.join(" | ") : undefined,
        },
      });

      return NextResponse.json({
        success: true,
        labels: updatedLabels,
        claimToken: lease.lease.claimToken ?? null,
      });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : "Unknown error";

      // Write failure audit log
      await prisma.auditLog.create({
        data: {
          actor: agentName,
          action: "claim_issue",
          repoFullName,
          issueNumber,
          issueId: issueId as string,
          beforeLabels: liveLabels,
          afterLabels: [],
          success: false,
          errorMessage,
        },
      });

      return errorResponse(errorMessage, 500);
    }
    })();
    return { complete: !remoteStarted || value.status < 500, value };
    });
    if (guarded.status === "busy") return errorResponse("Issue mutation is in progress", 409);
    return guarded.value;
  } catch (error) {
    console.error("Claim issue failed:", error);
    return errorResponse("Failed to claim issue", 500);
  }
}
