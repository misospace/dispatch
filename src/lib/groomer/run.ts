import { prisma } from "@/lib/prisma";
import { addIssueComment, addIssueLabel, closeIssue, createIssue, updateIssueLabels, updateIssueTitleAndBody } from "@/lib/github";
import { fetchCollaboratorPermission } from "@/lib/github-issues";
import { assertValidLaneForWrite } from "@/lib/lane-config";
import { findActiveLeasesForIssue, IssueMutationBusyError, releaseLeaseIfUnchanged, upsertLease } from "@/lib/lease";
import { acquireGroomerLock, heartbeatGroomerLock, HEARTBEAT_MS, releaseGroomerLock } from "./groomer-lock";
import { selectGroomingCandidate } from "./selector";
import { buildIssueContext, fetchIssueComments } from "./context";
import { callGroomerLLM } from "./llm";
import { runModelStage } from "./model-stage";
import { sanitizeModelJson } from "./sanitize";
import { inFlightStatus, validateGroomingPlan, clearedReleaseSignalProjection, type GroomingPlan } from "./plan";
import { buildEvidenceCatalog, typedVerdictDependencyKeys } from "./plan-evidence";
import { collectPinnedReadContent } from "./close-grounding";
import { getHostedGroomerConfig, type HostedGroomerConfig } from "./config";
import {
  applyDiscoveredModelLimits,
  discoverModelLimits,
  explorationWindowUnresolved,
  planningWindowUnresolved,
  type DiscoveredModelLimits,
} from "./model-discovery";
import {
  deriveObserveDisposition,
  isGroomerMode,
  wouldMutate,
  type GroomerMode,
  type ObserveDisposition,
} from "./observe";
import { assessExternalEngagement } from "./trust";
import { holdPendingReply } from "./pending-reply";
import { buildRepositoryContext } from "./repository-context";
import { exploreRepository } from "./explore";
import {
  addEvidenceSources,
  addRelatedWorkEvidence,
  collectGroomingEvidenceSnapshot,
  summarizeEvidenceForPersistence,
  type GroomingEvidenceSnapshot,
} from "./evidence-snapshot";
import type { RepositoryContextInput, RepositoryContextConfig } from "./repository-context";
import { createGroomingRunRecord, completeGroomingRunRecord, updateGroomingRunRecord, type UpdateGroomingRunData } from "./history";
import { storedVerdictLaneForFill } from "./lane-fill";
import { createInferenceLedger, type GroomerInferenceCall } from "./inference-ledger";
import { explorationCallsForFreshness } from "./freshness";
import { freshnessBaselineIssueData } from "./freshness-invalidation";
import { groomerSessionId } from "./session-affinity";
import { compareCommits, searchRepositoryCode } from "@/lib/github-code-search";
import {
  lifecycleDedupeKey,
  lifecycleStatusLabel,
  recordLifecycleEventQuietly,
  recordStatusTransitionQuietly,
} from "@/lib/issue-lifecycle";
import { fetchCommitDate } from "@/lib/github-ci";
import { validateApplyPreconditions, type LiveComment, type PreconditionReader } from "./mutation-validator";
import {
  applyGroomingMutations,
  computeApplicationKey,
  computeMutationDiff,
  makePrismaApplicationStore,
  nextLandingStamp,
  readSteps,
  resolveCommentGate,
  resolveLatestLandingRunId,
  undoSnapshotAfterData,
  undoSnapshotCoalesces,
  undoSnapshotCreateData,
  type ApplicationStore,
  type ApplierGitHub,
  type ApplyResult,
  type UndoReasonField,
  type UndoSnapshotBase,
  type UndoSnapshotRecord,
} from "./mutation-applier";

export interface GroomerRunResult {
  candidateNumber: number;
  repoFullName: string;
  dryRun: boolean;
  /** Off/observe/auto rollout mode this run executed under (#1542). */
  mode: GroomerMode;
  /** Durable would-disposition when the run executed in observe mode. */
  observeDisposition?: ObserveDisposition;
  output: any;
  /** The validated GroomingPlan; `output` is its legacy GroomerOutput view. */
  plan?: GroomingPlan;
  plannedLabels: string[];
  groomingRunId?: string;
  contextWarnings?: string[];
  mutationPlan?: Record<string, unknown>;
  appliedMutations?: Record<string, unknown>;
}

export interface RunHostedGroomerOptions {
  dryRun?: boolean;
  /** Explicit per-request rollout mode (#1542); wins over `dryRun` and config. */
  mode?: GroomerMode;
  repoFullName?: string;
  issueNumber?: number;
  force?: boolean;
}

const GROOMER_LEASE_TTL_MS = 10 * 60 * 1000;
const PARTICIPANT_SCAN_LIMIT = 100;
/**
 * Comments fetched for the evidence snapshot (dispatch#1205): the newest N
 * descending, so a regression report outside the oldest-five window is seen
 * by the reopen/regression guard (#1113). The prompt context separately
 * keeps its own oldest-ascending fetch (`fetchIssueComments` defaults); this
 * snapshot fetch is independent and dedicated to the guard. Bounded so a
 * runaway comment count cannot bloat the snapshot or the apply re-read.
 */
const SNAPSHOT_COMMENT_LIMIT = 30;

/**
 * The tail of the run's lease-based deadline, reserved for the apply stage
 * (dispatch#1126): the precondition re-reads and the GitHub writes. The
 * model stage's deadline is the lease expiry minus this, so a repair turn
 * only gets what is left before it and never runs the groom past the lease.
 */
const LEASE_APPLY_RESERVE_MS = 60 * 1000;

/**
 * Backoff after a groom that could not read GitHub state (dispatch#1063).
 * Short enough that a transient GitHub failure delays grooming by an hour,
 * not the 24h cooldown; long enough that a persistently unreadable issue
 * (deleted upstream, say) costs one cheap capture an hour instead of
 * monopolizing every scheduler tick. When the snapshot capture fails the
 * model is never called, so a backed-off retry is only a few GitHub reads.
 */
export const UNVERIFIABLE_RETRY_BACKOFF_MINUTES = 60;

/**
 * Backoff after a failed write-mode run (dispatch#1125), whatever stage
 * failed: an LLM or exploration timeout, unparseable output, a plan that
 * failed validation, a GitHub write that did not land. The failure is
 * retryable, but without a backoff the issue kept winning selection and one
 * bad issue held the groomer for hours. The first failure waits 30 minutes,
 * each consecutive one doubles it, capped at 4 hours.
 */
export const FAILED_RUN_BACKOFF_BASE_MINUTES = 30;
export const FAILED_RUN_BACKOFF_MAX_MINUTES = 240;
/**
 * Prior failures that saturate the backoff: with this many before it, a
 * failure already waits the cap, so the streak never needs more outcomes.
 */
export const FAILED_RUN_PRIOR_FAILURES_TO_CAP = Math.ceil(
  Math.log2(FAILED_RUN_BACKOFF_MAX_MINUTES / FAILED_RUN_BACKOFF_BASE_MINUTES),
);

export interface GroomerDeps {
  selectCandidate: typeof selectGroomingCandidate;
  fetchComments: typeof fetchIssueComments;
  buildContext: typeof buildIssueContext;
  callLLM: typeof callGroomerLLM;
  validateOutput: typeof validateGroomingPlan;
  getConfig: typeof getHostedGroomerConfig;
  updateLabels: typeof updateIssueLabels;
  addComment: typeof addIssueComment;
  updateTitleAndBody: typeof updateIssueTitleAndBody;
  closeIssue: typeof closeIssue;
  /** Open a decomposition child issue (dispatch#1066). */
  createIssue: typeof createIssue;
  /** Add a single label (the children step's umbrella, dispatch#1066). */
  addLabel: typeof addIssueLabel;
  findActiveLeases: typeof findActiveLeasesForIssue;
  upsertLease: typeof upsertLease;
  /** #1362: fenced release — deletes only while the row still carries the acquired receipt. */
  releaseLeaseIfUnchanged: typeof releaseLeaseIfUnchanged;
  prisma: typeof prisma;
  fetchCollaboratorPermission?: typeof fetchCollaboratorPermission;
  buildRepositoryContext: typeof buildRepositoryContext;
  exploreRepository: typeof exploreRepository;
  collectEvidence: typeof collectGroomingEvidenceSnapshot;
  acquireGroomerLock: typeof acquireGroomerLock;
  heartbeatGroomerLock: typeof heartbeatGroomerLock;
  releaseGroomerLock: typeof releaseGroomerLock;
  /** Apply-time head comparison (#1063); defaults to the GitHub compare API. */
  compareCommits?: typeof compareCommits;
  /** Apply-time recheck of saved empty searches (#1116); defaults to the GitHub code search. */
  searchCode?: typeof searchRepositoryCode;
  /** Apply-time head-date read for the search-index grace window (#1116); defaults to the GitHub commits API. */
  fetchCommitDate?: typeof fetchCommitDate;
  /** Model-limit discovery (#1987); defaults to a `GET /models` fetch of the stage models. */
  discoverModelLimits?: (config: HostedGroomerConfig) => Promise<ReadonlyMap<string, DiscoveredModelLimits>>;
  /** Plan application claims (#1063); defaults to GroomingApplication via `prisma`. */
  applicationStore?: ApplicationStore;
}

async function defaultDiscoverModelLimits(
  config: HostedGroomerConfig,
): Promise<ReadonlyMap<string, DiscoveredModelLimits>> {
  if (!config.llmBaseUrl || !config.apiKey) return new Map();
  return discoverModelLimits({
    baseUrl: config.llmBaseUrl,
    apiKey: config.apiKey,
    timeoutMs: config.modelLimitDiscovery?.timeoutMs ?? 5000,
    models: [...new Set([config.model, config.exploreModel])],
  });
}

const defaultDeps: GroomerDeps = {
  selectCandidate: selectGroomingCandidate,
  fetchComments: fetchIssueComments,
  buildContext: buildIssueContext,
  callLLM: callGroomerLLM,
  validateOutput: validateGroomingPlan,
  getConfig: getHostedGroomerConfig,
  updateLabels: updateIssueLabels,
  addComment: addIssueComment,
  updateTitleAndBody: updateIssueTitleAndBody,
  closeIssue,
  createIssue,
  addLabel: addIssueLabel,
  findActiveLeases: findActiveLeasesForIssue,
  upsertLease,
  releaseLeaseIfUnchanged,
  prisma,
  fetchCollaboratorPermission,
  buildRepositoryContext,
  exploreRepository,
  collectEvidence: collectGroomingEvidenceSnapshot,
  acquireGroomerLock,
  heartbeatGroomerLock,
  releaseGroomerLock,
  compareCommits,
  discoverModelLimits: defaultDiscoverModelLimits,
};

export async function runHostedGroomer(
  options: RunHostedGroomerOptions = {},
  deps: GroomerDeps = defaultDeps,
): Promise<GroomerRunResult | null> {
  // Serialize runs behind a DB lock: without it, two concurrent groomer runs
  // can select the same candidate before either acquires the per-issue lease
  // (selection and lease acquisition are not atomic), double-grooming the issue.
  const lock = await deps.acquireGroomerLock();
  if (!lock.locked) return null;
  // Heartbeat the lock for the duration of the run. The lock's TTL is a small
  // multiple of the heartbeat interval (see groomer-lock.ts), so a live holder
  // keeps its lock fresh while a holder SIGKILL'd mid-run (rollout, eviction,
  // OOM) stops refreshing and its orphaned lock is reclaimable in ~90s
  // instead of 30 minutes (dispatch#967). A failed heartbeat must never fail
  // the run — the worst case is the old behaviour (stall until TTL).
  const heartbeat = setInterval(() => {
    deps.heartbeatGroomerLock(lock.token).catch(() => {
      /* best-effort; a lost heartbeat just means an earlier reclaim */
    });
  }, HEARTBEAT_MS);
  heartbeat.unref?.();
  try {
    return await executeGroomerRun(options, deps);
  } finally {
    clearInterval(heartbeat);
    await deps.releaseGroomerLock(lock.token);
  }
}

