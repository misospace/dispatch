import { prisma } from "@/lib/prisma";
import { isBacklogLane, getBacklogLane, isClaimableLane, resolveLaneId } from "@/lib/lane-config";
import {
  applyExcludedLabelExclusion,
  applyRenovateIssueExclusion,
  applyUmbrellaIssueExclusion,
  buildGroomingStateExclusionWhere,
  isRenovateIssue,
} from "@/lib/issue-filters";
import {
  ADMISSION_ISSUE_SELECT,
  evaluateQueueAdmission,
  getQueueAdmissionMode,
  loadAdmissionRuns,
} from "@/lib/queue-admission";
import { getLaneRoutingContext } from "@/lib/lane-routing";
import { isFreshnessTrackedStatus } from "./freshness";
import { isSoleMissingLaneGap, storedVerdictLaneForFill, type LaneFill } from "./lane-fill";

/**
 * Why a candidate was chosen. "stale" and "freshness_unknown" are the
 * freshness paths (#1064); "admission_withheld" is a fresh result the worker
 * queue's admission gate (#1065) withholds; the rest is the pre-existing
 * classification logic.
 */
export type GroomingSelectionReason =
  | "targeted"
  | "classification"
  | "stale"
  | "admission_withheld"
  | "freshness_unknown";

export interface GroomingCandidate {
  id: string;
  number: number;
  title: string;
  body: string | null;
  url: string;
  repoFullName: string;
  labels: string[];
  currentLane: string | null;
  groomingSummary: string | null;
  /** Cached GitHub comment count at selection; the freshness comment baseline. */
  commentsCount?: number;
  selectionReason?: GroomingSelectionReason;
  /** Why the previous result went stale, when selectionReason is "stale". */
  staleReasons?: string[];
  /**
   * True when lane-availability routing (#1955) holds this issue on the
   * configured backlog lane because its stored lane is unavailable with a
   * "backlog" fallback policy. The groomer still triages the issue, but the
   * stored lane is its routing classification and must survive the groom so
   * normal routing returns to it when the lane is available again — the run
   * pins every lane write to `currentLane` for these candidates.
   */
  laneRoutedToBacklog?: boolean;
  /** Deterministic fill from the baseline run's stored verdict; run re-validates before writing. */
  laneFill?: LaneFill;
}

/** A stale result is re-groomed only after this long, so no trigger can spin the groomer on one issue. */
export const STALE_REGROOM_MIN_AGE_MINUTES = 30;

/** Score bonus for a stale result: above routine backlog re-grooming, below any missing classification. */
const STALE_SCORE = 200;
/** Score for a baseline-less fully classified issue: only when nothing else wants grooming. */
const FRESHNESS_UNKNOWN_SCORE = 1;
/**
 * Score for ready work the admission gate withholds (#1065): below a stale
 * result, above routine backlog re-grooming, because re-grooming is the only
 * way withheld work is admitted again.
 */
const ADMISSION_WITHHELD_SCORE = 150;

export interface SelectGroomingCandidateOptions {
  repoFullName?: string;
  issueNumber?: number;
  /**
   * Also offer fully classified issues with no freshness baseline, at the
   * lowest priority, so they acquire one. Only the hosted groomer records a baseline; backfill is opt-in to its runner so fully classified issues do not repeatedly re-groom without improving freshness.
   */
  freshnessBackfill?: boolean;
  /**
   * When DISPATCH_QUEUE_ADMISSION_MODE is audit/enforce, keep ready work the
   * admission gate withholds groomable (#1065): a fresh result it withholds
   * (partial, unpinned, not ready, ...) becomes eligible after the normal
   * cooldown, and a baseline-less ready issue is backfilled ahead of routine
   * work instead of last. Hosted groomer only, for the freshnessBackfill
   * reason: only it records the baseline that would admit the issue.
   *
   * The "unclaimed" exemption (#1771) is NOT gated on this option or on the
   * admission mode: whether an issue's own grooming result is current is a fact
   * about its baseline and the run behind it, and a disabled gate proves nothing
   * about either.
   */
  admissionRegroom?: boolean;
}

