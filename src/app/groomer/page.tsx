"use client";

import { Fragment, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { authedFetch } from "@/lib/client-auth";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ExternalLink, Play, RefreshCw, Loader2, AlertCircle, CheckCircle2, Hash, GitBranch, MessageSquareWarning, ChevronRight, ChevronDown, ShieldAlert, Pin, Link2, Undo2 } from "lucide-react";
import type { GroomingRunView } from "@/lib/groomer/run-view";
import { UNDONE_APPLICATION_STATUS } from "@/lib/groomer/application-status";

interface PendingReplyRow {
  id: string;
  repoFullName: string;
  issueNumber: number;
  commentBody: string;
  reason: string;
  trustContext: { participants?: Array<{ login: string; role: string; reason: string; trusted: boolean }> };
  createdAt: string;
}

interface GroomingRunRow {
  id: string;
  repoFullName: string;
  issueNumber: number;
  issueUrl: string;
  status: string;
  dryRun: boolean;
  mode: string | null;
  observeDisposition: string | null;
  model: string | null;
  labelsBefore: string[];
  labelsAfter: string[];
  laneBefore: string | null;
  laneAfter: string | null;
  errorMessage: string | null;
  createdAt: string;
  issue?: { title: string; state: string };
  view?: GroomingRunView;
}

function short(value: string | null | undefined, take = 12): string {
  if (!value) return "-";
  return value.slice(0, take);
}

function EvidenceCell({ view }: { view?: GroomingRunView }) {
  if (!view || !view.evidence.available) {
    return <span className="text-xs text-muted-foreground">no snapshot</span>;
  }
  const evidence = view.evidence;
  return (
    <div className="text-xs space-y-1">
      <div className="flex items-center gap-1" title={evidence.headSha ?? undefined}>
        <Pin className={`h-3 w-3 ${evidence.pinned ? "text-green-600" : "text-amber-600"}`} />
        {evidence.pinned ? (
          <span className="font-mono" title={evidence.headSha ?? undefined}>{short(evidence.headSha)}</span>
        ) : (
          <span className="font-mono text-amber-700">unpinned</span>
        )}
      </div>
      <div className="font-mono text-muted-foreground" title={evidence.evidenceDigest ?? undefined}>
        digest {short(evidence.evidenceDigest, 12)}
      </div>
      <div className="text-muted-foreground">
        {evidence.humanCommentCount} human / {evidence.automationCommentCount} automation
      </div>
    </div>
  );
}

function preconditionBadge(view: GroomingRunView) {
  if (view.precondition.stale) return <Badge className="bg-amber-100 text-amber-800">stale</Badge>;
  if (view.precondition.unverifiable) return <Badge className="bg-amber-100 text-amber-800">unverifiable</Badge>;
  if (view.precondition.ok === true) return <Badge className="bg-green-100 text-green-700">preconditions ok</Badge>;
  if (view.precondition.ok === false) return <Badge className="bg-red-100 text-red-700">preconditions failed</Badge>;
  return null;
}

interface UndoPreviewDimension {
  stepName: string;
  field: string;
  state: string;
  current: string[] | string | null;
  removals: string[];
  additions: string[];
  restore: string | null;
}

interface UndoStepResult {
  step: string;
  status: string;
  detail?: string;
}

interface UndoOutcomePanel {
  tone: "ok" | "warn" | "bad";
  headline: string;
  detail: string | null;
  steps: UndoStepResult[];
}

function UndoStateBadge({ state }: { state: string }) {
  const cls =
    state === "at-source"
      ? "bg-amber-100 text-amber-800"
      : state === "drift"
        ? "bg-red-100 text-red-700"
        : "bg-muted text-muted-foreground";
  return <Badge className={cls}>{state}</Badge>;
}

function UndoDimensionList({ dimensions }: { dimensions: UndoPreviewDimension[] }) {
  if (dimensions.length === 0) {
    return <p className="text-xs text-muted-foreground">No field-level detail was computed.</p>;
  }
  return (
    <ul className="text-xs space-y-1" data-testid="undo-dimensions">
      {dimensions.map((dimension) => (
        <li key={`${dimension.stepName}:${dimension.field}`} className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{dimension.field}</span>
          <UndoStateBadge state={dimension.state} />
          {dimension.field === "labels" ? (
            <>
              {dimension.removals.length > 0 && (
                <span className="text-muted-foreground">removes: {dimension.removals.join(", ")}</span>
              )}
              {dimension.additions.length > 0 && (
                <span className="text-muted-foreground">restores: {dimension.additions.join(", ")}</span>
              )}
              {dimension.removals.length === 0 && dimension.additions.length === 0 && (
                <span className="text-muted-foreground">
                  {dimension.state === "drift" ? "drifted from source; undo will refuse" : "nothing to change"}
                </span>
              )}
            </>
          ) : (
            <span className="text-muted-foreground">restore: {dimension.restore ?? "(empty)"}</span>
          )}
        </li>
      ))}
    </ul>
  );
}

/** The apply outcomes that mean a mutation landed; mirrors the preview endpoint's landed set (#1739). */
const UNDO_LANDED_OUTCOMES: ReadonlySet<string> = new Set(["applied", "partial", "noop"]);