async function executeGroomerRun(
  options: RunHostedGroomerOptions = {},
  deps: GroomerDeps = defaultDeps,
): Promise<GroomerRunResult | null> {
  let config = deps.getConfig();
  // Rollout mode (#1542): an explicit per-request mode wins, then an
  // explicit per-request dryRun (true → observe, false → auto), then the
  // configured mode. `dryRun` below stays the legacy write/no-write gate —
  // it is exactly `mode !== "auto"`, so observe inherits the entire
  // no-write behavior the dry-run path already enforces.
  const mode: GroomerMode = isGroomerMode(options.mode)
    ? options.mode
    : options.dryRun === true
      ? "observe"
      : options.dryRun === false
        ? "auto"
        : (config.mode ?? (config.dryRun ? "observe" : "auto"));
  if (mode === "off") return null;
  // Model-limit discovery (#1987): after the mode gate (an off run makes no
  // credentialed gateway call) and before candidate selection, so the
  // tightened budgets flow to the ledger and every stage.
  if (config.modelLimitDiscovery?.enabled) {
    if (config.llmBaseUrl && config.apiKey) {
      try {
        const discovered = await (deps.discoverModelLimits ?? defaultDiscoverModelLimits)(config);
        config = applyDiscoveredModelLimits(config, discovered);
      } catch {
        // Discovery is fail-soft: a broken injected dep must not fail the run.
      }
    }
    // #1998: discovery ran above (when credentials allow it) but still left
    // a split stage windowless; defer before candidate selection so no run
    // row or model call is created, and the next run retries discovery. A
    // disabled tool loop never calls the exploration model, so plan-only
    // runs proceed unless the planning window itself is unresolved. The
    // guards sit outside the credential gate: an injected config without
    // credentials must not bypass the planning check.
    if (planningWindowUnresolved(config)) {
      console.warn(
        `[groomer] plan model "${config.model}" has no declared window: discovery did not report its limits and DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS is not set. Deferring this run and retrying discovery on the next run. Set DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS or make GET /models report the plan model's limits.`,
      );
      return null;
    }
    if (config.toolLoopEnabled && explorationWindowUnresolved(config)) {
      console.warn(
        `[groomer] exploration model "${config.exploreModel}" has no declared window: discovery did not report its limits and DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS is not set. Deferring this run and retrying discovery on the next run. Set DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS or make GET /models report the exploration model's limits.`,
      );
      return null;
    }
  }
  const observe = mode === "observe";
  const dryRun = mode !== "auto";

  // Select candidate
  const candidate = await deps.selectCandidate({
    repoFullName: options.repoFullName,
    issueNumber: options.issueNumber,
    freshnessBackfill: true,
    admissionRegroom: true,
  });
  if (!candidate) return null;

  // Resolve AutomationRepo by fullName
  const automationRepo = await deps.prisma.automationRepo.findUnique({
    where: { fullName: candidate.repoFullName },
  });
  if (!automationRepo) {
    throw new Error(`Automation repository not found for ${candidate.repoFullName}`);
  }

  // Create GroomingRun record (before lease, after candidate selection)
  const groomingRun = await createGroomingRunRecord(deps.prisma, {
    issueId: candidate.id,
    repoId: automationRepo.id,
    repoFullName: candidate.repoFullName,
    issueNumber: candidate.number,
    issueUrl: candidate.url,
    dryRun,
    mode,
    labelsBefore: candidate.labels,
    laneBefore: candidate.currentLane,
    laneAfter: provisionalLaneStampOf(candidate.currentLane),
    model: config.model ?? null,
    provider: config.llmBaseUrl ? new URL(config.llmBaseUrl).host : null,
    timeoutMs: config.timeoutMs ?? null,
    maxContextBytes: config.maxContextBytes ?? null,
    candidateSource: candidateSourceOf(candidate),
    staleReasons: candidate.staleReasons,
  });

  // LiteLLM session affinity (dispatch#1677): one id for every model request
  // this run makes — each exploration round, the plan call, its schema
  // fallback and retries, and the repair turn — so the turns of one run stay
  // on the deployment the first of them landed on instead of each paying for a
  // cold context on a fresh backend. Derived from the run row, so a run keeps
  // one id for its whole life and two runs never share a pin.
  const sessionId = groomerSessionId(groomingRun.id);
  // #1789: when the exploration stage is bound to a different model than the
  // plan stage, the two are distinct model histories and must not share one
  // LiteLLM pin — a shared id would route both stages to one deployment's
  // pin. The same model (the default) keeps today's single pin unchanged.
  const exploreSessionId =
    config.exploreModel === config.model
      ? sessionId
      : groomerSessionId(`${groomingRun.id}-explore`);

  // Inference usage attribution (#1790): what each stage of this run asked
  // for and what it spent. The bindings record the effective per-stage model
  // (exploration may carry its own binding once #1789 lands; this run records
  // whatever it actually requests), the budgets record the limits each stage
  // runs under. The ledger persists with every run write, so a failed,
  // partial or deterministically skipped run still carries its receipt — with
  // an empty call list and no fabricated usage when no inference ran.
  const ledger = createInferenceLedger({
    bindings: {
      exploration: explorationBindingOf(config),
      planning: config.model,
      repair: config.model,
    },
    budgets: {
      exploration: config.toolLoopEnabled
        ? {
            maxTotalBytes: config.exploration.maxTotalBytes,
            maxFileBytes: config.exploration.maxFileBytes,
            timeoutMs: config.exploration.timeoutMs,
            maxRounds: config.maxRounds,
            source: config.exploration.source,
          }
        : null,
      planning: { timeoutMs: config.timeoutMs, maxContextBytes: config.maxContextBytes },
      // Seeded null so a truncated or skipped repair turn is never read as
      // having had the full timeout.
      repair: { timeoutMs: config.timeoutMs, effectiveTimeoutMs: null },
    },
  });
  const reportInference = (call: GroomerInferenceCall): void => ledger.record(call);
  // Every terminal write carries the ledger snapshot, so the run's inference
  // receipt lands on whatever row state it ends in — completed, deferred,
  // failed, stale or skipped.
  const completeRun = (data: UpdateGroomingRunData) =>
    completeGroomingRunRecord(deps.prisma, groomingRun.id, { ...data, inferenceUsage: ledger.snapshot() });

  // #1362: `upsertLease` RENEWS an existing (agent, issue) row instead of
  // creating one, and a plain renewal keeps that row's own claim token — the
  // receipt belongs to whoever minted it, not to this run. Only release the
  // row in `finally` when THIS call minted it (created the row, reactivated
  // a disposed one, or tokenized a token-less one), mirroring the claim
  // route's mint-based supersede rule (#1256). The full receipt row is kept:
  // `renewedAt`/`claimToken` as acquired are the CAS values the fenced
  // release below deletes against, so a row re-stamped or re-tokenized by a
  // newer attempt after this acquisition is never destroyed.
  let lease: { id: string; claimToken?: string | null; renewedAt?: Date | null } | undefined;
  let leaseMintedByThisRun = false;
  const leaseExpiresAt = Date.now() + GROOMER_LEASE_TTL_MS;

  // Freshness (#1064): a human comment after this instant is new evidence.
  const evidenceWindowStart = new Date();

  // The last stage this run reached, so a failure records where it failed
  // rather than the "selected" the run was created with (#1125).
  let stage = "selected";
  // Durable would-disposition (#1542): what this run would have done had it
  // been allowed to act. Recorded only in observe mode; a failure after a
  // disposition was derived still records `assessment_unavailable` because
  // the run never completed its assessment path.
  let observeDisposition: ObserveDisposition | null = null;
  // Set once the unreadable-issue backoff is written (#1063), so a later
  // failure does not overwrite it with the failed-run backoff (#1125).
  let unreadableBackoffWritten = false;

  try {
    stage = "lease_acquisition";
    const activeLeases = await deps.findActiveLeases(candidate.id);
    const hasOtherLease = activeLeases.some((active: { agentName?: string }) => active.agentName !== "hosted-groomer");
    if (hasOtherLease && !options.force) {
      if (observe) {
        // Observe (#1542): another actor owns the issue — the identical auto
        // assessment would defer here, i.e. decline to act. Record the
        // refusal on the durable receipt and stop, still without touching
        // lease or queue state.
        await completeRun({
          status: "dry_run_completed", stage, observeDisposition: "would_refuse",
        });
      } else {
        await completeRun({
          status: "deferred", stage, errorMessage: null, retryable: true,
        });
      }
      return null;
    }
    // Fail fast at selection cost (#1588): an in-flight candidate whose row
    // carries a retired lane id can never produce a valid lane stamp. Refuse
    // here, after the lease-contention defer so a worker-held issue still
    // defers exactly as before, so the run fails and backs off instead of
    // recording an invalid lane (#1772 moved the ordinary in-flight refusal
    // before the model call too, but a retired lane id is a configuration
    // fault, not a skippable groom; the refusal block below asserts the same
    // id for a claim the cache has not synced yet).
    if (inFlightStatus(candidate.labels)) assertValidLaneForWrite(candidate.currentLane);
    if (!observe) {
      // Observe (#1542) is read-only over Dispatch queue state: `upsertLease`
      // mints or renews the hosted-groomer lease row, so lease acquisition
      // is auto-only. In observe `lease` stays undefined, so the fenced
      // release in the `finally` below cannot fire either; the assessment
      // itself never needs the lease.
      const leaseReceipt = await deps.upsertLease({
        agentName: "hosted-groomer",
        issueId: candidate.id,
        checkpoint: "issue_claimed",
        ttlMs: GROOMER_LEASE_TTL_MS,
      });
      lease = leaseReceipt.lease;
      leaseMintedByThisRun = leaseReceipt.mintedToken === true;
    }
    if (mode === "auto" && !options.issueNumber && candidate.laneFill) {
      const runId = candidate.laneFill.runId;
      let lane: string | null = null;
      let freshIssue: {
        title: string;
        body: string | null;
        state: string;
        labels: string[];
        currentLane: string | null;
        groomedIssueFingerprint: string | null;
        groomedEvidenceDigest: string | null;
        groomedEvidenceScope: string | null;
        groomedRunId: string | null;
        groomingStaleAt: Date | null;
        groomingVerifiedSha: string | null;
      } | null = null;
      try {
        freshIssue = await deps.prisma.issue.findUnique({
          where: { id: candidate.id },
          select: {
            title: true, body: true, state: true, labels: true, currentLane: true,
            groomedIssueFingerprint: true, groomedEvidenceDigest: true, groomedEvidenceScope: true,
            groomedRunId: true, groomingStaleAt: true, groomingVerifiedSha: true,
          },
        });
        const freshRun = await deps.prisma.groomingRun.findUnique({
          where: { id: runId },
          select: { id: true, status: true, stage: true, dryRun: true, validatedOutput: true },
        });
        lane = freshIssue && freshRun ? storedVerdictLaneForFill(freshIssue, freshRun) : null;
      } catch (err) {
        console.warn(`[groomer] lane-fill re-read failed for ${candidate.repoFullName}#${candidate.number}; falling through to normal groom:`, err);
      }
      if (lane && freshIssue) {
        let cas: { count: number };
        try {
          cas = await deps.prisma.issue.updateMany({
            where: {
              id: candidate.id,
              currentLane: null,
              title: freshIssue.title,
              body: freshIssue.body,
              state: freshIssue.state,
              labels: { equals: freshIssue.labels },
              groomedRunId: freshIssue.groomedRunId,
              groomedIssueFingerprint: freshIssue.groomedIssueFingerprint,
              groomedEvidenceDigest: freshIssue.groomedEvidenceDigest,
              groomedEvidenceScope: freshIssue.groomedEvidenceScope,
              groomingStaleAt: null,
              groomingVerifiedSha: freshIssue.groomingVerifiedSha,
            },
            data: { currentLane: lane },
          });
        } catch (err) {
          // No write landed: fall through to a normal groom rather than failing the run.
          console.warn(`[groomer] lane-fill write failed for ${candidate.repoFullName}#${candidate.number}; falling through to normal groom:`, err);
          cas = { count: 0 };
        }
        if (cas.count === 1) {
          const appliedMutations = { outcome: "lane_fill", sourceRunId: runId };
          const agentRun = await deps.prisma.agentRun.create({
            data: {
              agentName: "hosted-groomer",
              runType: "groom",
              status: "completed",
              startedAt: new Date(),
              finishedAt: new Date(),
              summary: `Lane filled deterministically from stored verdict of grooming run ${runId}`,
              issueId: candidate.id,
              touchedIssueUrls: [candidate.url],
            },
          });
          await deps.prisma.auditLog.create({
            data: {
              actor: "hosted-groomer",
              action: "groom",
              repoFullName: candidate.repoFullName,
              issueNumber: candidate.number,
              beforeLabels: candidate.labels,
              afterLabels: candidate.labels,
              success: true,
              notes: JSON.stringify({ outcome: "lane_fill", sourceRunId: runId }),
            },
          });
          await completeRun({
            status: "completed",
            stage: "applied",
            laneAfter: lane,
            applyOutcome: "lane_fill",
            appliedMutations,
            agentRunId: agentRun.id,
          });
          return {
            candidateNumber: candidate.number,
            repoFullName: candidate.repoFullName,
            dryRun,
            mode,
            output: { lane: { id: lane } },
            plannedLabels: candidate.labels,
            groomingRunId: groomingRun.id,
            contextWarnings: [],
            appliedMutations,
          };
        }
      }
    }
    stage = "selected";
    let comments: Awaited<ReturnType<typeof fetchIssueComments>> = [];
    try {
      comments = await deps.fetchComments(candidate.repoFullName, candidate.number);
    } catch {
      comments = [];
    }

    let participants: Awaited<ReturnType<typeof fetchIssueComments>> = [];
    let participantScanFailed = false;
    try {
      participants = await deps.fetchComments(candidate.repoFullName, candidate.number, PARTICIPANT_SCAN_LIMIT, "desc");
    } catch {
      participantScanFailed = true;
    }

    // Snapshot comments: newest first, capped and bounded (dispatch#1205),
    // so the reopen/regression guard (#1113) sees a recent human regression
    // report outside the prompt's oldest-five window. Fetched independently
    // of `comments` (prompt context) and `participants` (trust scan): a
    // snapshot-comment failure degrades to the prompt's oldest-five so the
    // run still captures the head of the conversation; this matches the
    // existing fail-closed semantics elsewhere in the snapshot.
    let snapshotComments: Awaited<ReturnType<typeof fetchIssueComments>> = comments;
    try {
      snapshotComments = await deps.fetchComments(candidate.repoFullName, candidate.number, SNAPSHOT_COMMENT_LIMIT, "desc");
    } catch {
      snapshotComments = comments;
    }

    // Capture the evidence snapshot BEFORE model analysis: the pinned
    // default-branch head SHA plus the live issue/comment state that every
    // repository read in this run is pinned to. Never fatal — the collector
    // is contractually non-throwing, but a broken injected dep must not fail
    // the groom; it degrades to an unpinned shell and the run continues.
    let evidence: GroomingEvidenceSnapshot;
    try {
      evidence = await deps.collectEvidence({
        repoFullName: candidate.repoFullName,
        issueNumber: candidate.number,
        comments: snapshotComments,
      });
    } catch (err) {
      // Defensive: a broken injected dep must not fail the groom. Fall back
      // to an unpinned shell (headSha/pinnedRef null, no sources) — the shell
      // means we lost the live capture.
      console.warn(
        `[groomer] evidence snapshot collection failed for ${candidate.repoFullName}#${candidate.number}; continuing unpinned:`,
        err,
      );
      evidence = {
        capturedAt: new Date().toISOString(),
        repoFullName: candidate.repoFullName,
        defaultBranch: null,
        headSha: null,
        pinnedRef: null,
        issue: {
          number: candidate.number,
          title: "",
          body: null,
          labels: [],
          state: "unknown",
          updatedAt: "",
          url: "",
          commentsCount: null,
        },
        issueFingerprint: "",
        comments: [],
        evidenceDigest: "",
        warnings: ["evidence: snapshot collection failed"],
        sources: [],
      };
    }

    // A snapshot that did not capture the live issue can never be applied
    // (the apply preconditions refuse it, and it cannot be ready or close),
    // so stop before any repository read or model call (dispatch#1063). The
    // issue backs off instead of being re-selected, and re-billed, every tick.
    if (evidence.issue.state === "unknown") {
      const why = captureFailureReason(evidence.warnings);
      const failures = [`issue: the evidence snapshot did not capture the live issue: ${why}`];
      const unverifiable: Record<string, unknown> = { outcome: "unverifiable", preconditionFailures: failures };
      const evidenceSummary = { evidence: summarizeEvidenceForPersistence(evidence) };
      if (dryRun) {
        if (observe) observeDisposition = "assessment_unavailable";
        await completeRun({
          status: "dry_run_completed",
          stage: "selected",
          contextSummary: evidenceSummary,
          preconditionFailures: failures,
          applyOutcome: "unverifiable",
          ...(observe ? { observeDisposition } : {}),
        });
        return {
          candidateNumber: candidate.number,
          repoFullName: candidate.repoFullName,
          dryRun: true,
          mode,
          observeDisposition: "assessment_unavailable",
          output: null,
          plannedLabels: candidate.labels,
          groomingRunId: groomingRun.id,
          contextWarnings: [],
          appliedMutations: unverifiable,
        };
      }
      unreadableBackoffWritten = true;
      Object.assign(unverifiable, await backOffUnreadableIssue(deps, candidate.id));
      const skippedRun = await deps.prisma.agentRun.create({
        data: {
          agentName: "hosted-groomer",
          runType: "groom",
          status: "completed",
          startedAt: new Date(),
          finishedAt: new Date(),
          summary: "No mutations applied: the live issue could not be read, so no plan was made",
          issueId: candidate.id,
          touchedIssueUrls: [candidate.url],
        },
      });
      await completeRun({
        status: "unverifiable",
        stage: "selected",
        contextSummary: evidenceSummary,
        preconditionFailures: failures,
        applyOutcome: "unverifiable",
        appliedMutations: unverifiable,
        errorMessage: `Evidence snapshot did not capture the live issue: ${why}`,
        retryable: true,
        agentRunId: skippedRun.id,
      });
      return {
        candidateNumber: candidate.number,
        repoFullName: candidate.repoFullName,
        dryRun: false,
        mode,
        output: null,
        plannedLabels: candidate.labels,
        groomingRunId: groomingRun.id,
        contextWarnings: [],
        appliedMutations: unverifiable,
      };
    }

    // An issue already claimed or under review (status/in-progress or
    // status/in-review) is not the groomer's to move (#1090). The refusal is
    // deterministic, so it happens here — right after the read-only evidence
    // snapshot and its unreadable gate (#1772) — and not after repository
    // context, exploration and model inference: a held issue costs one cheap
    // capture, never a full billed run for zero changes. Checked on both
    // sources, as the old planned-stage refusal was: Dispatch's cache and the
    // live snapshot, so a claim the cache has not synced yet is still
    // respected. Targeted and forced runs refuse too — force lifts lease
    // contention and cooldown selection, never the in-flight fence. No plan
    // exists, so the result and the durable record carry none: the truthful
    // receipt is the skip itself (cooldown stamp, skipped AgentRun, audit
    // trail, terminal GroomingRunRecord).
    const inFlight = inFlightStatus(candidate.labels) ?? inFlightStatus(evidence.issue.labels);
    if (inFlight) {
      // Same fail-closed lane check the cached fail-fast above (#1588) applies
      // to a claim only the live snapshot shows, so a retired lane id fails
      // and backs off on either source instead of skipping silently.
      assertValidLaneForWrite(candidate.currentLane);
      const skipped: Record<string, unknown> = { skipped: "in_flight_status", inFlightStatus: inFlight };
      const refusalResult = (): GroomerRunResult => ({
        candidateNumber: candidate.number,
        repoFullName: candidate.repoFullName,
        dryRun,
        mode,
        output: null,
        plannedLabels: [...candidate.labels],
        groomingRunId: groomingRun.id,
        contextWarnings: [],
        appliedMutations: skipped,
      });
      if (dryRun) {
        // Observe (#1542): auto would refuse here before any exploration or
        // model call, so record the durable would-refuse and write nothing —
        // no plan, no preview, no disposition pretending an assessment ran.
        if (observe) observeDisposition = "would_refuse";
        await completeRun({
          status: "dry_run_completed",
          stage: "selected",
          appliedMutations: skipped,
          ...(observe ? { observeDisposition } : {}),
        });
        return {
          ...refusalResult(),
          ...(observe && observeDisposition !== null ? { observeDisposition } : {}),
        };
      }
      // Only the Dispatch-local groomedAt stamp is written, so the 24h
      // re-groom cooldown still applies and an eligible in-flight issue is
      // not re-selected (and re-billed) every scheduler tick.
      await deps.prisma.issue.update({
        where: { id: candidate.id },
        data: { groomedAt: new Date(), groomedBy: "hosted-groomer" },
      });
      const skippedRun = await deps.prisma.agentRun.create({
        data: {
          agentName: "hosted-groomer",
          runType: "groom",
          status: "completed",
          startedAt: new Date(),
          finishedAt: new Date(),
          summary: `No mutations applied: issue is ${inFlight}`,
          issueId: candidate.id,
          touchedIssueUrls: [candidate.url],
        },
      });
      await deps.prisma.auditLog.create({
        data: {
          actor: "hosted-groomer",
          action: "groom",
          repoFullName: candidate.repoFullName,
          issueNumber: candidate.number,
          beforeLabels: candidate.labels,
          afterLabels: candidate.labels,
          success: true,
        },
      });
      await completeRun({
        status: "completed",
        stage: "skipped",
        appliedMutations: skipped,
        agentRunId: skippedRun.id,
      });
      return refusalResult();
    }

    const engagementWarnings: string[] = [];
    let engagement: Awaited<ReturnType<typeof assessExternalEngagement>>;
    let engagementReason = "externally_engaged";
    if (participantScanFailed) {
      engagement = { engaged: true, participants: [] };
      engagementReason = "participant_scan_incomplete";
      engagementWarnings.push("trust: participant scan failed; external replies require operator approval");
    } else {
      try {
        engagement = await assessExternalEngagement(
          {
            repoFullName: candidate.repoFullName,
            author: {
              login: evidence.issue.author ?? null,
              authorAssociation: evidence.issue.authorAssociation,
            },
            comments: participants,
          },
          { lookup: (login) => (deps.fetchCollaboratorPermission ?? fetchCollaboratorPermission)(candidate.repoFullName, login) },
          { trustedLogins: config.trustedLogins ?? [] },
        );
      } catch (error) {
        engagement = { engaged: true, participants: [] };
        const warning = "trust: participant assessment failed; external replies require operator approval";
        engagementWarnings.push(warning);
        console.warn(`[groomer] ${candidate.repoFullName}#${candidate.number}: ${warning}`, error);
      }
      const reported = evidence.issue.commentsCount;
      const countVerifiable = typeof reported === "number" && Number.isInteger(reported) && reported >= 0;
      if (!countVerifiable) {
        engagement = { ...engagement, engaged: true };
        engagementReason = "participant_scan_incomplete";
        engagementWarnings.push("trust: participant count unverifiable; external replies require operator approval");
      } else if (participants.length < reported) {
        engagement = { ...engagement, engaged: true };
        engagementReason = "participant_scan_incomplete";
        engagementWarnings.push(
          `trust: participant scan incomplete (${participants.length}/${reported}); external replies require operator approval`,
        );
      }
    }
    const policy = config.externalReplyPolicy ?? "pending";
    const held = engagement.engaged && policy === "pending";
    const suppressed = engagement.engaged && policy === "off";
    const untrustedAuthors = new Set(
      engagement.participants.filter((participant) => !participant.trusted).map((participant) => participant.login.toLowerCase()),
    );

    // The issue the model analyzes is the one the snapshot pinned (#1063):
    // the apply-time preconditions compare live state against the snapshot,
    // so the prompt must be built from the same state, not Dispatch's cache.
    // Falls back to the cached issue only when the live capture failed (and
    // then the preconditions refuse to apply the plan).
    const liveCaptured = evidence.issue.state !== "unknown";
    const analyzed = liveCaptured
      ? { title: evidence.issue.title, body: evidence.issue.body, labels: evidence.issue.labels, state: evidence.issue.state }
      : { title: candidate.title, body: candidate.body, labels: candidate.labels, state: "open" };

    // Build repository context
    const repositoryContext = await deps.buildRepositoryContext(
      {
        repoFullName: candidate.repoFullName,
        issueTitle: analyzed.title,
        issueBody: analyzed.body,
        ref: evidence.pinnedRef ?? undefined,
      },
      {
        enabled: config.repoContextEnabled,
        maxSearches: config.maxSearches,
        maxFiles: config.maxContextFiles,
        maxFileBytes: config.maxFileBytes,
        // The repository context rides in both stages' issue context, so its
        // byte budget follows the smaller of the two stages' context budgets.
        maxTotalBytes: Math.max(
          0,
          Math.floor(Math.min(config.planWindow.maxContextBytes, config.exploreWindow.maxContextBytes) * 0.4),
        ),
      },
    );

    // The effective binding of each stage (#1789), recorded on the run so the
    // window a stage actually ran under can be read back afterwards.
    const stageBindings = {
      explore: { model: config.exploreModel, windowTokens: config.exploreWindow.tokens },
      plan: { model: config.model, windowTokens: config.planWindow.tokens },
    };

    // Persist stage context_built with warnings and summary. Repository
    // evidence sources are folded into the snapshot before it is persisted so
    // the summary's sources reflect what this run actually read.
    const contextWarnings = [...engagementWarnings, ...repositoryContext.warnings];
    evidence = addEvidenceSources(evidence, repositoryContext.sources);
    await updateGroomingRunRecord(deps.prisma, groomingRun.id, {
      stage: "context_built",
      contextWarnings,
      contextSummary: {
        commentCount: comments.length,
        repositorySources: repositoryContext.sources,
        repositoryQueries: repositoryContext.queries,
        repositoryBytes: repositoryContext.bytes,
        stages: stageBindings,
        evidence: summarizeEvidenceForPersistence(evidence),
      },
    });
    stage = "context_built";

    // Build context
    const contextInput = {
      number: candidate.number,
      title: analyzed.title,
      body: analyzed.body,
      bodyAuthor: evidence.issue.author,
      labels: analyzed.labels,
      currentLane: candidate.currentLane,
      comments,
      repositoryContext,
      untrustedAuthors,
    };
    const context = await deps.buildContext({
      ...contextInput,
      maxContextBytes: config.planWindow.maxContextBytes,
    });

    // The exploration stage gets its own context when its window is smaller
    // than the plan stage's (#1789): the plan stage's context is sized for the
    // plan model and would overflow the exploration model's window. Equal
    // budgets reuse the one string, so the legacy path still builds it once.
    const exploreContext =
      !config.toolLoopEnabled ||
      config.exploreWindow.maxContextBytes === config.planWindow.maxContextBytes
        ? context
        : await deps.buildContext({
            ...contextInput,
            maxContextBytes: config.exploreWindow.maxContextBytes,
          });

    // Let the groomer drive its own look at the repository. This is where it
    // finds the files the issue is actually about; the issue itself is usually
    // written by someone who does not know the codebase. Never fatal — a failed
    // exploration degrades grooming, it does not fail the run.
    const exploration = config.toolLoopEnabled
      ? await deps.exploreRepository({
          baseUrl: config.llmBaseUrl!,
          apiKey: config.apiKey!,
          // #1789: the exploration stage's own model binding; the plan stage
          // below keeps `config.model`.
          model: config.exploreModel,
          // #1972: the exploration stage's effort binding; the plan stage keeps the default.
          reasoningEffort: config.exploreReasoningEffort ?? undefined,
          repoFullName: candidate.repoFullName,
          prompt: exploreContext,
          timeoutMs: config.exploration.timeoutMs,
          maxRounds: config.maxRounds,
          maxTotalBytes: config.exploration.maxTotalBytes,
          maxSearchResults: config.maxSearchResults,
          maxFileBytes: config.exploration.maxFileBytes,
          maxDirEntries: config.maxDirEntries,
          pinnedRef: evidence.headSha ?? undefined,
          sessionId: exploreSessionId,
          // #1789: the exploration stage's declared window bounds every
          // round's complete request; undeclared means the legacy unmeasured
          // path.
          stageWindow: config.exploreWindow,
          report: reportInference,
        })
      : null;

    if (exploration) {
      // Fold exploration sources into the snapshot, then persist so a bad
      // grooming run can be read back afterwards. Before this, the only
      // evidence of what the groomer saw was whatever comment it happened to
      // leave on the issue. Related-work refs are GitHub state, not repository
      // content, so they enter as their own unpinned provenance.
      // Only read_file results were read at the pinned SHA; search hits and
      // submitted findings enter as surfaced (unpinned) repository evidence.
      evidence = addEvidenceSources(evidence, exploration.readSources ?? []);
      evidence = addEvidenceSources(evidence, exploration.sources, "surfaced");
      evidence = addRelatedWorkEvidence(evidence, exploration.relatedWork);
      await updateGroomingRunRecord(deps.prisma, groomingRun.id, {
        stage: "explored",
        contextWarnings: [...contextWarnings, ...exploration.warnings],
        // The exploration ledger snapshot lands here too, so the exploration
        // rounds' usage survives even when the plan stage fails afterwards
        // (#1790).
        inferenceUsage: ledger.snapshot(),
        // The exploration findings are model-authored (ask, files, notes and the
        // recorded tool-call arguments) and are persisted here, before the plan
        // stage, so they bypass model-stage sanitization: strip NUL and the other
        // C0 controls on the way into the contextSummary jsonb (dispatch#1130).
        contextSummary: sanitizeModelJson({
          commentCount: comments.length,
          repositorySources: repositoryContext.sources,
          repositoryQueries: repositoryContext.queries,
          repositoryBytes: repositoryContext.bytes,
          relatedWorkQueries: exploration.relatedWorkQueries,
          relatedWorkRefs: exploration.relatedWorkRefs,
          stages: stageBindings,
          evidence: summarizeEvidenceForPersistence(evidence),
          exploration: {
            // The effective exploration-stage model binding (#1789); the plan
            // stage's model stays the run row's `model` column.
            model: config.exploreModel,
            budget: config.exploration,
            files: exploration.files,
            ask: exploration.ask,
            sources: exploration.sources,
            bytes: exploration.bytes,
            toolCalls: exploration.toolCalls,
            // What the investigation could not establish (dispatch#1452):
            // machine-readable, so the run can be read back afterwards.
            gaps: exploration.gaps,
          },
        }),
      });
      stage = "explored";
    }

    // The citable view of the snapshot: rendered into the prompt, used to
    // enum-constrain evidence ids, and the set the plan is validated against.
    // It also carries what this run read at the pinned head, so an
    // already_done close's excerpts are checked against the files as fetched
    // (dispatch#1099). Held for this run only, never persisted.
    const pinnedContent = collectPinnedReadContent(evidence.headSha, [
      ...(repositoryContext.files ?? []),
      ...(exploration?.readContents ?? []),
    ]);
    const evidenceCatalog = buildEvidenceCatalog(evidence, pinnedContent);

    // Call LLM and validate the GroomingPlan against this run's evidence
    // (dispatch#1062). An answer that fails gets one repair turn, and one
    // failing only on non-load-bearing fields is degraded (dispatch#1126).
    // A rejected plan applies no mutation; its output and deterministic
    // errors (every attempt's) are kept on the run so the rejection can be
    // inspected.
    const modelStage = await runModelStage({
      callLLM: deps.callLLM,
      validateOutput: deps.validateOutput,
      llm: {
        baseUrl: config.llmBaseUrl!,
        apiKey: config.apiKey!,
        model: config.model,
        // #1972: the default effort; the repair turn inherits it with the
        // spread in model-stage.ts.
        reasoningEffort: config.reasoningEffort ?? undefined,
        responseFormat: config.responseFormat,
        prompt: context,
        timeoutMs: config.timeoutMs,
        explorationFindings: exploration?.findings,
        maxFindingsBytes: config.planWindow.maxFindingsBytes ?? undefined,
        // #1789: the plan stage's declared window bounds its COMPLETE
        // request; the repair turn carries it too.
        stageWindow: config.planWindow,
        evidenceCatalog,
        sessionId,
        stage: "planning",
        report: reportInference,
      },
      catalog: evidenceCatalog,
      deadline: leaseExpiresAt - LEASE_APPLY_RESERVE_MS,
      investigation: exploration ? exploration.gaps : null,
      onRepairBudget: (effectiveTimeoutMs) => ledger.observeRepairBudget(effectiveTimeoutMs),
    });
    const { rawOutput, validation } = modelStage;
    contextWarnings.push(...modelStage.warnings);
    if (!validation.valid) {
      await updateGroomingRunRecord(deps.prisma, groomingRun.id, {
        rawOutput,
        validationErrors: validation.errors ?? [],
        inferenceUsage: ledger.snapshot(),
      }).catch(() => {
        /* the validation failure below is the error that matters */
      });
      throw new Error(`Groomer output validation failed: ${validation.errors?.join(", ")}`);
    }

    const plan = validation.plan!;

    // Record structured alias-resolution warnings for observability
    if (validation.resolutions && validation.resolutions.length > 0) {
      for (const r of validation.resolutions) {
        contextWarnings.push(`enum:${r.field}: resolved '${r.rawValue}' -> '${r.resolvedValue}' via ${r.source}`);
      }
    }

    // The diff this plan would write, computed against the issue the model
    // analyzed (the snapshot's live state). The apply-time preconditions
    // below guarantee live state still equals it before anything is written,
    // so this is also the diff from current state. The close and ready
    // policies are applied here: a close or ready promotion they reject is
    // withheld and the plan lands as backlog (dispatch#1063).
    const diff = computeMutationDiff({ plan, live: analyzed, catalog: evidenceCatalog });
    // Legacy GroomerOutput view of what is applied: the mutation path below
    // and existing run/history consumers read this shape.
    const output = diff.output;

    // Lane-availability backlog hold (#1955): an issue routed to the configured
    // backlog lane because its stored lane is unavailable under a "backlog"
    // fallback policy keeps its stored classification. The groom still triages
    // it (labels, readiness, summary), but every lane write is pinned to the
    // stored lane so normal routing returns to it when the lane is available
    // again. The model's proposed lane stays recorded in this run's rawOutput
    // and validatedOutput for audit only.
    const backlogLaneHold =
      candidate.laneRoutedToBacklog === true && candidate.currentLane != null
        ? assertValidLaneForWrite(candidate.currentLane)
        : null;
    if (backlogLaneHold != null) {
      output.lane = { ...output.lane, id: backlogLaneHold };
      // The application key hashes diff.lane, so the pin must ride there too:
      // a held groom and an ordinary groom of the same plan intend different
      // lane writes and must not share a replay identity.
      diff.lane = backlogLaneHold;
    }

    // mark_not_ready degrades instead of failing the run (dispatch#839). The
    // model is not obliged to emit notReadyReason, so a routine omission must
    // not 500 the whole run. Fallback order, best to worst:
    //  1. the model's notReadyReason (normal case),
    //  2. this run's own summary — it is about to be written to
    //     groomingSummary anyway and already reads like a not-ready reason.
    //     This is the common case for a first-time groom, where the issue has
    //     no prior summary; without it the action would persist with no
    //     reason, buildGroomingStateExclusionWhere would not engage, and the
    //     24h cooldown would be the only guard again (the re-groom treadmill
    //     #831 removed),
    //  3. the issue's existing groomingSummary,
    //  4. nothing — persist the action without a reason.
    let notReadyReason = output.notReadyReason?.trim() || undefined;
    if (output.nextGroomingAction === "mark_not_ready") {
      if (!notReadyReason && output.summary?.trim()) {
        notReadyReason = output.summary.trim();
        console.warn(
          `[groomer] ${candidate.repoFullName}#${candidate.number}: mark_not_ready omitted notReadyReason; used this run's summary: ${notReadyReason}`,
        );
      } else if (!notReadyReason && candidate.groomingSummary?.trim()) {
        notReadyReason = candidate.groomingSummary.trim();
        console.warn(
          `[groomer] ${candidate.repoFullName}#${candidate.number}: mark_not_ready omitted notReadyReason; fell back to existing groomingSummary: ${notReadyReason}`,
        );
      } else if (!notReadyReason) {
        console.warn(
          `[groomer] ${candidate.repoFullName}#${candidate.number}: mark_not_ready omitted notReadyReason and has no summary to fall back on; persisting the action without a reason`,
        );
      }
      // The fallback above may replace the plan's own notReadyReason text
      // (dispatch#1461): the application key must carry the text the issue
      // row will actually hold, so a re-groom whose persisted fallback
      // changed is applied rather than replayed.
      diff.persistedReason = notReadyReason ?? null;
    }

    const applicationKey = computeApplicationKey({
      repoFullName: candidate.repoFullName,
      issueNumber: candidate.number,
      plan,
      diff,
    });

    for (const [what, reasons] of Object.entries(diff.withheld)) {
      const withheldName =
        what === "close" ? "the already_done close" : what === "ready" ? "the ready promotion" : "the decomposition";
      contextWarnings.push(`apply: withheld ${withheldName}: ${reasons!.join("; ")}`);
    }

    // Post-condition invariant (dispatch#941): exactly one status/* label.
    // computeMutationDiff enforces it on the final label set.
    let newLabels = diff.labelsAfter;

    // Build mutationPlan
    const mutationPlan: Record<string, unknown> = {
      labelsToAdd: output.labelsToAdd,
      labelsToRemove: output.labelsToRemove,
      lane: output.lane,
      summary: output.summary ?? null,
      notReadyReason: notReadyReason ?? null,
      willComment: diff.comment !== null,
      commentHeld: held,
      commentHoldReason: engagement.engaged ? engagementReason : undefined,
      externalParticipants: engagement.participants,
      willCloseIssue: diff.close,
      willCreateChildren: diff.children !== null,
      titleRewritten: diff.title !== null,
      originalTitle: diff.title !== null ? analyzed.title : undefined,
      proposedTitle: diff.title ?? undefined,
      bodyEnriched: diff.body !== null,
      proposedBody: diff.body !== null ? output.proposedBody : undefined,
      ...(output.proposedBody !== undefined && diff.body === null ? { bodySkippedReason: diff.bodySkippedReason } : {}),
      planSchemaVersion: plan.schemaVersion,
      evidenceDigest: plan.evidence.evidenceDigest,
      readiness: plan.readiness,
      closeRecommendation: plan.mutations.close,
      releaseSignal: diff.releaseSignal,
      applicationKey,
      ...(Object.keys(diff.withheld).length > 0 ? { withheld: diff.withheld } : {}),
    };

    // Persist stage planned. contextWarnings is written again so the model
    // stage's repair and degradation warnings (dispatch#1126) stay on the run.
    await updateGroomingRunRecord(deps.prisma, groomingRun.id, {
      stage: "planned",
      rawOutput,
      contextWarnings: [...contextWarnings, ...(exploration?.warnings ?? [])],
      inferenceUsage: ledger.snapshot(),
      validatedOutput: plan,
      labelsToAdd: output.labelsToAdd,
      labelsToRemove: output.labelsToRemove,
      labelsAfter: newLabels,
      // Fail-closed lane stamp (#1588): an unknown lane id is never recorded.
      // The stamp is the newly assigned configured lane and the applied path
      // rewrites Issue.currentLane with it, which repairs a row that still
      // holds a retired id; an in-flight row never reaches this stage — the
      // run refused before the model call (#1772).
      laneAfter: assertValidLaneForWrite(output.lane.id),
      mutationPlan,
      commentBodyPreview: diff.comment?.slice(0, 500) ?? null,
    });
    stage = "planned";

    const result = (extra: Partial<GroomerRunResult>): GroomerRunResult => ({
      candidateNumber: candidate.number,
      repoFullName: candidate.repoFullName,
      dryRun,
      mode,
      ...(observe && observeDisposition !== null ? { observeDisposition } : {}),
      output,
      plan,
      plannedLabels: newLabels,
      groomingRunId: groomingRun.id,
      contextWarnings,
      mutationPlan,
      ...extra,
    });

    // Precondition validation (dispatch#1063): immediately before the first
    // write, re-read the live issue, recent comments and the default-branch
    // head, and check the evidence this plan was built on still holds. Dry
    // runs run the same read-only checks.
    const reader: PreconditionReader = {
      recapture: () =>
        deps.collectEvidence({ repoFullName: candidate.repoFullName, issueNumber: candidate.number, comments }),
      fetchRecentComments: async (max) =>
        (await deps.fetchComments(candidate.repoFullName, candidate.number, max, "desc")).map(
          (comment): LiveComment => ({
            id: comment.id ?? null,
            author: comment.author,
            createdAt: comment.createdAt,
            body: comment.body,
            url: comment.url ?? null,
          }),
        ),
      compareCommits: (base, head) => (deps.compareCommits ?? compareCommits)(candidate.repoFullName, base, head),
      searchCode: (repo, query, limit) => (deps.searchCode ?? searchRepositoryCode)(repo, query, limit),
      fetchCommitDate: (repo, sha) => (deps.fetchCommitDate ?? fetchCommitDate)(repo, sha),
    };
    const preconditions = await validateApplyPreconditions(
      {
        repoFullName: candidate.repoFullName,
        issueNumber: candidate.number,
        evidence,
        evidenceWindowStart,
        plan,
        repositoryQueries: repositoryContext.queries,
        repositoryEmptyQueries: repositoryContext.emptyQueries,
        explorationRan: exploration !== null,
        explorationToolCalls: exploration ? explorationCallsForFreshness(exploration.toolCalls) : [],
      },
      reader,
    );
    const preconditionRecord = { ok: preconditions.ok, checks: preconditions.checks };
    mutationPlan.preconditions = preconditionRecord;
    const store = deps.applicationStore ?? makePrismaApplicationStore(deps.prisma);
    const validationFields = {
      applicationKey,
      preconditions: preconditionRecord,
      preconditionFailures: preconditions.failures,
      mutationPlan,
    };
    // The reply gate is one comment policy for both the write path and the
    // observe disposition, so observe always sees the eligibility auto would.
    const commentPolicy = (held || suppressed)
      ? {
          mode: "hold" as const,
          reason: engagementReason,
          detail: engagement.participants
            .filter((participant) => !participant.trusted)
            .map((participant) => `untrusted: ${participant.login || "unknown"} (${participant.reason})`)
            .join("; ") || "trust assessment failed; no participants available",
        }
      : undefined;

    if (dryRun) {
      const existing = preconditions.ok ? await store.find(applicationKey) : null;
      const unreadable = preconditions.checks.some((c) => c.status === "unverifiable");
      const applyOutcome = !preconditions.ok
        ? unreadable
          ? "unverifiable"
          : "stale"
        : existing?.status === "applied"
          ? "would_replay"
          : "dry_run";
      mutationPlan.applyOutcome = applyOutcome;
      // The durable would-disposition (#1542): auto mode would have written
      // only when the preconditions held and this exact plan had not already
      // been applied (a replay writes nothing new). Comment eligibility is
      // the shared gate decision (resolveCommentGate), so a cooldown skip or
      // an already-posted comment is a no-op, and a held reply — including a
      // prior pending reply — is a refusal to speak, not a mutation.
      if (observe) {
        // The gate is only consulted when the preconditions hold: a stale or
        // unverifiable plan is a refusal regardless of comment eligibility,
        // and a failed cooldown read must not erase that decided receipt.
        const commentGate =
          preconditions.ok && diff.comment
            ? await resolveCommentGate({
                applicationKey,
                priorComment: readSteps(existing?.steps).comment,
                recentComments: preconditions.recentComments,
                commentPolicy,
                force: options.force === true,
                commentCooldownHours: config.commentCooldownHours,
                issueId: candidate.id,
                hasRecentComment: (issueId, since) => store.hasRecentComment(issueId, since),
              })
            : null;
        const commentWouldPost = diff.comment !== null && commentGate === null;
        observeDisposition = deriveObserveDisposition({
          applyOutcome,
          wouldMutate: wouldMutate({
            labelsStep: diff.labelsStep,
            labelsBefore: diff.labelsBefore,
            comment: diff.comment,
            commentWouldPost,
            close: diff.close,
            children: diff.children !== null,
            title: diff.title,
            body: diff.body,
          }),
          inFlight: false,
          snapshotUnreadable: false,
          commentHeldOnly: commentGate?.status === "held",
        });
      }
      await completeRun({
        status: "dry_run_completed",
        stage: "planned",
        ...validationFields,
        applyOutcome,
        ...(observe ? { observeDisposition } : {}),
      });
      return result({ dryRun: true });
    }

    if (!preconditions.ok) {
      // Stale or unverifiable evidence: apply zero grooming mutations.
      // - Stale (live state changed): the grooming fields are left untouched,
      //   so the issue stays exactly as eligible as when this run selected it
      //   and is re-groomed promptly on the fresh evidence.
      // - Unverifiable (a live read failed, or could not be completed): the
      //   issue also backs off, so an unreadable issue cannot win selection
      //   every tick. A run with both counts as unverifiable.
      const unreadable = preconditions.checks.some((c) => c.status === "unverifiable");
      const outcome = unreadable ? "unverifiable" : "stale";
      const stale: Record<string, unknown> = { outcome, preconditionFailures: preconditions.failures };
      if (unreadable) {
        unreadableBackoffWritten = true;
        Object.assign(stale, await backOffUnreadableIssue(deps, candidate.id));
      }
      const failed = preconditions.checks.filter((c) => c.status === "changed" || c.status === "unverifiable");
      const staleRun = await deps.prisma.agentRun.create({
        data: {
          agentName: "hosted-groomer",
          runType: "groom",
          status: "completed",
          startedAt: new Date(),
          finishedAt: new Date(),
          summary: `No mutations applied: preconditions failed (${failed.map((c) => c.name).join(", ")})`,
          issueId: candidate.id,
          touchedIssueUrls: [candidate.url],
        },
      });
      await deps.prisma.auditLog.create({
        data: {
          actor: "hosted-groomer",
          action: "groom",
          repoFullName: candidate.repoFullName,
          issueNumber: candidate.number,
          beforeLabels: candidate.labels,
          afterLabels: candidate.labels,
          success: true,
          notes: JSON.stringify({ outcome, preconditionFailures: preconditions.failures }),
        },
      });
      await completeRun({
        status: outcome,
        stage: "validated",
        ...validationFields,
        applyOutcome: outcome,
        appliedMutations: stale,
        errorMessage: `Apply preconditions failed: ${preconditions.failures.join("; ")}`,
        retryable: true,
        agentRunId: staleRun.id,
      });
      return result({ appliedMutations: stale });
    }

    stage = "validated";

    // Write mode: apply the diff idempotently, lowest impact first.
    const github: ApplierGitHub = {
      updateLabels: deps.updateLabels,
      addComment: deps.addComment,
      updateTitleAndBody: deps.updateTitleAndBody,
      closeIssue: deps.closeIssue,
      addLabel: deps.addLabel,
      // The GitHub client returns `html_url`; the applier wants `url`.
      createIssue: async (repoFullName, input) => {
        const created = await deps.createIssue(repoFullName, input);
        return { number: created.number, url: created.html_url };
      },
      fetchRecentComments: (_repo, _number, max) => reader.fetchRecentComments(max),
    };
    const applied = await applyGroomingMutations(
      {
        repoFullName: candidate.repoFullName,
        issueNumber: candidate.number,
        issueId: candidate.id,
        parentUrl: candidate.url,
        groomingRunId: groomingRun.id,
        applicationKey,
        diff,
        recentComments: preconditions.recentComments,
        force: options.force === true,
        commentCooldownHours: config.commentCooldownHours,
        commentPolicy,
        provenance: "hosted-groomer",
      },
      github,
      store,
    );
    const appliedMutations = describeApplication(applied, diff.withheld);

    if (applied.steps.comment?.status === "held") {
      if (held) {
        try {
          await holdPendingReply(deps.prisma, {
            applicationKey,
            repoFullName: candidate.repoFullName,
            issueNumber: candidate.number,
            issueId: candidate.id,
            groomingRunId: groomingRun.id,
            commentBody: diff.comment ?? "",
            reason: engagementReason,
            trustContext: { participants: engagement.participants },
          });
        } catch (error) {
          const warning = "reply_gate: failed to persist pending reply";
          contextWarnings.push(warning);
          console.warn(`[groomer] ${candidate.repoFullName}#${candidate.number}: ${warning}`, error);
          try {
            await deps.prisma.auditLog.create({
              data: {
                actor: "hosted-groomer",
                action: "groomer_reply_hold_write_failed",
                repoFullName: candidate.repoFullName,
                issueNumber: candidate.number,
                issueId: candidate.id,
                beforeLabels: analyzed.labels,
                afterLabels: applied.labels,
                success: false,
                errorMessage: error instanceof Error ? error.message : String(error),
                notes: JSON.stringify({ applicationKey, reason: engagementReason, participants: engagement.participants }),
              },
            });
          } catch (auditError) {
            console.warn(`[groomer] ${candidate.repoFullName}#${candidate.number}: failed to audit pending reply hold write failure`, auditError);
          }
        }
      }
      if (held || suppressed) {
        const action = held ? "groomer_reply_held" : "groomer_reply_suppressed";
        try {
          await deps.prisma.auditLog.create({
            data: {
              actor: "hosted-groomer",
              action,
              repoFullName: candidate.repoFullName,
              issueNumber: candidate.number,
              issueId: candidate.id,
              beforeLabels: analyzed.labels,
              afterLabels: applied.labels,
              success: true,
              notes: JSON.stringify({ applicationKey, reason: engagementReason, participants: engagement.participants }),
            },
          });
        } catch (error) {
          const warning = `reply_gate: failed to write ${action} audit entry`;
          contextWarnings.push(warning);
          console.warn(`[groomer] ${candidate.repoFullName}#${candidate.number}: ${warning}`, error);
        }
      }
    }

    if (applied.outcome === "failed") {
      // The first needed write failed and nothing landed: fail the run
      // (retryable) with the step results kept on it.
      await updateGroomingRunRecord(deps.prisma, groomingRun.id, {
        ...validationFields,
        applyOutcome: "failed",
        appliedMutations,
      }).catch(() => {
        /* the failure below is the error that matters */
      });
      throw new Error(`Grooming mutation failed at ${applied.failure!.step}: ${applied.failure!.error}`);
    }

    if (applied.outcome === "busy") {
      // Another attempt claimed this exact application moments ago and has
      // not finished. Nothing is written, not even the cooldown stamp, so the
      // issue is retried once that claim completes or ages out.
      const busy: Record<string, unknown> = { outcome: "busy", claimedByRunId: applied.claimedByRunId };
      const busyRun = await deps.prisma.agentRun.create({
        data: {
          agentName: "hosted-groomer",
          runType: "groom",
          status: "completed",
          startedAt: new Date(),
          finishedAt: new Date(),
          summary: "No mutations applied: this plan application is in progress in another run",
          issueId: candidate.id,
          touchedIssueUrls: [candidate.url],
        },
      });
      await completeRun({
        status: "completed",
        stage: "skipped",
        ...validationFields,
        applyOutcome: "busy",
        appliedMutations: busy,
        retryable: true,
        agentRunId: busyRun.id,
      });
      return result({ appliedMutations: busy });
    }

    if (applied.outcome === "replayed") {
      // This exact application already landed: lane history and the applier's
      // writes are never repeated. Only the local cooldown stamp moves, so the
      // same plan is not re-billed every scheduler tick. Two local columns a
      // replay may still write: the release-signal projection and the verdict
      // summary (dispatch#1470) — both are persisted after the application
      // finalizes, so a failed issue update on the fresh path would otherwise
      // leave them missing or stale forever; every same-key retry replays and
      // returns here. The projection heal is bounded: only an empty column, or
      // one holding a projection this application supersedes (an older
      // appliedAt); never a projection a newer application already owns. A
      // clear (this application carries no signal) writes the same
      // provenance-carrying tombstone the fresh path writes (dispatch#1487), so
      // it is never mistaken for an unwritten column by a later replay of an
      // older key.
      const replayData: Record<string, unknown> = {
        groomedAt: new Date(),
        groomedBy: "hosted-groomer",
        groomingRetryAfter: null,
      };
      const storedProjection = await deps.prisma.issue.findUnique({
        where: { id: candidate.id },
        select: { releaseSignal: true, groomingSummary: true },
      });
      const stored = readProjectionProvenance(storedProjection?.releaseSignal);
      const storedIsCurrent = stored?.applicationKey === applicationKey;
      const storedIsNewer =
        !!stored &&
        !storedIsCurrent &&
        !!stored.appliedAt &&
        !!applied.appliedRecordedAt &&
        stored.appliedAt >= applied.appliedRecordedAt;
      // The heal writes the projection this application owns, in whichever
      // shape that application owns it: a set projection, or — when the
      // application carried no signal — the provenance-carrying tombstone
      // (dispatch#1487). The tombstone is written even when the column is
      // empty, because an empty column is exactly what a lost clear leaves
      // behind: without the tombstone that lost clear carried no ownership
      // evidence, so a later replay of an older signal-bearing key could not
      // tell it apart from an unwritten column and re-asserted the stale
      // signal. The ordering checks above remain the only guard — a
      // projection this application already owns, or one a newer application
      // owns, is never rewritten.
      //
      // The heal stamps the application's recorded applied-at, never wall
      // clock time: ownership time is what orders two applications against
      // each other, and a wall-clock stamp would outrank every recorded
      // applied-at and block a newer application's own repair. Without a
      // recorded applied-at there is no ordering key at all, so nothing is
      // written (the application's `updatedAt` is non-nullable, so this
      // only ever guards hand-written or corrupt rows).
      if (applied.appliedRecordedAt !== null && !storedIsCurrent && !storedIsNewer) {
        const healProvenance = {
          groomingRunId: applied.claimedByRunId ?? groomingRun.id,
          applicationKey,
          appliedAt: applied.appliedRecordedAt,
        };
        replayData.releaseSignal = diff.releaseSignal
          ? { ...diff.releaseSignal, provenance: healProvenance }
          : clearedReleaseSignalProjection(healProvenance);
      }
      // The summary heal (#1470): the verdict summary is part of the application
      // key, so the replaying run's text is exactly the text this application
      // persists — a replay never carries a different verdict's summary. The
      // column has no ownership provenance (an operator groom-route write or a
      // newer verdict may hold its text), so the heal stays bounded to the
      // empty column: it recovers the write the fresh path lost and never
      // overwrites text that is already there.
      if (output.summary && !storedProjection?.groomingSummary) {
        replayData.groomingSummary = output.summary;
      }
      // #1472: a replay is a fresh validation of the same verdict against
      // current evidence — this run collected its evidence, built the plan,
      // and the apply-time preconditions verified that evidence against the
      // live state — so the freshness baseline re-anchors here exactly as an
      // applied outcome re-anchors it. This is what clears a stale mark:
      // without the clear the selector's stale branch keeps bypassing the
      // cooldown and the blocked/not-ready parking and re-offers the row
      // forever; clearing without re-anchoring would not help either, since
      // the same invalidation (fingerprint behind, dependency set moved, head
      // ahead of the verified sha) would just re-mark the row on the next
      // freshness pass. The builder never throws: on a recording failure the
      // columns reset to unknown with the mark cleared, the same fallback the
      // applied path uses.
      Object.assign(
        replayData,
        await freshnessBaselineIssueData(deps.prisma, {
          groomingRunId: groomingRun.id,
          repoFullName: candidate.repoFullName,
          issueNumber: candidate.number,
          evidence,
          candidate,
          // A replayed application wrote nothing: the current state is the
          // evidence state, and the applier reports the labels as the analysis
          // found them (title/body null → the evidence snapshot is the truth).
          labelsAfter: applied.labels,
          closed: applied.closed,
          evidenceWindowStart,
          repositoryQueries: repositoryContext.queries,
          repositoryEmptyQueries: repositoryContext.emptyQueries,
          explorationRan: exploration !== null,
          explorationToolCalls: exploration ? explorationCallsForFreshness(exploration.toolCalls) : [],
          citations: plan.citations,
          blockedDependencyKeys:
            output.nextGroomingAction === "mark_blocked" ? typedVerdictDependencyKeys(plan, evidenceCatalog) : [],
        }),
      );
      // Same live-head verification as the applied path: the preconditions
      // just checked the pinned evidence against the live head.
      const replayHead = preconditions.checks.find((c) => c.name === "head");
      if (replayData.groomedIssueFingerprint && replayHead?.status === "passed" && preconditions.liveHeadSha) {
        replayData.groomingVerifiedSha = preconditions.liveHeadSha;
      }
      await deps.prisma.issue.update({
        where: { id: candidate.id },
        data: replayData,
      });
      const replayRun = await deps.prisma.agentRun.create({
        data: {
          agentName: "hosted-groomer",
          runType: "groom",
          status: "completed",
          startedAt: new Date(),
          finishedAt: new Date(),
          summary: `No mutations applied: plan application already applied${applied.claimedByRunId ? ` by run ${applied.claimedByRunId}` : ""}`,
          issueId: candidate.id,
          touchedIssueUrls: [candidate.url],
        },
      });
      await deps.prisma.auditLog.create({
        data: {
          actor: "hosted-groomer",
          action: "groom",
          repoFullName: candidate.repoFullName,
          issueNumber: candidate.number,
          beforeLabels: analyzed.labels,
          afterLabels: analyzed.labels,
          success: true,
          notes: JSON.stringify({ outcome: "replayed", applicationKey }),
        },
      });
      await completeRun({
        status: "completed",
        stage: "applied",
        ...validationFields,
        applyOutcome: "replayed",
        appliedMutations,
        agentRunId: replayRun.id,
        commentUrl: applied.commentUrl,
      });
      return result({ appliedMutations });
    }

    newLabels = applied.labels;

    // Update issue grooming fields
    const issueData: Record<string, unknown> = {
      groomedAt: new Date(),
      groomedBy: "hosted-groomer",
      currentLane: assertValidLaneForWrite(output.lane.id),
      groomingRetryAfter: null,
    };
    if (output.summary) issueData.groomingSummary = output.summary;
    // #1453: an applied verdict is the issue's only current grooming
    // explanation. Each verdict owns exactly one persisted reason field
    // (needs_info/human_question → needsInfoReason, needs_info with an
    // incomplete investigation → notReadyReason via mark_not_ready (#1557),
    // blocked → blockedReason, backlog → notReadyReason). The owned field is replaced only when this verdict
    // carries text — a verdict never erases its own current reason without
    // a replacement — and every reason field owned by a different verdict
    // is superseded and cleared, so a promote_to_ready (or any verdict
    // change) cannot leave legacy needs-info text contradicting the board.
    // Failed, rejected, dry-run and replayed applications returned above
    // and never reach this write. dependencyBlockReason is a read-time
    // annotation of open blockers, not groomer verdict state, and stays.
    const verdictAction = output.nextGroomingAction;
    if (verdictAction === "mark_needs_info") {
      if (output.needsInfoReason) issueData.needsInfoReason = output.needsInfoReason;
    } else {
      issueData.needsInfoReason = null;
    }
    if (verdictAction === "mark_blocked") {
      if (output.blockedReason) issueData.blockedReason = output.blockedReason;
    } else {
      issueData.blockedReason = null;
    }
    if (verdictAction === "mark_not_ready") {
      if (notReadyReason) issueData.notReadyReason = notReadyReason;
    } else {
      issueData.notReadyReason = null;
    }
    // An already_done verdict has no pending next action; clearing it keeps
    // a closed issue from advertising the superseded verdict as pending.
    issueData.nextGroomingAction = verdictAction ?? null;
    // Durable semantic-only release projection (dispatch#1481): the latest
    // applied groom owns it wholesale (set or cleared); provenance ties it to
    // the grooming result that produced it; it never means delivered/shipped.
    // A clear persists a provenance-carrying tombstone rather than a bare
    // null (dispatch#1487), so the replay-time heal below can tell this
    // deliberate clear apart from its own lost write. Written on a fresh
    // applied outcome; a replay re-asserts it only to heal a lost or
    // superseded write (this write landing is not guaranteed — it happens
    // after the application finalized — see the replay path). The in-flight
    // refusal returns before this block (#1772), so a skipped run never owns
    // the projection.
    issueData.releaseSignal = diff.releaseSignal
      ? { ...diff.releaseSignal, provenance: { groomingRunId: groomingRun.id, applicationKey, appliedAt: new Date().toISOString() } }
      : clearedReleaseSignalProjection({ groomingRunId: groomingRun.id, applicationKey, appliedAt: new Date().toISOString() });
    // When the groomer closes the issue, mirror the closed state locally so
    // the selector stops considering it (state: "open" is the implicit filter)
    // and the next sync confirms what we just wrote. A close that did not
    // land leaves the issue open locally too, so it can be retried.
    if (applied.closed) {
      issueData.state = "closed";
      issueData.closedAt = new Date();
    }

    // Freshness baseline (#1064): the evidence this applied result was
    // validated against, including the post-apply state Dispatch actually
    // wrote (a partial application records only what landed), so the
    // groomer's own writes never read back as an external change.
    Object.assign(
      issueData,
      await freshnessBaselineIssueData(deps.prisma, {
        groomingRunId: groomingRun.id,
        repoFullName: candidate.repoFullName,
        issueNumber: candidate.number,
        evidence,
        candidate,
        appliedTitle: applied.title ?? undefined,
        appliedBody: applied.body ?? undefined,
        labelsAfter: applied.labels,
        closed: applied.closed,
        evidenceWindowStart,
        repositoryQueries: repositoryContext.queries,
        repositoryEmptyQueries: repositoryContext.emptyQueries,
        explorationRan: exploration !== null,
        explorationToolCalls: exploration ? explorationCallsForFreshness(exploration.toolCalls) : [],
        citations: plan.citations,
        // #1459: a mark_blocked verdict's typed, evidence-grounded dependencies
        // become part of the baseline's anchor, so a later closure of the real
        // blocker can invalidate the parked result even when the body names
        // nothing. Non-blocked verdicts pass none.
        blockedDependencyKeys:
          verdictAction === "mark_blocked" ? typedVerdictDependencyKeys(plan, evidenceCatalog) : [],
      }),
    );
    // The preconditions just verified the evidence against the live head.
    const head = preconditions.checks.find((c) => c.name === "head");
    if (issueData.groomedIssueFingerprint && head?.status === "passed" && preconditions.liveHeadSha) {
      issueData.groomingVerifiedSha = preconditions.liveHeadSha;
    }

    await updateIssueWithUndoSnapshots(deps.prisma, {
      issueId: candidate.id,
      applicationKey,
      groomingRunId: groomingRun.id,
      repoFullName: candidate.repoFullName,
      issueNumber: candidate.number,
      provenance: "hosted-groomer",
      // The application outcome the snapshot rows describe: this local write
      // lands under an `applied`, `partial`, or `noop` application alike, and
      // the persisted outcome column says which (#1770 review).
      outcome: applied.outcome,
      data: issueData,
    });

    // Create IssueLane history row. A lane-availability backlog hold (#1955)
    // does not reclassify: the groom preserves the stored lane, so no new
    // classification verdict is recorded and the stored lane stays the newest
    // history row (consistent with the pinned Issue.currentLane write above).
    if (backlogLaneHold == null) {
      await deps.prisma.issueLane.create({
        data: {
          issueId: candidate.id,
          lane: output.lane.id,
          confidence: output.lane.confidence,
          reason: output.lane.reason,
          model: config.model,
        },
      });
    }

    const partial = applied.outcome === "partial";
    const partialMessage = partial
      ? `Grooming partially applied: ${applied.failure!.step} failed (${applied.failure!.error}); later steps were not attempted`
      : null;

    // Create AgentRun row
    const agentRun = await deps.prisma.agentRun.create({
      data: {
        agentName: "hosted-groomer",
        runType: "groom",
        status: "completed",
        startedAt: new Date(),
        finishedAt: new Date(),
        summary: output.summary ?? null,
        ...(partialMessage ? { errorMessage: partialMessage } : {}),
        issueId: candidate.id,
        touchedIssueUrls: [candidate.url],
      },
    });

    // Create AuditLog entry
    await deps.prisma.auditLog.create({
      data: {
        actor: "hosted-groomer",
        action: "groom",
        repoFullName: candidate.repoFullName,
        issueNumber: candidate.number,
        beforeLabels: analyzed.labels,
        afterLabels: applied.labels,
        success: true,
        ...(partialMessage ? { errorMessage: partialMessage } : {}),
      },
    });

    // Record the status move the grooming plan actually made (#1202). The
    // labels only reach the issue cache on the next sync, so without this the
    // groomer's own transition would first be observable as a `sync` event and
    // a claim-to-merge read could not tell who moved the card. The shared
    // guard decides what counts: a plan whose application changed no
    // `status/*` label (a `noop`, or a `partial` that landed something else
    // first) records nothing rather than a row with identical from/to. Quiet
    // by design: a grooming run that already landed its mutations must not
    // fail over an evidence row, and a replayed application records nothing
    // because this branch is only reached the first time the application key
    // lands.
    await recordStatusTransitionQuietly(
      deps.prisma,
      {
        issueId: candidate.id,
        repoFullName: candidate.repoFullName,
        issueNumber: candidate.number,
        kind: "status_changed",
        source: "hosted-groomer",
        actor: "hosted-groomer",
        before: analyzed.labels,
        after: applied.labels,
        metadata: { groomingRunId: groomingRun.id, applicationKey },
      },
      "hosted-groomer",
    );

    // A close is a separate fact from the status label that goes with it, and
    // the next sync can never observe this one: the close above is mirrored
    // into the cache in the same run, so by the time sync looks the issue is
    // already closed there. Recorded under the application key so a retry of
    // the same plan collapses onto one row. Independent of the transition
    // above — a plan that closes without moving the status label still
    // records the close, and records no `status_changed`.
    if (applied.closed) {
      await recordLifecycleEventQuietly(
        deps.prisma,
        {
          issueId: candidate.id,
          repoFullName: candidate.repoFullName,
          issueNumber: candidate.number,
          kind: "issue_closed",
          source: "hosted-groomer",
          actor: "hosted-groomer",
          toStatus: lifecycleStatusLabel(applied.labels),
          dedupeKey: lifecycleDedupeKey(
            "hosted-groomer",
            candidate.repoFullName,
            candidate.number,
            "issue_closed",
            applicationKey,
          ),
          metadata: { groomingRunId: groomingRun.id, applicationKey },
        },
        "hosted-groomer",
      );
    }

    // Complete GroomingRun. A partial application is explicit in history
    // and retryable: every landed step is recorded, so a retry of the same
    // application replays them instead of repeating them.
    await completeRun({
      status: partial ? "partial" : "completed",
      stage: "applied",
      ...validationFields,
      applyOutcome: applied.outcome,
      appliedMutations,
      agentRunId: agentRun.id,
      commentUrl: applied.commentUrl,
      labelsAfter: applied.labels,
      ...(partial ? { errorMessage: partialMessage, retryable: true } : {}),
    });

    return result({ plannedLabels: newLabels, appliedMutations });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown groomer error";

    if (stage === "lease_acquisition" && error instanceof IssueMutationBusyError) {
      await completeRun({
        status: "deferred", stage, errorMessage: null, retryable: true,
      });
      return null;
    }

    // Complete GroomingRun as failed
    try {
      await completeRun({
        status: "failed",
        stage,
        errorMessage: message,
        retryable: true,
        // In observe mode a failed run records an unavailable assessment,
        // not a disposition: the would-decision never completed (#1542).
        ...(observe ? { observeDisposition: "assessment_unavailable" as ObserveDisposition } : {}),
      });
    } catch {
      // Don't mask the original error
    }

    // A dry run writes nothing to the issue, as with the unreadable backoff.
    if (!dryRun && !unreadableBackoffWritten) {
      await backOffFailedRun(deps, candidate.id, groomingRun.id);
    }

    await deps.prisma.agentRun.create({
      data: {
        agentName: "hosted-groomer",
        runType: "groom",
        status: "failed",
        startedAt: new Date(),
        finishedAt: new Date(),
        errorMessage: message,
        issueId: candidate.id,
        touchedIssueUrls: [candidate.url],
      },
    });
    await deps.prisma.auditLog.create({
      data: {
        actor: "hosted-groomer",
        action: "groom",
        repoFullName: candidate.repoFullName,
        issueNumber: candidate.number,
        beforeLabels: candidate.labels,
        afterLabels: candidate.labels,
        success: false,
        errorMessage: message,
      },
    });
    throw error;
  } finally {
    // #1362: release only a row THIS run minted, and then only while it still
    // carries the exact receipt ({id, claimToken, renewedAt}) acquired above.
    // Two fences, matching the claim route's supersede cleanup: the mint gate
    // skips a plain renewal (whose row belongs to the live attempt that minted
    // it), and the CAS delete keeps a stale run — e.g. one whose groomer lock
    // was reclaimed after heartbeats stopped — from destroying a newer
    // attempt's re-stamped/rotated row. A mismatched fence deletes 0 rows and
    // leaves the row TTL-bounded: `expiredAt` was pushed forward by
    // GROOMER_LEASE_TTL_MS, after which the row is no longer an active lease
    // (findActiveLeasesForIssue filters on expiry) and the claim route's
    // expired-lease recovery purges it. A non-force worker claim can
    // therefore see such a lease as an active conflict for at most that
    // window.
    if (lease && leaseMintedByThisRun) await deps.releaseLeaseIfUnchanged(lease);
  }
}

