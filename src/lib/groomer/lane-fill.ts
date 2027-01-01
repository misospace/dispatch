import { isBacklogLane, isValidLane, resolveLaneId } from "@/lib/lane-config";
import { readPlanReadiness, type AdmissionRunState } from "@/lib/queue-admission";
import { computeGroomingIssueFingerprint } from "./freshness";

export interface LaneFillIssueState {
  title: string;
  body: string | null;
  state?: string | null;
  labels: string[];
  groomedIssueFingerprint: string | null;
  groomedEvidenceDigest: string | null;
  groomedEvidenceScope?: string | null;
  groomedRunId?: string | null;
  groomingStaleAt?: Date | string | null;
  groomingVerifiedSha?: string | null;
  currentLane?: string | null;
}

export type LaneFillRunState = AdmissionRunState;

export type LaneFill = { lane: string; runId: string };

/** Lane a stored applied verdict would fill, or null when any proof is missing. */
export function storedVerdictLaneForFill(
  issue: LaneFillIssueState | null | undefined,
  run: LaneFillRunState | null | undefined,
): string | null {
  try {
    if (!run || run.dryRun || run.stage !== "applied" || run.status !== "completed") return null;
    if (!issue || issue.currentLane != null) return null;
    if (issue.groomedRunId && issue.groomedRunId !== run.id) return null;
    if (!issue.groomedIssueFingerprint || issue.groomingStaleAt != null) return null;
    const fingerprint = computeGroomingIssueFingerprint({
      title: issue.title,
      body: issue.body,
      state: issue.state ?? "open",
      labels: issue.labels,
    });
    if (fingerprint !== issue.groomedIssueFingerprint) return null;
    if ((issue.groomedEvidenceScope ?? null) !== "none" && !issue.groomingVerifiedSha) return null;
    const readiness = readPlanReadiness(run.validatedOutput);
    if (!readiness || !readiness.evidenceDigest || readiness.evidenceDigest !== issue.groomedEvidenceDigest) return null;
    const validated = run.validatedOutput as { verdict?: { lane?: { id?: unknown } } } | null;
    const rawId = validated?.verdict?.lane?.id;
    if (typeof rawId !== "string" || !rawId) return null;
    const resolved = resolveLaneId(rawId);
    if (!resolved || !isValidLane(resolved) || isBacklogLane(resolved)) return null;
    return resolved;
  } catch {
    return null;
  }
}

export interface SoleMissingLaneGapInput {
  targeted: boolean;
  hasLane: boolean;
  hasStatus: boolean;
  hasPriority: boolean;
  isUnlabeled: boolean;
  isUnexplainedBlocked: boolean;
  isBacklog: boolean;
  groomable: boolean;
  groomedIssueFingerprint: string | null | undefined;
  groomingStaleAt: Date | string | null | undefined;
  groomedRunId: string | null | undefined;
  admissionOverrideId: string | null | undefined;
}

/** True only when the sole missing triage fact is the lane. */
export function isSoleMissingLaneGap(input: SoleMissingLaneGapInput): boolean {
  return (
    !input.targeted &&
    !input.hasLane &&
    input.hasStatus &&
    input.hasPriority &&
    !input.isUnlabeled &&
    !input.isUnexplainedBlocked &&
    !input.isBacklog &&
    input.groomable &&
    !!input.groomedIssueFingerprint &&
    input.groomingStaleAt == null &&
    !!input.groomedRunId &&
    input.admissionOverrideId !== input.groomedRunId
  );
}