/**
 * Run-side gate (#1739): the control appears only when this run landed a
 * mutation the undo can invert, so observe-mode, dry-run, stale, failed,
 * replayed and busy runs never offer an undo, and neither does a landed
 * decomposition or closure. The preview endpoint still decides final undoability.
 */
function undoOffered(run: GroomingRunRow, view: GroomingRunView): boolean {
  if (run.mode === "observe" || run.dryRun) return false;
  if (view.application.structuralLanding) return false;
  // `applyOutcome` is what this run's attempt did; `applicationStatus` is what
  // the application is now. A settled undo leaves `undone`, so the control must
  // not stay up for an application that has nothing left to reverse (#1739).
  if (view.application.applicationStatus === UNDONE_APPLICATION_STATUS) return false;
  const outcome = view.application.applyOutcome;
  return outcome !== null && UNDO_LANDED_OUTCOMES.has(outcome);
}

/**
 * Undo control for one landed grooming application (#1739). Preview first,
 * confirm on the per-field diff, then execute; the preview endpoint decides
 * undoability, so the control never second-guesses it.
 */
function UndoControl({ applicationKey }: { applicationKey: string }) {
  const [phase, setPhase] = useState<"idle" | "previewing" | "refused" | "confirming" | "executing" | "done">("idle");
  const [refusal, setRefusal] = useState<{ reason: string | null; message: string; dimensions: UndoPreviewDimension[] } | null>(null);
  const [dimensions, setDimensions] = useState<UndoPreviewDimension[]>([]);
  const [outcome, setOutcome] = useState<UndoOutcomePanel | null>(null);

  async function handlePreview() {
    setPhase("previewing");
    setRefusal(null);
    setOutcome(null);
    try {
      const res = await authedFetch(`/api/groomer/applications/${encodeURIComponent(applicationKey)}/undo-preview`);
      const data = await res.json().catch(() => null);
      if (res.ok && data && data.undoable === true) {
        setDimensions(Array.isArray(data.dimensions) ? data.dimensions : []);
        setPhase("confirming");
        return;
      }
      setRefusal({
        reason: typeof data?.reason === "string" ? data.reason : null,
        message:
          (typeof data?.message === "string" && data.message) ||
          (typeof data?.error === "string" && data.error) ||
          "The undo could not be previewed.",
        dimensions: Array.isArray(data?.dimensions) ? data.dimensions : [],
      });
      setPhase("refused");
    } catch (err) {
      setRefusal({
        reason: null,
        message: err instanceof Error ? err.message : "The undo could not be previewed.",
        dimensions: [],
      });
      setPhase("refused");
    }
  }

  async function handleExecute() {
    setPhase("executing");
    setOutcome(null);
    try {
      const res = await authedFetch(`/api/groomer/applications/${encodeURIComponent(applicationKey)}/undo`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const data = await res.json().catch(() => null);
      const steps = Array.isArray(data?.steps) ? data.steps : [];
      const value = typeof data?.outcome === "string" ? data.outcome : "unknown";
      if (res.ok && (value === "complete" || value === "already_undone")) {
        setOutcome({
          tone: "ok",
          headline:
            value === "already_undone"
              ? "The recorded pre-state is already in place; nothing was written."
              : "Undo complete.",
          detail: null,
          steps,
        });
      } else if (res.ok) {
        // An HTTP 200 carrying an unrecognized outcome is not a confirmed undo:
        // the route returns 200 only for complete/already_undone, so anything
        // else is unexpected and must not be reported as success (#1739 review).
        setOutcome({
          tone: "warn",
          headline: "The undo returned an unexpected result.",
          detail: `The server reported "${value}"; verify the issue state before relying on it.`,
          steps,
        });
      } else if (data?.outcome === "partial") {
        setOutcome({
          tone: "warn",
          headline: (typeof data?.error === "string" && data.error) || "Undo partially applied.",
          detail: "Part of the inverse landed. A retry recomputes from the live state; it never compounds.",
          steps,
        });
      } else if (data?.outcome === "refused") {
        setOutcome({
          tone: "bad",
          headline: (typeof data?.error === "string" && data.error) || "Undo refused.",
          detail: typeof data?.reason === "string" ? `reason: ${data.reason}` : null,
          steps,
        });
      } else {
        setOutcome({
          tone: "bad",
          headline: (typeof data?.error === "string" && data.error) || "Undo did not complete.",
          detail: null,
          steps,
        });
      }
      setPhase("done");
    } catch (err) {
      setOutcome({
        tone: "bad",
        headline: err instanceof Error ? err.message : "Undo failed.",
        detail: null,
        steps: [],
      });
      setPhase("done");
    }
  }

  function reset() {
    setPhase("idle");
    setRefusal(null);
    setDimensions([]);
    setOutcome(null);
  }

  return (
    <div className="mt-3 border-t pt-3" data-testid="undo-control">
      {phase === "idle" && (
        <Button size="sm" variant="outline" onClick={() => void handlePreview()}>
          <Undo2 className="h-3.5 w-3.5" />
          Undo&hellip;
        </Button>
      )}
      {phase === "previewing" && (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          Reading the recorded pre-state and the live issue&hellip;
        </div>
      )}
      {phase === "refused" && refusal && (
        <div className="space-y-2" data-testid="undo-refusal">
          <div className="flex items-start gap-2 text-xs text-destructive">
            <AlertCircle className="h-3.5 w-3.5 mt-0.5 shrink-0" />
            <span>
              {refusal.message}
              {refusal.reason && <span className="text-muted-foreground"> (reason: {refusal.reason})</span>}
            </span>
          </div>
          {refusal.dimensions.length > 0 && <UndoDimensionList dimensions={refusal.dimensions} />}
          <Button size="sm" variant="ghost" onClick={reset}>
            Close
          </Button>
        </div>
      )}
      {phase === "confirming" && (
        <div className="space-y-2" data-testid="undo-confirm">
          <div className="text-xs font-medium">
            Undo this application? The diff below is the exact inverse the undo would apply.
          </div>
          <UndoDimensionList dimensions={dimensions} />
          <div className="flex gap-2">
            <Button size="sm" onClick={() => void handleExecute()}>
              Confirm undo
            </Button>
            <Button size="sm" variant="ghost" onClick={reset}>
              Cancel
            </Button>
          </div>
        </div>
      )}
      {phase === "executing" && (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          Applying the inverse&hellip;
        </div>
      )}
      {phase === "done" && outcome && (
        <div className="space-y-2" data-testid="undo-result">
          <div
            className={`flex items-start gap-2 text-xs ${
              outcome.tone === "ok"
                ? "text-green-700"
                : outcome.tone === "warn"
                  ? "text-amber-800"
                  : "text-destructive"
            }`}
          >
            {outcome.tone === "ok" ? (
              <CheckCircle2 className="h-3.5 w-3.5 mt-0.5 shrink-0" />
            ) : (
              <AlertCircle className="h-3.5 w-3.5 mt-0.5 shrink-0" />
            )}
            <span>
              {outcome.headline}
              {outcome.detail && <span className="text-muted-foreground"> {outcome.detail}</span>}
            </span>
          </div>
          {outcome.steps.length > 0 && (
            <ul className="text-xs text-muted-foreground" data-testid="undo-steps">
              {outcome.steps.map((step, index) => (
                <li key={index}>
                  {step.step}: {step.status}
                  {step.detail ? ` — ${step.detail}` : ""}
                </li>
              ))}
            </ul>
          )}
          <Button size="sm" variant="ghost" onClick={reset}>
            Close
          </Button>
        </div>
      )}
    </div>
  );
}

function RunEvidencePanel({ run }: { run: GroomingRunRow }) {
  const view = run.view;
  if (!view) {
    return <p className="text-xs text-muted-foreground">No operator view recorded for this run.</p>;
  }
  const evidence = view.evidence;
  const decision = view.decision;
  return (
    <div className="rounded-lg border bg-muted/30 p-4 text-sm space-y-4" data-testid="run-evidence-panel">
      <div>
        <h4 className="font-medium mb-1">Evidence &amp; provenance</h4>
        {evidence.available ? (
          <div className="space-y-1 text-xs">
            <div>
              Repository revision:{" "}
              {evidence.headSha ? (
                <span className="font-mono">{evidence.headSha}</span>
              ) : (
                <span className="text-amber-700">unpinned (no head SHA captured)</span>
              )}
              {evidence.defaultBranch ? <> on <span className="font-mono">{evidence.defaultBranch}</span></> : null}
            </div>
            <div className="font-mono text-muted-foreground">evidence digest: {evidence.evidenceDigest ?? "-"}</div>
            <div className="font-mono text-muted-foreground">issue fingerprint: {evidence.issueFingerprint ?? "-"}</div>
            <div>
              Sources: {evidence.repositoryReadCount} read at the pinned revision, {evidence.repositorySurfacedCount} surfaced
              (unpinned), {evidence.relatedWorkCount} GitHub issue/PR/commit refs
            </div>
            {evidence.sources.length > 0 && (
              <ul className="list-disc pl-4">
                {evidence.sources.map((source, index) => {
                  if (source.kind === "repository") {
                    return (
                      <li key={`src-${index}`} className="font-mono">
                        {source.path ?? "unknown path"}{" "}
                        <span className="text-muted-foreground">
                          ({source.via === "surfaced" ? "surfaced, unpinned" : source.via === "read" ? `read at ${short(source.ref, 12)}` : "unknown provenance"})
                        </span>
                      </li>
                    );
                  }
                  return (
                    <li key={`src-${index}`} className="font-mono">
                      {source.url ? (
                        <a href={source.url} target="_blank" rel="noopener noreferrer" className="hover:underline">{source.key ?? source.url}</a>
                      ) : (
                        source.key ?? "unknown ref"
                      )}{" "}
                      <span className="text-muted-foreground">
                        ({source.kind.replace(/^github_/, "")}
                        {source.state ? `, ${source.state}` : ""}
                        {source.via ? `, ${source.via}` : ""})
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
            <div>
              Comments: {evidence.humanCommentCount} human (authoritative),{" "}
              {evidence.automationCommentCount} automation (<span className="text-amber-700">non-authoritative</span>)
            </div>
            {evidence.capturedAt && (
              <div className="text-muted-foreground">Captured {new Date(evidence.capturedAt).toLocaleString()}</div>
            )}
            {evidence.warnings.length > 0 && (
              <ul className="list-disc pl-4 text-muted-foreground">
                {evidence.warnings.map((warning, index) => (
                  <li key={index}>{warning}</li>
                ))}
              </ul>
            )}
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">No evidence snapshot was captured for this run (legacy run).</p>
        )}
      </div>

      <div>
        <h4 className="font-medium mb-1">Pipeline</h4>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <Badge variant="outline">{view.status ?? "unknown"}</Badge>
          <Badge variant="outline">stage: {view.stage ?? "unknown"}</Badge>
          <Badge variant="outline">plan schema: {view.plan.schemaVersion ?? "legacy"}</Badge>
          {preconditionBadge(view)}
          {view.application.replayed && <Badge className="bg-blue-100 text-blue-700">replayed</Badge>}
          {view.application.freshApplication && <Badge className="bg-green-100 text-green-700">fresh application</Badge>}
        </div>
      </div>

      <div>
        <h4 className="font-medium mb-1">Precondition validation</h4>
        {view.precondition.recorded ? (
          <div className="space-y-1 text-xs">
            {view.precondition.checks.map((check, index) => (
              <div key={index} className="flex items-start gap-2">
                {check.status === "passed" ? (
                  <CheckCircle2 className="h-3.5 w-3.5 text-green-600 mt-0.5 shrink-0" />
                ) : check.status === "changed" ? (
                  <AlertCircle className="h-3.5 w-3.5 text-red-600 mt-0.5 shrink-0" />
                ) : (
                  <AlertCircle className="h-3.5 w-3.5 text-amber-600 mt-0.5 shrink-0" />
                )}
                <span>
                  <span className="font-medium">{check.name}</span> — {check.status}
                  {check.detail ? `: ${check.detail}` : ""}
                </span>
              </div>
            ))}
            {view.precondition.failures.length > 0 && (
              <div className="text-destructive">{view.precondition.failures.join("; ")}</div>
            )}
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">No apply-time precondition result recorded.</p>
        )}
      </div>

      <div>
        <h4 className="font-medium mb-1">Idempotent application</h4>
        <div className="text-xs space-y-1">
          <div>
            Outcome: <span className="font-medium">{view.application.applyOutcome ?? "not recorded"}</span>
            {view.application.replayed && " — a previous run with the same application key already applied this plan; nothing was written"}
          </div>
          {view.application.applicationKey && (
            <div className="font-mono text-muted-foreground">application key: {view.application.applicationKey}</div>
          )}
          {view.application.applicationCount !== null && (
            <div className="text-muted-foreground">Recorded applications: {view.application.applicationCount}</div>
          )}
          {view.application.lastApplicationAt && (
            <div className="text-muted-foreground">
              Last applied {new Date(view.application.lastApplicationAt).toLocaleString()}
            </div>
          )}
        </div>
        {view.application.applicationKey && undoOffered(run, view) && (
          <UndoControl applicationKey={view.application.applicationKey} />
        )}
        {view.application.structuralLanding && (
          <p className="mt-2 text-xs text-muted-foreground" data-testid="undo-unavailable">
            No undo offered: this application landed a decomposition or a closure, whose effects the undo cannot
            invert.
          </p>
        )}
        {!view.application.structuralLanding &&
          view.application.applicationStatus === UNDONE_APPLICATION_STATUS && (
            <p className="mt-2 text-xs text-muted-foreground" data-testid="undo-already-undone">
              No undo offered: this application was already undone. A later groom with the same plan is a fresh
              application.
            </p>
          )}
      </div>

      <div>
        <h4 className="font-medium mb-1">High-impact decisions</h4>
        {decision.close && (
          <div className="text-xs space-y-1 mb-2">
            <div className="flex items-center gap-1">
              <ShieldAlert className="h-3.5 w-3.5 text-red-600" />
              Close as <span className="font-medium">{decision.close.reason}</span>
              <span className="text-muted-foreground">(confidence: {decision.close.confidence ?? "unknown"})</span>
            </div>
            {decision.close.rationale && <div className="text-muted-foreground">{decision.close.rationale}</div>}
            {decision.close.evidenceRefs.length > 0 && (
              <div className="font-mono text-muted-foreground">evidence: {decision.close.evidenceRefs.join(", ")}</div>
            )}
          </div>
        )}
        {decision.readyPromotion && (
          <div className="text-xs space-y-1 mb-2">
            <div className="flex items-center gap-1">
              <CheckCircle2 className="h-3.5 w-3.5 text-green-600" />
              Ready promotion{decision.readyPromotion.admission ? ` (${decision.readyPromotion.admission})` : ""}
              <span className="text-muted-foreground">(confidence: {decision.readyPromotion.confidence ?? "unknown"})</span>
            </div>
            {decision.readyPromotion.evidenceRefs.length > 0 && (
              <div className="font-mono text-muted-foreground">evidence: {decision.readyPromotion.evidenceRefs.join(", ")}</div>
            )}
          </div>
        )}
        {decision.decomposition && (
          <div className="text-xs space-y-1">
            <div className="flex items-center gap-1">
              <Link2 className="h-3.5 w-3.5 text-blue-600" />
              Decomposition{decision.decomposition.reason ? `: ${decision.decomposition.reason}` : ""}
              <span className="text-muted-foreground">(confidence: {decision.decomposition.confidence ?? "unknown"})</span>
            </div>
            {decision.decomposition.evidenceRefs.length > 0 && (
              <div className="font-mono text-muted-foreground">evidence: {decision.decomposition.evidenceRefs.join(", ")}</div>
            )}
            {decision.decomposition.childrenCreated.length > 0 && (
              <div>
                Created:{" "}
                {decision.decomposition.childrenCreated.map((child, index) => (
                  <a key={child.number} href={child.url ?? undefined} target="_blank" rel="noopener noreferrer" className="hover:underline mr-2">
                    #{child.number}
                  </a>
                ))}
              </div>
            )}
            {decision.decomposition.childrenReused.length > 0 && (
              <div>
                Reused:{" "}
                {decision.decomposition.childrenReused.map((child, index) => (
                  <a key={child.number} href={child.url ?? undefined} target="_blank" rel="noopener noreferrer" className="hover:underline mr-2">
                    #{child.number}
                  </a>
                ))}
              </div>
            )}
          </div>
        )}
        {!decision.close && !decision.readyPromotion && !decision.decomposition && (
          <p className="text-xs text-muted-foreground">No close, ready-promotion or decomposition decision on this run.</p>
        )}
      </div>
    </div>
  );
}

interface ObserveSummary {
  windowMs: number;
  since: string;
  total: number;
  would_act: number;
  would_noop: number;
  would_refuse: number;
  assessment_unavailable: number;
}

interface GroomResult {
  candidateNumber: number | null;
  repoFullName?: string;
  dryRun?: boolean;
  mode?: string;
  observeDisposition?: string | null;
  output?: string;
  plannedLabels?: string[];
  groomingRunId?: string;
  contextWarnings?: string[];
  mutationPlan?: Record<string, unknown>;
  appliedMutations?: Record<string, unknown>;
  error?: string;
}

function StatusBadge({ status }: { status: string }) {
  const cls =
    status === "completed" || status === "dry_run_completed"
      ? "bg-green-100 text-green-700"
      : status === "failed"
        ? "bg-red-100 text-red-700"
        : "bg-blue-100 text-blue-700";
  return <Badge className={cls}>{status.replace(/_/g, " ")}</Badge>;
}

/**
 * The run's rollout mode (#1542). Observe rows carry their durable
 * would-disposition inline; legacy rows recorded before the
 * off/observe/auto contract fall back to the dry-run/write boolean.
 */
function ModeCell({ run }: { run: GroomingRunRow }) {
  if (run.mode === "observe") {
    return (
      <div className="space-y-1">
        <Badge className="bg-blue-100 text-blue-700">observe</Badge>
        {run.observeDisposition && (
          <div className="text-xs text-muted-foreground">{run.observeDisposition.replace(/_/g, " ")}</div>
        )}
      </div>
    );
  }
  if (run.mode === "auto") return <Badge variant="secondary">write</Badge>;
  return <Badge variant="secondary">{run.dryRun ? "dry-run" : "write"}</Badge>;
}

/**
 * The run's verdict, rendered from the operator view's plan summary. List rows
 * carry no raw `validatedOutput`; the full validated plan stays on the detail
 * API. Legacy rows show their actionability only.
 */
function VerdictCell({ plan }: { plan?: GroomingRunView["plan"] }) {
  const format = plan?.format ?? "unknown";
  if (format === "unknown") return <span className="text-xs text-muted-foreground">-</span>;
  const label = plan?.actionability?.replace(/_/g, " ") ?? "unknown";
  const cls =
    plan?.ready === true
      ? "bg-green-100 text-green-700"
      : plan?.ready === false
        ? "bg-amber-100 text-amber-800"
        : "bg-muted text-muted-foreground";
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-1">
        <Badge className={cls}>{label}</Badge>
        {plan?.admission && <Badge variant="outline" className="text-xs">{plan.admission}</Badge>}
        {format === "legacy" && <Badge variant="outline" className="text-xs">legacy</Badge>}
      </div>
      {format === "grooming-plan" && (
        <div className="text-xs text-muted-foreground">
          {plan?.citationCount ?? 0} cited
          {(plan?.materialUncertaintyCount ?? 0) > 0 &&
            `, ${plan?.materialUncertaintyCount} open question${plan?.materialUncertaintyCount === 1 ? "" : "s"}`}
        </div>
      )}
    </div>
  );
}

function GroomResultSummary({ result }: { result: GroomResult }) {
  const isComplete =
    result.candidateNumber !== null && result.candidateNumber !== undefined;

  return (
    <div className="rounded-lg border p-4 space-y-2">
      <div className="flex items-center gap-2">
        {isComplete ? (
          <CheckCircle2 className="h-5 w-5 text-green-600" />
        ) : (
          <AlertCircle className="h-5 w-5 text-yellow-600" />
        )}
        <span className="font-medium">
          {isComplete ? "Grooming complete" : "No candidate found"}
        </span>
      </div>
      {isComplete && (
        <div className="text-sm text-muted-foreground space-y-1">
          {result.repoFullName && (
            <div>
              <GitBranch className="h-3 w-3 inline mr-1" />
              {result.repoFullName} <Hash className="h-3 w-3 inline mx-1" />
              {result.candidateNumber}
            </div>
          )}
          {result.dryRun !== undefined && (
            <div>
              Mode:{" "}
              {result.mode === "observe"
                ? `observe${result.observeDisposition ? ` (${result.observeDisposition.replace(/_/g, " ")})` : ""}`
                : result.dryRun
                  ? "dry-run"
                  : "write"}
            </div>
          )}
          {result.plannedLabels && result.plannedLabels.length > 0 && (
            <div className="flex flex-wrap gap-1 mt-2">
              {result.plannedLabels.map((label) => (
                <Badge key={label} variant="secondary" className="text-xs">
                  {label}
                </Badge>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default function GroomerHistoryPage() {
  const [runs, setRuns] = useState<GroomingRunRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [modeFilter, setModeFilter] = useState("");
  // Mirrors modeFilter for loadRuns' default without making the function
  // reactive (and the history effect's dependency list) lint-noisy.
  const modeFilterRef = useRef("");
  const [observeSummary, setObserveSummary] = useState<ObserveSummary | null>(null);
  const [pendingReplies, setPendingReplies] = useState<PendingReplyRow[]>([]);
  const [repliesLoading, setRepliesLoading] = useState(true);
  const [replyError, setReplyError] = useState("");
  const [replyActionId, setReplyActionId] = useState<string | null>(null);

  // Run detail expansion state (run id -> expanded)
  const [expandedRunId, setExpandedRunId] = useState<string | null>(null);

  // Groom trigger state
  const [grooming, setGrooming] = useState(false);
  const [groomResult, setGroomResult] = useState<GroomResult | null>(null);
  const [groomError, setGroomError] = useState<string | null>(null);

  // Specific issue form state
  const [specificRepo, setSpecificRepo] = useState("");
  const [specificIssue, setSpecificIssue] = useState("");

  async function loadRuns(mode = modeFilterRef.current) {
    setLoading(true);
    setError("");
    try {
      const suffix = mode ? `&mode=${encodeURIComponent(mode)}` : "";
      const res = await authedFetch(`/api/groomer/runs?limit=100${suffix}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "Failed to load grooming runs");
      setRuns(Array.isArray(data) ? data : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load grooming runs");
      setRuns([]);
    } finally {
      setLoading(false);
    }
  }

  async function loadObserveSummary() {
    try {
      const res = await authedFetch("/api/groomer/runs/summary");
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "Failed to load observe summary");
      setObserveSummary(data && typeof data === "object" ? data : null);
    } catch {
      // The summary strip is informational; a failed load hides it.
      setObserveSummary(null);
    }
  }

  async function loadPendingReplies() {
    setRepliesLoading(true);
    setReplyError("");
    try {
      const res = await authedFetch("/api/groomer/pending-replies");
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "Failed to load pending replies");
      setPendingReplies(Array.isArray(data) ? data : []);
    } catch (err) {
      setReplyError(err instanceof Error ? err.message : "Failed to load pending replies");
      setPendingReplies([]);
    } finally {
      setRepliesLoading(false);
    }
  }

  useEffect(() => {
    void loadRuns();
    void loadObserveSummary();
    void loadPendingReplies();
  }, []);

  async function handleReplyAction(reply: PendingReplyRow, action: "approve" | "dismiss") {
    setReplyActionId(`${reply.id}:${action}`);
    setReplyError("");
    try {
      const res = await authedFetch(`/api/groomer/pending-replies/${reply.id}/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error || `Failed to ${action} reply`);
      await loadPendingReplies();
    } catch (err) {
      setReplyError(err instanceof Error ? err.message : `Failed to ${action} reply`);
    } finally {
      setReplyActionId(null);
    }
  }

  async function handleGroomNext() {
    setGrooming(true);
    setGroomResult(null);
    setGroomError(null);
    try {
      // Let the hosted runner select its own candidate and enforce the reply gate.
      const runRes = await authedFetch("/api/groomer/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dryRun: false }),
      });

      const runData: GroomResult = await runRes.json();
      if (!runRes.ok) {
        throw new Error(runData?.error || "Groomer run failed");
      }

      setGroomResult(runData);
    } catch (err) {
      setGroomError(err instanceof Error ? err.message : "Unknown error");
    } finally {
      setGrooming(false);
      // Refresh the history table after a short delay so the new run appears
      setTimeout(() => { void loadRuns(); void loadObserveSummary(); void loadPendingReplies(); }, 500);
    }
  }

  async function handleGroomSpecific() {
    if (!specificIssue.trim()) {
      setGroomError("Issue number is required");
      return;
    }
    const issueNum = parseInt(specificIssue.trim(), 10);
    if (isNaN(issueNum)) {
      setGroomError("Issue number must be a valid integer");
      return;
    }

    setGrooming(true);
    setGroomResult(null);
    setGroomError(null);
    try {
      const body: Record<string, unknown> = {
        issueNumber: issueNum,
        dryRun: false,
      };
      if (specificRepo.trim()) {
        body.repoFullName = specificRepo.trim();
      }

      const runRes = await authedFetch("/api/groomer/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

      const runData: GroomResult = await runRes.json();
      if (!runRes.ok) {
        throw new Error(runData?.error || "Groomer run failed");
      }

      setGroomResult(runData);
    } catch (err) {
      setGroomError(err instanceof Error ? err.message : "Unknown error");
    } finally {
      setGrooming(false);
      setTimeout(() => { void loadRuns(); void loadObserveSummary(); void loadPendingReplies(); }, 500);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold">Hosted Groomer</h1>
          <p className="text-muted-foreground">
            Visible history for Dispatch-hosted issue grooming runs.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <select
            aria-label="Filter runs by mode"
            value={modeFilter}
              onChange={(e) => {
                setModeFilter(e.target.value);
                modeFilterRef.current = e.target.value;
                void loadRuns(e.target.value);
              }}
            disabled={loading}
            className="h-9 rounded-md border border-input bg-transparent px-2 text-sm"
          >
            <option value="">All modes</option>
            <option value="observe">observe</option>
            <option value="auto">auto</option>
          </select>
          <Button variant="outline" onClick={() => { void loadRuns(); void loadObserveSummary(); void loadPendingReplies(); }} disabled={grooming}>
            <RefreshCw className={`h-4 w-4 ${loading || repliesLoading ? "animate-spin" : ""}`} />
            Refresh
          </Button>
        </div>
      </div>

      {/* Run Groomer Section */}
      <Card>
        <CardHeader>
          <CardTitle>Run Groomer</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {/* Primary: Groom Next */}
          <div className="flex items-center gap-3">
            <Button
              size="lg"
              onClick={handleGroomNext}
              disabled={grooming}
            >
              {grooming ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Grooming in progress...
                </>
              ) : (
                <>
                  <Play className="h-4 w-4" />
                  Groom Next
                </>
              )}
            </Button>
            <span className="text-sm text-muted-foreground">
              Picks the next backlog issue and runs the groomer on it.
            </span>
          </div>

          {/* Divider */}
          <div className="relative">
            <div className="absolute inset-0 flex items-center">
              <span className="w-full border-t" />
            </div>
            <div className="relative flex justify-center text-xs uppercase">
              <span className="bg-card px-2 text-muted-foreground">
                or target a specific issue
              </span>
            </div>
          </div>

          {/* Secondary: Groom Specific Issue */}
          <div className="flex flex-wrap items-end gap-3">
            <div className="space-y-1.5">
              <label htmlFor="groom-repo" className="text-sm font-medium">
                Repo <span className="text-muted-foreground">(optional)</span>
              </label>
              <Input
                id="groom-repo"
                placeholder="owner/repo (optional)"
                value={specificRepo}
                onChange={(e) => setSpecificRepo(e.target.value)}
                disabled={grooming}
                className="w-56"
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="groom-issue" className="text-sm font-medium">
                Issue Number
              </label>
              <Input
                id="groom-issue"
                placeholder="e.g. 42"
                value={specificIssue}
                onChange={(e) => setSpecificIssue(e.target.value)}
                disabled={grooming}
                className="w-32"
                type="text"
              />
            </div>
            <Button
              onClick={handleGroomSpecific}
              disabled={grooming || !specificIssue.trim()}
              variant="outline"
            >
              {grooming ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Running...
                </>
              ) : (
                "Run"
              )}
            </Button>
          </div>

          {/* Loading indicator */}
          {grooming && (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              Groomer is running (10–100s for LLM call)...
            </div>
          )}

          {/* Error */}
          {groomError && (
            <div className="flex items-start gap-2 rounded-lg border border-destructive/50 bg-destructive/5 p-3 text-sm text-destructive">
              <AlertCircle className="h-4 w-4 mt-0.5 shrink-0" />
              <span>{groomError}</span>
            </div>
          )}

          {/* Result summary */}
          {groomResult && !grooming && (
            <GroomResultSummary result={groomResult} />
          )}
        </CardContent>
      </Card>

      {/* History Table */}
      <Card className={pendingReplies.length > 0 ? "border-amber-500/50" : ""}>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <MessageSquareWarning className="h-5 w-5 text-amber-600" />
            Replies awaiting approval
            {pendingReplies.length > 0 && <Badge className="bg-amber-100 text-amber-800">{pendingReplies.length}</Badge>}
          </CardTitle>
        </CardHeader>
        <CardContent>
          {repliesLoading ? (
            <div className="py-8 text-center text-muted-foreground">Loading pending replies...</div>
          ) : replyError ? (
            <div className="text-destructive text-sm">{replyError}</div>
          ) : pendingReplies.length === 0 ? (
            <div className="text-center py-8">
              <p className="text-muted-foreground">No replies awaiting approval.</p>
              <p className="text-sm text-muted-foreground mt-1">Held replies appear here for operator review before they are posted.</p>
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Repo / Issue</TableHead>
                  <TableHead>Proposed reply</TableHead>
                  <TableHead>Reason / Participants</TableHead>
                  <TableHead>Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {pendingReplies.map((reply) => {
                  const participants = reply.trustContext?.participants ?? [];
                  return (
                    <TableRow key={reply.id}>
                      <TableCell className="font-medium">{reply.repoFullName}#{reply.issueNumber}</TableCell>
                      <TableCell className="max-w-sm">
                        <p className="line-clamp-3 whitespace-pre-wrap text-sm" title={reply.commentBody}>{reply.commentBody}</p>
                      </TableCell>
                      <TableCell className="max-w-xs text-sm">
                        <div>{reply.reason.replace(/_/g, " ")}</div>
                        <div className="mt-1 text-xs text-muted-foreground line-clamp-2">
                          {participants.map((participant) => `${participant.login || "unknown"} (${participant.role}${participant.trusted ? ", trusted" : ", untrusted"})`).join(", ") || "Trust context unavailable"}
                        </div>
                      </TableCell>
                      <TableCell>
                        <div className="flex gap-2">
                          <Button size="sm" onClick={() => void handleReplyAction(reply, "approve")} disabled={replyActionId !== null}>
                            {replyActionId === `${reply.id}:approve` ? "Approving..." : "Approve"}
                          </Button>
                          <Button size="sm" variant="outline" onClick={() => void handleReplyAction(reply, "dismiss")} disabled={replyActionId !== null}>
                            {replyActionId === `${reply.id}:dismiss` ? "Dismissing..." : "Dismiss"}
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {observeSummary && observeSummary.total > 0 && (
        <Card>
          <CardContent className="py-3">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span className="font-medium">Observe mode, last 24h:</span>
              <Badge className="bg-blue-100 text-blue-700">{observeSummary.would_act} would act</Badge>
              <Badge variant="secondary">{observeSummary.would_noop} would no-op</Badge>
              <Badge variant="secondary">{observeSummary.would_refuse} would refuse</Badge>
              <Badge variant="secondary">{observeSummary.assessment_unavailable} unavailable</Badge>
              <span className="text-muted-foreground">
                of {observeSummary.total} observe run{observeSummary.total === 1 ? "" : "s"}
              </span>
            </div>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Recent Grooming Runs</CardTitle>
        </CardHeader>
        <CardContent>
          {loading ? (
            <div className="py-8 text-center">Loading...</div>
          ) : error ? (
            <div className="text-destructive text-sm">{error}</div>
          ) : runs.length === 0 ? (
            <div className="py-8 text-center text-muted-foreground">
              No hosted grooming runs recorded yet.
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-8"></TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Issue</TableHead>
                  <TableHead>Mode</TableHead>
                  <TableHead>Verdict</TableHead>
                  <TableHead>Evidence</TableHead>
                  <TableHead>Lane</TableHead>
                  <TableHead>Labels</TableHead>
                  <TableHead>Model</TableHead>
                  <TableHead>Time</TableHead>
                  <TableHead></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {runs.map((run) => (
                  <Fragment key={run.id}>
                    <TableRow
                      className={run.view ? "cursor-pointer" : undefined}
                      onClick={() => run.view && setExpandedRunId(expandedRunId === run.id ? null : run.id)}
                    >
                      <TableCell>
                        {run.view ? (
                          expandedRunId === run.id ? (
                            <ChevronDown className="h-4 w-4 text-muted-foreground" />
                          ) : (
                            <ChevronRight className="h-4 w-4 text-muted-foreground" />
                          )
                        ) : null}
                      </TableCell>
                      <TableCell>
                        <StatusBadge status={run.status} />
                      </TableCell>
                    <TableCell>
                      <div className="font-medium">{run.repoFullName}#{run.issueNumber}</div>
                      <div className="text-xs text-muted-foreground line-clamp-1">
                        {run.issue?.title}
                      </div>
                      {run.errorMessage && (
                        <div className="text-xs text-destructive line-clamp-1">
                          {run.errorMessage}
                        </div>
                      )}
                    </TableCell>
                    <TableCell>
                      <ModeCell run={run} />
                    </TableCell>
                    <TableCell>
                      <VerdictCell plan={run.view?.plan} />
                    </TableCell>
                    <TableCell>
                      <EvidenceCell view={run.view} />
                    </TableCell>
                    <TableCell className="text-sm">
                      {run.laneBefore || "-"} &rarr; {run.laneAfter || "-"}
                    </TableCell>
                    <TableCell className="text-xs">
                      {run.labelsBefore.length} &rarr; {run.labelsAfter.length}
                    </TableCell>
                    <TableCell className="text-xs">{run.model || "-"}</TableCell>
                    <TableCell className="text-sm text-muted-foreground">
                      {new Date(run.createdAt).toLocaleString()}
                    </TableCell>
                    <TableCell className="flex gap-2">
                      <Button variant="ghost" size="sm" asChild>
                        <Link href={`/api/groomer/runs/${run.id}`}>JSON</Link>
                      </Button>
                      <a
                        href={run.issueUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        <ExternalLink className="h-4 w-4" />
                      </a>
                    </TableCell>
                  </TableRow>
                  {expandedRunId === run.id && run.view && (
                    <TableRow className="hover:bg-transparent">
                      <TableCell colSpan={11}>
                        <RunEvidencePanel run={run} />
                      </TableCell>
                    </TableRow>
                  )}
                </Fragment>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