/**
 * The model the exploration stage asks under for the ledger's binding record
 * (#1790). #1789 gives exploration its own optional model binding
 * (`DISPATCH_GROOMER_EXPLORE_MODEL`, resolved into `config.exploreModel`);
 * until that lands, and on configs that do not carry it, exploration asks
 * for the run's model. Read defensively so the record stays correct across
 * that merge in either order — the per-call records always carry the model
 * each stage actually requested.
 */
function explorationBindingOf(config: ReturnType<typeof getHostedGroomerConfig>): string {
  const bound = (config as { exploreModel?: unknown }).exploreModel;
  return typeof bound === "string" && bound.trim() ? bound : config.model;
}

function candidateSourceOf(candidate: { selectionReason?: string }): string {
  switch (candidate.selectionReason) {
    case "targeted":
    case "stale":
    case "admission_withheld":
    case "freshness_unknown":
      return candidate.selectionReason;
    default:
      return "selector";
  }
}

/** The three persisted-reason columns an undo snapshot can move. */
const UNDO_REASON_FIELDS = ["needsInfoReason", "blockedReason", "notReadyReason"] as const satisfies readonly UndoReasonField[];

/** The Issue-row columns an undo snapshot describes, as read at write time. */
type IssueUndoPreState = { currentLane: string | null } & { [F in UndoReasonField]: string | null };

