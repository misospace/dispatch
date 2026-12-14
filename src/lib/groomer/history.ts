import { buildGroomingRunView, serializeGroomingRunSummary } from "./run-view";
import { summarizeObserveWindow } from "./observe";

export { buildGroomingRunView, serializeGroomingRunSummary };

interface GroomingRunDelegateLike {
  create(args: any): Promise<any>;
  update(args: any): Promise<any>;
  findMany(args?: any): Promise<any[]>;
  findUnique(args: any): Promise<any | null>;
}

export interface PrismaLike {
  groomingRun: GroomingRunDelegateLike;
}

export interface CreateGroomingRunInput {
  issueId: string;
  repoId: string;
  repoFullName: string;
  issueNumber: number;
  issueUrl: string;
  dryRun: boolean;
  labelsBefore: string[];
  laneBefore: string | null;
  /**
   * Provisional `laneAfter` seed. Defaults to mirroring `laneBefore` when
   * omitted. Callers that must not persist an un-clampable lane id pass their
   * own validated value; an explicit `null` means "no lane set" and is honored
   * (it does not fall back to mirroring `laneBefore`).
   */
  laneAfter?: string | null;
  model: string | null;
  provider: string | null;
  timeoutMs: number | null;
  maxContextBytes: number | null;
  /** Why the candidate was chosen (selector, targeted, stale, admission_withheld, freshness_unknown). */
  candidateSource?: string;
  /** Stale reasons behind a freshness-driven re-groom (#1064). */
  staleReasons?: string[];
  /** Off/observe/auto rollout mode for this run (#1542); observe/auto only. */
  mode?: string | null;
}

export interface GroomingRunFilters {
  repo?: string;
  issueNumber?: number;
  status?: string;
  dryRun?: boolean;
  mode?: string;
  model?: string;
  take?: number;
}

export interface UpdateGroomingRunData {
  status?: string;
  stage?: string;
  labelsAfter?: string[];
  laneAfter?: string | null;
  errorMessage?: string | null;
  model?: string | null;
  [key: string]: unknown;
}

export async function createGroomingRunRecord(
  prisma: PrismaLike,
  input: CreateGroomingRunInput,
) {
  return prisma.groomingRun.create({
    data: {
      issueId: input.issueId,
      repoId: input.repoId,
      repoFullName: input.repoFullName,
      issueNumber: input.issueNumber,
      issueUrl: input.issueUrl,
      status: "running",
      dryRun: input.dryRun,
      stage: "selected",
      labelsBefore: input.labelsBefore,
      labelsAfter: input.labelsBefore,
      laneBefore: input.laneBefore,
      laneAfter: input.laneAfter === undefined ? input.laneBefore : input.laneAfter,
      model: input.model,
      provider: input.provider,
      timeoutMs: input.timeoutMs,
      maxContextBytes: input.maxContextBytes,
      ...(input.candidateSource ? { candidateSource: input.candidateSource } : {}),
      ...(input.staleReasons?.length ? { staleReasons: input.staleReasons } : {}),
      ...(input.mode ? { mode: input.mode } : {}),
    },
  });
}

export async function updateGroomingRunRecord(
  prisma: PrismaLike,
  id: string,
  data: UpdateGroomingRunData,
) {
  return prisma.groomingRun.update({
    where: { id },
    data,
  });
}

export async function completeGroomingRunRecord(
  prisma: PrismaLike,
  id: string,
  data: UpdateGroomingRunData,
) {
  return prisma.groomingRun.update({
    where: { id },
    data: {
      ...data,
      completedAt: new Date(),
    },
  });
}

export async function listGroomingRuns(
  prisma: PrismaLike,
  filters: GroomingRunFilters = {},
) {
  const where: Record<string, unknown> = {};
  if (filters.repo !== undefined) where.repoFullName = filters.repo;
  if (filters.issueNumber !== undefined) where.issueNumber = filters.issueNumber;
  if (filters.status !== undefined) where.status = filters.status;
  if (filters.dryRun !== undefined) where.dryRun = filters.dryRun;
  if (filters.mode !== undefined) where.mode = filters.mode;
  if (filters.model !== undefined) where.model = filters.model;

  const take = Math.max(1, Math.min(200, filters.take ?? 50));

  return prisma.groomingRun.findMany({
    where,
    orderBy: { createdAt: "desc" },
    take,
    include: {
      issue: { select: { title: true, state: true } },
      agentRun: true,
      _count: { select: { applications: true } },
      // Latest application only: the list view needs `lastApplicationAt` and the
      // application's current `status` (an undo settles it as `undone`, #1739);
      // full application rows stay on the detail API. No top-level `select`:
      // with one the row would lose the other scalars the operator view reads —
      // `appliedMutations` among them, which is what marks a landed
      // decomposition or closure as not undoable.
      applications: { orderBy: { createdAt: "desc" }, take: 1, select: { createdAt: true, status: true } },
    },
  }).then((rows) => rows.map((row: any) => serializeGroomingRunSummary(row)));
}

export async function getGroomingRunDetail(
  prisma: PrismaLike,
  id: string,
) {
  const run = await prisma.groomingRun.findUnique({
    where: { id },
    include: {
      issue: { include: { repository: true } },
      repo: true,
      agentRun: true,
      applications: {
        orderBy: { createdAt: "desc" },
        select: { id: true, status: true, attempts: true, createdAt: true, updatedAt: true },
      },
    },
  });
  if (run === null) return null;
  // Raw model output and full context stay on the detail view for debugging;
  // the operator view adds the evidence/precondition/idempotency summary.
  return { ...run, view: buildGroomingRunView(run) };
}

const OBSERVE_WINDOW_MIN_MS = 60 * 60 * 1000;
const OBSERVE_WINDOW_MAX_MS = 30 * 24 * 60 * 60 * 1000;
const OBSERVE_WINDOW_DEFAULT_MS = 24 * 60 * 60 * 1000;

/**
 * "How often would this automation act?" over a recent window (#1542):
 * counts durable observe-mode dispositions. Read-only over the GroomingRun
 * table; the generic would-disposition vocabulary keeps other automation
 * able to adopt the same summary later.
 */
export async function summarizeObserveRuns(
  prisma: PrismaLike,
  options: { windowMs?: number; now?: Date } = {},
): Promise<{
  windowMs: number;
  since: string;
  total: number;
  would_act: number;
  would_noop: number;
  would_refuse: number;
  assessment_unavailable: number;
}> {
  const raw = options.windowMs ?? OBSERVE_WINDOW_DEFAULT_MS;
  const windowMs = Math.min(Math.max(Number(raw) || 0, OBSERVE_WINDOW_MIN_MS), OBSERVE_WINDOW_MAX_MS);
  const now = options.now ?? new Date();
  const since = new Date(now.getTime() - windowMs);
  const rows: Array<{ observeDisposition: string | null }> = await prisma.groomingRun.findMany({
    where: { mode: "observe", createdAt: { gte: since } },
    select: { observeDisposition: true },
  });
  return {
    windowMs,
    since: since.toISOString(),
    ...summarizeObserveWindow(rows),
  };
}