export async function selectGroomingCandidate(
  options: SelectGroomingCandidateOptions = {},
): Promise<GroomingCandidate | null> {
  const issueWhere: Record<string, unknown> = {
    state: "open",
    NOT: { labels: { has: "status/done" } },
    repository: { enabled: true },
  };

  if (options.issueNumber !== undefined) {
    issueWhere.number = options.issueNumber;
  }
  if (options.repoFullName) {
    issueWhere.repository = { enabled: true, fullName: options.repoFullName };
  }
  applyRenovateIssueExclusion(issueWhere);
  applyUmbrellaIssueExclusion(issueWhere);
  // #1604: a kept row (the sync prune is blocked by dependent work) still
  // carries its operator-excluded label, so the candidate query must filter
  // it like the board and queue readers do — unconditional, like the
  // Renovate and umbrella exclusions above (a targeted groom included).
  applyExcludedLabelExclusion(issueWhere);

  // A targeted re-groom (issueNumber supplied) bypasses the blocked/not-ready
  // exclusion and the later eligibility check so parked or fully classified
  // issues can be revisited manually. Without this lever, once the groomer
  // parks an issue the field that parked it is only cleared inside the groom
  // route, which never runs for a parked issue — a one-way door. See #793/#862.
  const skipGroomingStateExclusion = options.issueNumber !== undefined;
  if (!skipGroomingStateExclusion) {
    const groomingStateWhere = buildGroomingStateExclusionWhere(24);
    // A stale grooming result (#1064) bypasses the cooldown and the
    // blocked/not-ready parking: the evidence that parked it has changed, so
    // the parking decision is exactly what needs revisiting. A short floor
    // still applies so a trigger that keeps firing cannot re-groom one issue
    // every run.
    const staleFloor = new Date(Date.now() - STALE_REGROOM_MIN_AGE_MINUTES * 60 * 1000);
    const staleWhere = {
      groomingStaleAt: { not: null },
      OR: [{ groomedAt: null }, { groomedAt: { lt: staleFloor } }],
    };
    const clause = { OR: [{ AND: groomingStateWhere.AND }, staleWhere] };
    // An issue backed off after unreadable GitHub state (dispatch#1063) or a
    // failed run (dispatch#1125) waits out its backoff on every path,
    // including the stale one (both are set by run.ts).
    const backoff = { OR: [{ groomingRetryAfter: null }, { groomingRetryAfter: { lte: new Date() } }] };
    const existing = issueWhere.AND;
    if (Array.isArray(existing)) {
      existing.push(clause, backoff);
    } else if (existing) {
      issueWhere.AND = [existing, clause, backoff];
    } else {
      issueWhere.AND = [clause, backoff];
    }
  }

  const admissionMode = options.admissionRegroom === true ? getQueueAdmissionMode() : "off";

  const issues = await prisma.issue.findMany({
    where: issueWhere,
    select: {
      id: true,
      number: true,
      title: true,
      body: true,
      url: true,
      labels: true,
      currentLane: true,
      blockedReason: true,
      // Carried so run.ts can fall back to it as notReadyReason when the model
      // omits the field on a mark_not_ready decision (dispatch#839).
      groomingSummary: true,
      commentsCount: true,
      repository: { select: { fullName: true } },
      // Also carries `groomedIssueFingerprint`, `groomingStaleAt` and
      // `groomingStaleReasons`, read in every mode: an admission gate that is off
      // is not evidence that this issue's baseline is current (#1771).
      ...ADMISSION_ISSUE_SELECT,
    },
    orderBy: { number: "asc" },
  });

  // Lane-availability routing (#1955): a lane whose fallback policy is
  // "backlog" returns unclaimed work to the backlog lane for grooming. The
  // stored lane and labels are unchanged, so the groomer must read the routing
  // decision to treat those issues as backlog candidates. Labels ride along so
  // a claimed issue is preserved and never becomes a backlog candidate (#1955
  // review): the policies apply to unclaimed work only.
  const routing = await getLaneRoutingContext(
    issues.map((issue) => ({
      id: issue.id,
      currentLane: issue.currentLane,
      labels: issue.labels,
      state: "open",
    })),
    { client: prisma },
  );
  const backlogLane = getBacklogLane();
  const routingForIssue = (issueId: string) => routing.decisions.get(issueId) ?? null;

  // Pass 1: the facts a candidate's labels and persisted state give directly.
  const scanned = issues.map((issue) => {
    const hasStatus = issue.labels.some((l) => l.startsWith("status/"));
    const hasPriority = issue.labels.some((l) => l.startsWith("priority/"));
    const hasAgent = issue.labels.some((l) => l.startsWith("agent/"));
    const hasLane = !!issue.currentLane;
    const isBacklogLaneValue = issue.currentLane ? isBacklogLane(issue.currentLane) : false;
    const decision = routingForIssue(issue.id);
    // The terminal outcome matters, not the origin lane's policy: a fallback
    // chain (A "fallback" -> B "backlog") holds the issue on the backlog lane
    // while the decision still carries A's policy.
    const backlogRouted =
      decision?.held === true &&
      backlogLane !== undefined &&
      decision?.effectiveLane === backlogLane.id;
    const isBacklog =
      isBacklogLaneValue || issue.labels.includes("status/backlog") || backlogRouted;
    const isUnlabeled = issue.labels.length === 0;
    const isUnexplainedBlocked = issue.labels.includes("status/blocked") && issue.blockedReason == null;

    // Everything a groom can repair. A missing `agent/*` claim is not in this
    // set: plan validation rejects it in both directions and the freshness
    // fingerprint ignores it, so no groom can add or remove one (#1771).
    const triageGap =
      isUnexplainedBlocked || isUnlabeled || !hasStatus || !hasPriority || !hasLane || isBacklog;

    // Freshness (#1064). Worker-owned statuses are never re-groomed.
    const groomable = isFreshnessTrackedStatus(issue.labels);
    const isStale = groomable && issue.groomingStaleAt != null;
    // A baseline-less result is backfilled only when nothing else wants the
    // groomer; a deliberate block stays parked until something stales it.
    const freshnessUnknown =
      options.freshnessBackfill === true && groomable && !issue.groomedIssueFingerprint && issue.blockedReason == null;

    const isReady = issue.labels.includes("status/ready");
    const unclaimed = !hasAgent;
    // Admission only checks the lane for an escalation-only plan, so an
    // implementation-ready plan (or an override) can admit an issue sitting on
    // a retired, unknown or non-claimable lane — including through an alias.
    // Such an issue is unroutable, so it never qualifies for the exemption and
    // keeps its claim trigger; grooming is what moves it back onto a real lane.
    const laneClaimable =
      issue.currentLane != null && isClaimableLane(resolveLaneId(issue.currentLane) ?? "");
    // The only case that needs a run lookup before the issue can be left alone:
    // unclaimed, nothing else missing, on a configured claimable lane, and a
    // baseline the pass has not marked.
    const claimProbe =
      unclaimed &&
      !triageGap &&
      groomable &&
      isReady &&
      laneClaimable &&
      issue.groomedIssueFingerprint != null &&
      issue.groomingStaleAt == null;
    const soleLaneGap = isSoleMissingLaneGap({
      targeted: options.issueNumber !== undefined,
      hasLane,
      hasStatus,
      hasPriority,
      isUnlabeled,
      isUnexplainedBlocked,
      isBacklog,
      groomable,
      groomedIssueFingerprint: issue.groomedIssueFingerprint,
      groomingStaleAt: issue.groomingStaleAt,
      groomedRunId: issue.groomedRunId,
      admissionOverrideId: issue.admissionOverrideId,
    });

    return {
      issue,
      triageGap,
      unclaimed,
      isBacklog,
      laneRoutedToBacklog: backlogRouted,
      isUnlabeled,
      hasStatus,
      hasPriority,
      hasLane,
      groomable,
      isStale,
      freshnessUnknown,
      isReady,
      claimProbe,
      soleLaneGap,
    };
  });

  // One batched primary-key lookup shared by both admission reads (#1065's
  // withheld path and #1771's claim exemption), skipped when neither needs it.
  // With the gate off only the claim probes read at all: an already-claimed or
  // non-ready row has no exemption to prove, so its run row is not loaded.
  const needsAdmissionRun = (c: (typeof scanned)[number]) =>
    (c.claimProbe || (admissionMode !== "off" && c.groomable && c.isReady)) &&
    c.issue.groomedIssueFingerprint != null &&
    c.issue.groomingStaleAt == null;
  const probed = scanned.filter((c) => needsAdmissionRun(c) || c.soleLaneGap);
  const admissionRuns = probed.length > 0 ? await loadAdmissionRuns(probed.map((c) => c.issue)) : null;
  // loadAdmissionRuns only covers ready issues, so sole-gap fills load separately.
  const fillGapRows = scanned.filter((c) => c.soleLaneGap && c.issue.groomedRunId);
  const fillRuns = fillGapRows.length > 0
    ? new Map(
        (await prisma.groomingRun.findMany({
          where: { id: { in: [...new Set(fillGapRows.map((c) => c.issue.groomedRunId as string))] } },
          select: { id: true, status: true, stage: true, dryRun: true, validatedOutput: true },
        })).map((row) => [row.id, row] as const),
      )
    : null;

  const candidates = scanned
    .filter((c) => !isRenovateIssue(c.issue))
    .map((c) => {
      const { issue } = c;

      // Admission (#1065) is evaluated only for fresh baselines: stale and
      // unknown results have their own paths below. One decision serves both
      // readers, and `admitted` does not depend on the mode argument, so an `off`
      // gate is evaluated rather than skipped. It cannot stand in for evidence.
      const admissionDecision =
        admissionRuns && needsAdmissionRun(c)
          ? evaluateQueueAdmission(issue, {
              mode: admissionMode === "off" ? "audit" : admissionMode,
              run: issue.groomedRunId ? admissionRuns.get(issue.groomedRunId) : null,
            })
          : null;

      // Admission (#1065): ready work the worker queue withholds must stay
      // groomable, or it is stranded (a fresh result is otherwise never
      // re-selected once fully classified).
      const admissionWithheld = admissionMode !== "off" && admissionDecision !== null && !admissionDecision.admitted;
      const admissionUnknown = admissionMode !== "off" && c.freshnessUnknown && c.isReady;

      // #1771: a missing `agent/*` label is a claim, not triage. The groomer
      // cannot write one and the freshness fingerprint ignores it, so re-grooming
      // cannot repair that gap and would repeat on every cooldown. The claim is a
      // trigger only while the issue's own result cannot be shown current, which
      // is admission's rule (#1062 readiness, #1063 application, #1064 freshness)
      // over the baseline and the run behind it. Unproven stays groomable on
      // purpose: no baseline, an edit, an unpinned, dry-run, partial or failed
      // run, unreadiness, an evidence or lane mismatch, a worker-owned status, a
      // lane that is retired, unconfigured or non-claimable (checked in
      // claimProbe). A bare `admitted` is not the proof: it also answers
      // non-ready effective statuses (`not_gated`).
      const groomingIsCurrent =
        c.claimProbe &&
        admissionDecision !== null &&
        admissionDecision.admitted &&
        admissionDecision.basis !== "not_gated";
      const claimGap = c.unclaimed && !groomingIsCurrent;
      const needsClassification = c.triageGap || claimGap;

      // Targeted runs are an explicit operator request, so they must reach
      // fully classified issues as well as issues parked by grooming.
      const eligible =
        options.issueNumber !== undefined || needsClassification || c.isStale || admissionWithheld || c.freshnessUnknown;

      let score = 0;
      if (c.isUnlabeled) score += 1000;
      if (!c.hasStatus) score += 500;
      if (!c.hasPriority) score += 250;
      if (c.isStale) score += STALE_SCORE;
      if (admissionWithheld || admissionUnknown) score += ADMISSION_WITHHELD_SCORE;
      if (c.isBacklog) score += 100;
      if (claimGap) score += 50;
      if (!c.hasLane && !c.isBacklog) score += 25;
      if (c.freshnessUnknown && score === 0) score = FRESHNESS_UNKNOWN_SCORE;

      // The reason names the strongest real trigger, and a bare claim gap is
      // named only when nothing stronger is present (#1771). An unclaimed stale
      // or withheld issue still reports "stale" or "admission_withheld", so
      // `candidateSource` says why the row was picked and not only that nobody
      // holds it.
      const selectionReason: GroomingSelectionReason =
        options.issueNumber !== undefined
          ? "targeted"
          : c.triageGap
            ? "classification"
            : c.isStale
              ? "stale"
              : admissionWithheld
                ? "admission_withheld"
                : needsClassification
                  ? "classification"
                  : "freshness_unknown";

      const groomedRunId = issue.groomedRunId;
      const laneFill: LaneFill | undefined =
        c.soleLaneGap && !admissionWithheld && groomedRunId
          ? (() => {
              const lane = storedVerdictLaneForFill(
                issue,
                fillRuns?.get(groomedRunId) ?? admissionRuns?.get(groomedRunId) ?? null,
              );
              return lane ? { lane, runId: groomedRunId } : undefined;
            })()
          : undefined;
      return { issue, eligible, score, selectionReason, isStale: c.isStale, laneRoutedToBacklog: c.laneRoutedToBacklog, laneFill };
    })
    .filter((c) => c.eligible)
    .sort((a, b) => b.score - a.score || a.issue.number - b.issue.number);

  if (candidates.length === 0) {
    return null;
  }

  const { issue: best, selectionReason, isStale, laneRoutedToBacklog, laneFill } = candidates[0];
  return {
    id: best.id,
    number: best.number,
    title: best.title,
    body: best.body,
    url: best.url,
    repoFullName: best.repository.fullName,
    labels: best.labels,
    // Lane display fill for the groomer prompt only. A row with no lane may
    // fill to the configured backlog lane, or stay null when the deployment
    // has no non-claimable lane — never a fabricated legacy id, so a stored
    // retired lane id cannot be confused with filler at the write clamp
    // (dispatch#1588).
    currentLane: best.currentLane ?? getBacklogLane()?.id ?? null,
    groomingSummary: best.groomingSummary,
    commentsCount: best.commentsCount,
    selectionReason,
    staleReasons: isStale ? (best.groomingStaleReasons ?? []) : [],
    laneRoutedToBacklog,
    ...(laneFill ? { laneFill } : {}),
  };
}