/**
 * The lane/reason undo snapshots this Issue update actually lands (#1736).
 * `before` is the row as it stands at the write — never the lane the selector
 * observed — and a dimension is recorded only when the update moves it. A
 * reason that changes columns is two field-identified rows, never one
 * flattened text value; the after side mirrors the update payload's own
 * set-or-keep semantics, so a verdict that carries no text for its owned
 * column records nothing for it. `outcome` is the application outcome this
 * landing belongs to (`applied`, `partial`, or `noop`), so a landed move on a
 * noop application never reads as a fully applied one (#1770 review).
 */
export function buildIssueUndoSnapshots(
  before: IssueUndoPreState,
  data: Record<string, unknown>,
  outcome: string,
): UndoSnapshotRecord[] {
  const snapshots: UndoSnapshotRecord[] = [];
  if ("currentLane" in data) {
    const laneBefore = before.currentLane ?? null;
    const laneAfter = (data.currentLane as string | null | undefined) ?? null;
    if (laneBefore !== laneAfter) {
      snapshots.push({ stepName: "lane", outcome, laneBefore, laneAfter });
    }
  }
  for (const field of UNDO_REASON_FIELDS) {
    if (!(field in data)) continue;
    const reasonBefore = before[field] ?? null;
    const reasonAfter = (data[field] as string | null | undefined) ?? null;
    if (reasonBefore !== reasonAfter) {
      snapshots.push({ stepName: `reason:${field}`, outcome, reasonBefore, reasonAfter });
    }
  }
  return snapshots;
}

/**
 * Lands the run's Issue update behind a FOR UPDATE lock on the Issue row
 * (#1736): the pre-state is read under that same lock, so a concurrent writer
 * serializes behind this transaction and the read is exactly what the update
 * replaced (an unlocked read under READ COMMITTED could describe a value the
 * update never saw); an unknown pre-state aborts the whole write (retryable)
 * instead of recording an unknown as an empty one.
 *
 * The snapshot rows are recorded AFTER that transaction commits, in their own
 * best-effort transaction (#1770 review): the optional undo record must never
 * strand the ordinary groomer write. A snapshot failure that rolled the Issue
 * update back would lose the lane/reason move outright — the application is
 * already finalized, so the same-key retry takes the replay branch and does
 * not repeat lane/reason writes. This is a deliberately scoped best-effort
 * availability contract (#1736): every row describes only a landed move, but
 * NOT every landed move is guaranteed an inverse. Absence means unavailable,
 * never fabricated.
 *
 * Safety — never a consumable stale inverse — is durable even when the
 * snapshot store itself fails mid-record (#1770 review):
 *
 * - Coalescing into an existing same-key row requires continuity AND
 *   receipt-currentness: the stored row's `groomingRunId` must be the run
 *   holding the key's latest landing stamp. The stamp is written inside the
 *   Issue-update transaction below, so a landing that commits but whose
 *   snapshot recording fails — or whose run then dies before completing —
 *   still retires every older row: a retained row names a superseded run and
 *   stays non-coalescible and non-consumable. Replays and dry runs land
 *   nothing and never stamp.
 * - A row that fails either check is tombstoned (`invalidated = true`), not
 *   deleted. Deleting lost two facts: a failed delete left the stale row
 *   live while the live value could match its after side again, and a
 *   successful delete let a later landing re-create the key+dimension as
 *   though continuity never broke. A tombstone is permanent for that
 *   key+dimension: undo stays unavailable and is never re-recorded.
 * - A row carrying a different provenance is left untouched — one source
 *   never invalidates another's record.
 *
 * The applier records the `labels` dimension at its own confirmed GitHub
 * write. Exported for the direct storage-layer tests.
 */
export async function updateIssueWithUndoSnapshots(
  client: typeof prisma,
  input: UndoSnapshotBase & { data: Record<string, unknown>; outcome: string },
): Promise<void> {
  const before = await client.$transaction(async (tx) => {
    // Row lock first: the pre-state read and the update below must see the
    // same row version. Same pattern as the guarded sync prune (#1587).
    await tx.$queryRaw`SELECT id FROM "Issue" WHERE id = ${input.issueId} FOR UPDATE`;
    const preState = await tx.issue.findUnique({
      where: { id: input.issueId },
      select: { currentLane: true, needsInfoReason: true, blockedReason: true, notReadyReason: true },
    });
    // Landing stamp (#1770 review): "this run committed its local update for
    // this key" is recorded atomically with the write it certifies, so the
    // receipt advances even if the run dies or its optional snapshot
    // recording fails. The run row always exists here — this run created it.
    // Stamps are monotonic per key: landings serialize behind the lock above
    // but can share a wall-clock millisecond, so a stamp no newer than the
    // key's latest advances past it instead — receipts stay strictly ordered.
    const priorLanding = await tx.groomingRun.findFirst({
      where: { applicationKey: input.applicationKey, undoLandedAt: { not: null } },
      orderBy: { undoLandedAt: "desc" },
      select: { undoLandedAt: true },
    });
    const undoLandedAt = nextLandingStamp(Date.now(), priorLanding?.undoLandedAt?.getTime() ?? null);
    await tx.groomingRun.update({
      where: { id: input.groomingRunId },
      data: { applicationKey: input.applicationKey, undoLandedAt },
    });
    await tx.issue.update({ where: { id: input.issueId }, data: input.data });
    return preState;
  });
  if (!before) return;
  const snapshots = buildIssueUndoSnapshots(before, input.data, input.outcome);
  if (snapshots.length === 0) return;
  try {
    await client.$transaction(async (tx) => {
      // The landing receipt for this key: the latest OTHER run whose
      // landing stamp committed (replays and dry runs never stamp, and a run
      // that died after committing its write still counts). Ordinary-path
      // state written inside the Issue-update transaction — checkable no
      // matter how often this snapshot transaction fails. Monotonic stamps
      // keep the newest unique, but a tied read still fails closed (#1770
      // review): never absorb or retire the row of a run that is not
      // provably the latest.
      const landedReceipts = await tx.groomingRun.findMany({
        where: {
          applicationKey: input.applicationKey,
          undoLandedAt: { not: null },
          id: { not: input.groomingRunId },
        },
        orderBy: [{ undoLandedAt: "desc" }, { id: "asc" }],
        select: { id: true, undoLandedAt: true },
        take: 2,
      });
      const latestLandingRunId = resolveLatestLandingRunId(landedReceipts);
      for (const snapshot of snapshots) {
        const where = {
          applicationKey_stepName: { applicationKey: input.applicationKey, stepName: snapshot.stepName },
        };
        const stored = await tx.groomingUndoSnapshot.findUnique({
          where,
          select: { provenance: true, laneAfter: true, reasonAfter: true, invalidated: true, groomingRunId: true },
        });
        if (!stored) {
          await tx.groomingUndoSnapshot.create({ data: undoSnapshotCreateData(input, snapshot) });
        } else if (stored.invalidated || stored.provenance !== input.provenance) {
          // A tombstone stays a tombstone; another source's row stays
          // untouched. Neither is re-recorded under this key.
        } else if (undoSnapshotCoalesces(stored, snapshot, input.provenance, latestLandingRunId)) {
          await tx.groomingUndoSnapshot.update({
            where,
            data: { groomingRunId: input.groomingRunId, ...undoSnapshotAfterData(snapshot) },
          });
        } else {
          // Discontinuous, or retained from a landing that is no longer the
          // key's latest: durably invalid, never silently absorbed, never
          // re-recorded after this point.
          await tx.groomingUndoSnapshot.update({ where, data: { invalidated: true } });
        }
      }
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(
      `[groomer] undo snapshots unavailable for ${input.repoFullName}#${input.issueNumber} (application ${input.applicationKey.slice(0, 12)}): ${message}`,
    );
  }
}

/**
 * Provisional `laneAfter` seed for the GroomingRun row created before any
 * stage runs (#1588). Seed only what the write-time clamp itself would
 * accept — a configured id, or an alias resolved to its configured id — and
 * null when the candidate's row carries an id the lane config does not
 * recognize. A run that later refuses that id (the in-flight fail-fast, or a
 * write-time clamp) then never leaves an unknown lane id persisted as a lane
 * stamp on the failed run's row. `laneBefore` still records the raw prior id
 * on purpose: it records prior state, not a new assignment.
 */
function provisionalLaneStampOf(laneId: string | null): string | null {
  if (!laneId) return null;
  try {
    const clamped = assertValidLaneForWrite(laneId);
    return typeof clamped === "string" ? clamped : null;
  } catch {
    return null;
  }
}

/**
 * Read the persisted release-signal projection's provenance out of the JSONB
 * column (dispatch#1481). The column holds foreign-shaped JSON from the
 * reader's perspective, so only the fields the replay-time heal decision
 * needs are picked out; anything malformed reads as no projection. A
 * cleared-by-tombstone column (dispatch#1487) carries the same provenance
 * envelope, so it participates in the heal's ordering check like a set
 * projection; consumers of the signal itself must instead normalize it
 * through normalizeStoredReleaseSignal.
 */
function readProjectionProvenance(value: unknown): { applicationKey?: string; appliedAt?: string } | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const provenance = (value as Record<string, unknown>).provenance;
  if (!provenance || typeof provenance !== "object" || Array.isArray(provenance)) return null;
  const { applicationKey, appliedAt } = provenance as Record<string, unknown>;
  return {
    applicationKey: typeof applicationKey === "string" ? applicationKey : undefined,
    appliedAt: typeof appliedAt === "string" ? appliedAt : undefined,
  };
}

/**
 * The legacy appliedMutations fields (read by /automation/groomer and the run
 * API) plus the per-step record of what this attempt applied.
 */
function describeApplication(applied: ApplyResult, withheld: Record<string, string[] | undefined>): Record<string, unknown> {
  const { steps } = applied;
  const out: Record<string, unknown> = {
    outcome: applied.outcome,
    steps,
    labelsUpdated: steps.labels?.status === "applied" || steps.done_label?.status === "applied",
  };
  if (applied.claimedByRunId) out.claimedByRunId = applied.claimedByRunId;
  if (Object.keys(withheld).length > 0) out.withheld = withheld;
  if (steps.content?.status === "applied" || steps.content?.status === "replayed") {
    out.titleUpdated = applied.title !== null;
    out.bodyUpdated = applied.body !== null;
  }
  const childrenStep = steps.children;
  if (childrenStep) {
    if (childrenStep.children) {
      if (childrenStep.children.created.length > 0) out.childrenCreated = childrenStep.children.created;
      if (childrenStep.children.reused.length > 0) out.childrenReused = childrenStep.children.reused;
    }
    if (childrenStep.status === "failed") out.childrenError = childrenStep.error;
  }
  const comment = steps.comment;
  if (comment && comment.status !== "noop") {
    if (applied.commentUrl) out.commentUrl = applied.commentUrl;
    if (comment.status === "held") {
      out.commentHeld = true;
      out.commentHeldReason = comment.detail?.replace(/^pending_approval:/, "") ?? "pending_approval";
    }
    if (comment.status === "skipped") out.commentSkippedReason = comment.detail ?? "skipped";
    if (comment.status === "failed" || comment.status === "not_attempted") out.commentPosted = false;
    if (comment.status === "failed") out.commentError = comment.error;
  }
  if (steps.close?.status === "applied" || steps.close?.status === "replayed") out.issueClosed = true;
  if (steps.close?.status === "failed") out.issueClosedError = steps.close.error;
  return out;
}

/**
 * Back an issue off after its GitHub state could not be read (dispatch#1063).
 * Only the backoff column is written: grooming fields, the cooldown stamp and
 * any freshness baseline stay as they were.
 */
async function backOffUnreadableIssue(deps: GroomerDeps, issueId: string): Promise<Record<string, unknown>> {
  const retryAfter = new Date(Date.now() + UNVERIFIABLE_RETRY_BACKOFF_MINUTES * 60 * 1000);
  try {
    await deps.prisma.issue.update({ where: { id: issueId }, data: { groomingRetryAfter: retryAfter } });
    return { retryAfter: retryAfter.toISOString() };
  } catch (error) {
    // The run is still recorded; only the backoff is lost for this attempt.
    // The error itself is logged, not persisted: driver text stays out of history.
    console.warn(`[groomer] failed to record the retry backoff for issue ${issueId}:`, error);
    return { retryAfterError: "the retry backoff could not be recorded" };
  }
}

/** Backoff for the Nth consecutive failed run: 30m, 60m, 120m, then 240m (#1125). */
export function failedRunBackoffMinutes(consecutiveFailures: number): number {
  const doublings = Math.max(0, consecutiveFailures - 1);
  return Math.min(FAILED_RUN_BACKOFF_BASE_MINUTES * 2 ** doublings, FAILED_RUN_BACKOFF_MAX_MINUTES);
}

/**
 * Back an issue off after a failed write-mode run (dispatch#1125). The streak is
 * this failure plus the failed runs immediately before it: any other outcome
 * (applied, stale, unverifiable, ...) ends it, so a successful groom resets
 * the backoff. A run still marked running was interrupted and recorded no
 * outcome, so the query leaves it out: it neither counts nor ends the streak,
 * and any number of them cannot push a real outcome out of the rows read.
 * Only the backoff column is written, and a failed write never masks the
 * run's own error.
 */
async function backOffFailedRun(deps: GroomerDeps, issueId: string, groomingRunId: string): Promise<void> {
  try {
    const prior: Array<{ status: string }> = await deps.prisma.groomingRun.findMany({
      where: { issueId, dryRun: false, id: { not: groomingRunId }, status: { not: "running" } },
      orderBy: { createdAt: "desc" },
      take: FAILED_RUN_PRIOR_FAILURES_TO_CAP,
      select: { status: true },
    });
    let consecutiveFailures = 1;
    for (const run of prior) {
      if (run.status !== "failed") break;
      consecutiveFailures++;
    }
    const minutes = failedRunBackoffMinutes(consecutiveFailures);
    const retryAfter = new Date(Date.now() + minutes * 60 * 1000);
    await deps.prisma.issue.update({ where: { id: issueId }, data: { groomingRetryAfter: retryAfter } });
  } catch (error) {
    console.warn(`[groomer] failed to record the failed-run backoff for issue ${issueId}:`, error);
  }
}

/** Snapshot capture warnings that explain a missing live issue, most specific first. */
const CAPTURE_FAILURE_PREFIXES = ["evidence: failed to fetch live issue state", "evidence: snapshot collection failed"];
const MAX_PERSISTED_REASON_CHARS = 300;

/**
 * Why the snapshot has no live issue, from its own capture warnings: only a
 * warning about the issue fetch itself, bounded, never an unrelated warning.
 */
export function captureFailureReason(warnings: string[]): string {
  for (const prefix of CAPTURE_FAILURE_PREFIXES) {
    const match = warnings.find((w) => w.startsWith(prefix));
    if (match) return match.length <= MAX_PERSISTED_REASON_CHARS ? match : `${match.slice(0, MAX_PERSISTED_REASON_CHARS - 1)}…`;
  }
  return "the live issue could not be read";
}
