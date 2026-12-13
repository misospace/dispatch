"use client";

import { useEffect, useState, useCallback, useRef } from "react";
import { authedFetch } from "@/lib/client-auth";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { AlertTriangle, ExternalLink, PauseCircle, RefreshCw } from "lucide-react";

interface PrFixItem {
  id: string;
  repo: string;
  pr: number;
  status: string;
  lane: string;
  reason: string;
  title: string | null;
  url: string | null;
  queuedAt: string;
  retryAt?: string | null;
  latestNote?: string | null;
  outcome?: string | null;
  fixAttempts?: number | null;
  // #1543: consecutive attempts that ended without authoritative progress
  // (head never advanced); 0 while the loop keeps advancing the PR head.
  stagnationCount?: number | null;
  // #1250: structured external-wait contract, surfaced read-only on
  // WAITING_EXTERNAL rows; `legacyWait` flags a pre-contract free-text wait.
  externalWait?: { kind: string; ref: string; evidence: string; trigger: { kind: string; note?: string } } | null;
  legacyWait?: boolean;
  // #1615: derived human-owned classification — the claimant came from a
  // board label or PR authorship and is outside the declared PR-fix worker
  // identity space, so the item is the human's queue entry and is never
  // auto-offered to connectors.
  humanOwned?: boolean;
  claimant?: string | null;
  // #1623: the ownership sources conflicted (e.g. several distinct agent/*
  // labels on the cached issue), so the hand-out gate refuses this row until
  // re-ingestion, an operator requeue, or a maintainer claimant repair
  // resolves it. Shown as blocked-with-reason on an otherwise-QUEUED row.
  claimantAmbiguous?: boolean;
  // #1849/#1840: dispatch stamp vs current generation; a QUEUED row whose stamp
  // names its current generation is the operator-releasable hand-out shape.
  generation?: number;
  dispatchedGeneration?: number | null;
}

// #1849 review: the confirmation prompt keys on the API's structured
// `confirmSnapshot` response field — the opaque hand-out snapshot fingerprint
// the refusal names — not on the refusal's prose. The fingerprint pins the
// confirm retry to the exact generation and hand-out arrays the operator saw;
// the server refuses a stale one and re-issues a fresh fingerprint, so a
// prompt can never release a hand-out that rotated underneath it. A server
// that stops sending the field degrades the flow to the plain refusal banner
// (visible to the operator, who can still act through the API); the client
// never releases without the operator's explicit confirm click.

// #1849 review: mirrors the API's #1840 gate — only a QUEUED row stamped at its
// current generation can produce the writer-death refusal; the API stays the enforcement point.
function handedOutAtCurrentGeneration(item: PrFixItem): boolean {
  return item.status === "QUEUED" && item.dispatchedGeneration != null && item.dispatchedGeneration === item.generation;
}

const PARKED_OUTCOME_LABELS: Record<string, string> = {
  no_progress: "no progress",
  infra_failure: "infra / auth failure",
  security_failure: "security failure",
  human_decision: "human decision",
  invalid_wait: "invalid external wait",
};

function formatTime(isoString: string): string {
  return new Date(isoString).toLocaleString();
}

function prLink(item: PrFixItem): string {
  return item.url ?? `https://github.com/${item.repo}/pull/${item.pr}`;
}

function prTitle(item: PrFixItem): string {
  return item.title ?? `${item.repo}#${item.pr}`;
}

// #1849 review: the per-row identity used for the in-flight requeue guard and
// its "Requeueing…" affordance, so concurrent requeues never share state.
function requeueKey(item: PrFixItem): string {
  return `${item.repo}#${item.pr}`;
}

// #1849 review: per-row record dismissal; identity-preserving when the key is absent.
function withoutKey<T>(prev: Record<string, T>, key: string): Record<string, T> {
  if (!(key in prev)) return prev;
  const next = { ...prev };
  delete next[key];
  return next;
}

function parkedReason(item: PrFixItem): string {
  const outcome = PARKED_OUTCOME_LABELS[item.outcome ?? ""] ?? item.outcome ?? "no progress";
  const attempts = typeof item.fixAttempts === "number" ? item.fixAttempts : null;
  const stagnation = typeof item.stagnationCount === "number" ? item.stagnationCount : null;
  const detail =
    attempts != null && stagnation != null
      ? ` (after ${attempts} attempt${attempts === 1 ? "" : "s"}, ${stagnation} stagnant)`
      : attempts != null
        ? ` (after ${attempts} attempt${attempts === 1 ? "" : "s"})`
        : "";
  return `${outcome}${detail}`;
}

export default function PrFixQueuePage() {
  const [items, setItems] = useState<PrFixItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  // #1849 review: per-key in-flight state so concurrent requeues of different rows keep their own "Requeueing…".
  const [requeueingKeys, setRequeueingKeys] = useState<Set<string>>(new Set());
  // #1849 review: per-row failure banners (requeueKey), so one row's refusal never clears or overwrites another row's.
  const [requeueErrors, setRequeueErrors] = useState<Record<string, string>>({});
  // #1849 review: pending writer-death confirmations keyed per row (requeueKey),
  // so one row's requeue never clears another row's pending confirmation. The
  // snapshot token pins the confirm retry to the hand-out state this prompt named.
  const [requeueConfirms, setRequeueConfirms] = useState<Record<string, { item: PrFixItem; message: string; snapshotToken: string }>>({});
  // #1849 review: synchronous per-key in-flight guard — a fast double activation
  // can reach the handler twice before React re-renders, and the second call must
  // not fire a second release of the same row.
  const requeueInFlight = useRef<Set<string>>(new Set());

  const fetchData = useCallback(async () => {
    try {
      const res = await authedFetch("/api/pr-fix-queue/queued?include_blocked=true&prioritize_by_type=false");
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(data?.error || "Failed to load PR fix queue");
      }
      setItems(Array.isArray(data) ? data : []);
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load PR fix queue");
      setItems([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  // #1849 review: dismissal touches only the named row's entry, for confirmations and error banners alike.
  const dismissRequeueConfirm = useCallback(
    (key: string) => setRequeueConfirms((prev) => withoutKey(prev, key)),
    [],
  );

  const dismissRequeueError = useCallback(
    (key: string) => setRequeueErrors((prev) => withoutKey(prev, key)),
    [],
  );

  const postRequeue = useCallback(
    async (item: PrFixItem, confirmation?: { snapshotToken: string }) => {
      const key = requeueKey(item);
      if (requeueInFlight.current.has(key)) return;
      requeueInFlight.current.add(key);
      setRequeueingKeys((prev) => new Set(prev).add(key));
      setRequeueErrors((prev) => withoutKey(prev, key));
      dismissRequeueConfirm(key);
      try {
        // Fetch the current PR state so we can refuse requeue when the upstream
        // PR is already merged or closed (consistent with classify_pr_lifecycle
        // treating those as nothing-left-to-fix).
        const prRes = await authedFetch(`/api/github/prs/${item.repo}/${item.pr}`).catch(() => null);
        let isPrMergedOrClosed = false;
        if (prRes && prRes.ok) {
          const pr = await prRes.json().catch(() => null);
          if (pr && (pr.state === "closed" || pr.merged === true || pr.state === "merged")) {
            isPrMergedOrClosed = true;
          }
        }
        const res = await authedFetch("/api/pr-fix-queue/requeue", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            repo: item.repo,
            pr: item.pr,
            isPrMergedOrClosed,
            // #1849 review: a distinct note keeps the confirmed release identifiable in the queue history.
            note: confirmation ? "writer-death confirmed release from queue page" : "requeue from queue page",
            // #1849: only the operator-confirmed retry carries the field; a
            // plain requeue never pre-arms the release. The echoed snapshot
            // token binds the release to the hand-out state the prompt named.
            ...(confirmation ? { confirmWriterDead: true, snapshotToken: confirmation.snapshotToken } : {}),
          }),
        });
        const data = await res.json().catch(() => null);
        if (!res.ok) {
          const confirmSnapshot = typeof data?.confirmSnapshot === "string" && data.confirmSnapshot !== "" ? data.confirmSnapshot : null;
          const message = data?.error || "Failed to requeue";
          if (confirmSnapshot) {
            // #1849 review: a confirmation refusal (initial or stale-snapshot)
            // re-parks this row's prompt with the snapshot the server just
            // named; anything else is a plain per-row failure banner.
            setRequeueConfirms((prev) => ({ ...prev, [key]: { item, message, snapshotToken: confirmSnapshot } }));
          } else {
            throw new Error(message);
          }
        } else {
          await fetchData();
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : "Failed to requeue";
        setRequeueErrors((prev) => ({ ...prev, [key]: message }));
      } finally {
        requeueInFlight.current.delete(key);
        setRequeueingKeys((prev) => {
          const next = new Set(prev);
          next.delete(key);
          return next;
        });
      }
    },
    [fetchData, dismissRequeueConfirm],
  );

  const requeue = useCallback((item: PrFixItem) => postRequeue(item), [postRequeue]);

  const blocked = items.filter((i) => i.status === "BLOCKED");
  const parked = items.filter((i) => i.status === "PARKED");
  const queued = items.filter((i) => i.status === "QUEUED");
  const waiting = items.filter((i) => i.status === "WAITING_EXTERNAL");

  if (loading) {
    return <div className="flex items-center justify-center h-64">Loading...</div>;
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold">PR Fix Queue</h1>
          <p className="text-muted-foreground">
            BLOCKED items need human attention. PARKED items are bounded exhaustion or
            operational failures and can be requeued once the underlying cause is fixed.
          </p>
        </div>
        <Button variant="outline" onClick={fetchData} disabled={loading}>
          <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
          Refresh
        </Button>
      </div>

      {error && (
        <Card className="border-destructive">
          <CardContent className="py-4 text-sm text-destructive">{error}</CardContent>
        </Card>
      )}
      {Object.entries(requeueErrors).map(([errorKey, message]) => (
        <Card key={errorKey} className="border-destructive">
          <CardContent className="py-4 text-sm text-destructive flex items-center justify-between gap-2">
            <span className="flex min-w-0 items-center gap-2">
              <Badge variant="destructive" className="shrink-0">{errorKey}</Badge>
              <span className="min-w-0 break-words">Requeue failed: {message}</span>
            </span>
            <Button size="sm" variant="outline" className="shrink-0" onClick={() => dismissRequeueError(errorKey)}>
              Dismiss
            </Button>
          </CardContent>
        </Card>
      ))}
      {Object.entries(requeueConfirms).map(([confirmKey, confirm]) => (
        <Card key={confirmKey} className="border-yellow-400">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              Requeue needs confirmation
              <Badge className="bg-yellow-100 text-yellow-700">
                {confirm.item.repo}#{confirm.item.pr}
              </Badge>
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {/* #1849: shown verbatim so the operator confirms the exact holders the API named. */}
            <p className="text-sm">{confirm.message}</p>
            <p className="text-sm text-muted-foreground">
              This generation was handed to a worker. Confirm only if that worker
              is gone — releasing now fences out any report the worker still sends
              as a stale generation.
            </p>
            <div className="flex gap-2">
              <Button size="sm" onClick={() => postRequeue(confirm.item, { snapshotToken: confirm.snapshotToken })}>
                Confirm writer is dead — release
              </Button>
              <Button size="sm" variant="outline" onClick={() => dismissRequeueConfirm(confirmKey)}>
                Cancel
              </Button>
            </div>
          </CardContent>
        </Card>
      ))}

      <Card className={blocked.length > 0 ? "border-destructive" : ""}>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <AlertTriangle className="h-5 w-5 text-destructive" />
            Blocked — needs human
            {blocked.length > 0 && (
              <Badge variant="destructive" className="ml-2">{blocked.length}</Badge>
            )}
          </CardTitle>
        </CardHeader>
        <CardContent>
          {blocked.length === 0 ? (
            <div className="text-center py-8">
              <p className="text-muted-foreground">No blocked items.</p>
              <p className="text-sm text-muted-foreground mt-1">
                BLOCKED items appear here when a PR fix requires human intervention.
              </p>
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Repo / PR</TableHead>
                  <TableHead>Reason</TableHead>
                  <TableHead>Lane</TableHead>
                  <TableHead>Queued At</TableHead>
                  <TableHead></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {blocked.map((item) => (
                  <TableRow key={item.id}>
                    <TableCell>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => requeue(item)}
                        disabled={requeueingKeys.has(requeueKey(item))}
                        className="mb-1"
                      >
                        {requeueingKeys.has(requeueKey(item)) ? "Requeueing…" : "Requeue"}
                      </Button>
                      <div className="font-medium text-sm">{prTitle(item)}</div>
                      <div className="text-xs text-muted-foreground">{item.repo}</div>
                    </TableCell>
                    <TableCell className="text-sm text-destructive max-w-xs truncate">{item.reason}</TableCell>
                    <TableCell>
                      <Badge variant="secondary" className={item.lane === "NEEDS_HUMAN" ? "bg-red-100 text-red-700" : ""}>
                        {item.lane}
                      </Badge>
                    </TableCell>
                    <TableCell className="text-sm text-muted-foreground">{formatTime(item.queuedAt)}</TableCell>
                    <TableCell>
                      <a
                        href={prLink(item)}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-muted-foreground hover:text-primary"
                      >
                        <ExternalLink className="h-4 w-4" />
                      </a>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <Card className={parked.length > 0 ? "border-yellow-400" : ""}>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <PauseCircle className="h-5 w-5 text-yellow-600" />
            Parked — bounded exhaustion / operational failure
            {parked.length > 0 && (
              <Badge className="ml-2 bg-yellow-100 text-yellow-700">{parked.length}</Badge>
            )}
          </CardTitle>
        </CardHeader>
        <CardContent>
          {parked.length === 0 ? (
            <div className="text-center py-8">
              <p className="text-muted-foreground">No parked items.</p>
              <p className="text-sm text-muted-foreground mt-1">
                PARKED items appear here when automation reached its bound (no-progress,
                infra failure, security failure). They are not labeled needs-human.
              </p>
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Repo / PR</TableHead>
                  <TableHead>Reason</TableHead>
                  <TableHead>Outcome</TableHead>
                  <TableHead>Lane</TableHead>
                  <TableHead>Queued At</TableHead>
                  <TableHead></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {parked.map((item) => (
                  <TableRow key={item.id}>
                    <TableCell>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => requeue(item)}
                        disabled={requeueingKeys.has(requeueKey(item))}
                        className="mb-1"
                      >
                        {requeueingKeys.has(requeueKey(item)) ? "Requeueing…" : "Requeue"}
                      </Button>
                      <div className="font-medium text-sm">{prTitle(item)}</div>
                      <div className="text-xs text-muted-foreground">{item.repo}</div>
                    </TableCell>
                    <TableCell className="text-sm max-w-xs truncate">{item.reason}</TableCell>
                    <TableCell className="text-sm text-muted-foreground">
                      {parkedReason(item)}
                    </TableCell>
                    <TableCell>
                      <Badge variant="secondary">{item.lane}</Badge>
                    </TableCell>
                    <TableCell className="text-sm text-muted-foreground">{formatTime(item.queuedAt)}</TableCell>
                    <TableCell>
                      <a
                        href={prLink(item)}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-muted-foreground hover:text-primary"
                      >
                        <ExternalLink className="h-4 w-4" />
                      </a>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <Card className="border-blue-200">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            Waiting on external prerequisite
            {waiting.length > 0 && <Badge className="ml-2">{waiting.length}</Badge>}
          </CardTitle>
        </CardHeader>
        <CardContent>
          {waiting.length === 0 ? <p className="text-center py-8 text-muted-foreground">No external waits.</p> : (
            <Table>
              <TableHeader><TableRow><TableHead>Repo / PR</TableHead><TableHead>Dependency</TableHead><TableHead>Last-known explanation</TableHead><TableHead>Retry At</TableHead></TableRow></TableHeader>
              <TableBody>{waiting.map((item) => <TableRow key={item.id}>
                <TableCell><a href={prLink(item)} target="_blank" rel="noopener noreferrer" className="font-medium hover:underline">{prTitle(item)}</a><div className="text-xs text-muted-foreground">{item.repo}</div></TableCell>
                <TableCell className="text-sm">{item.legacyWait
                  ? <Badge className="bg-amber-100 text-amber-800">legacy wait — no structured dependency (#1250)</Badge>
                  : item.externalWait
                    ? <span className="text-xs"><span className="font-medium">{item.externalWait.kind}</span> · {item.externalWait.ref} <span className="text-muted-foreground">→ {item.externalWait.trigger.kind}</span></span>
                    : <span className="text-xs text-muted-foreground">unknown</span>}
                </TableCell>
                <TableCell className="text-sm">{item.latestNote || item.reason}</TableCell>
                <TableCell className="text-sm text-muted-foreground">{item.retryAt ? formatTime(item.retryAt) : "Not scheduled"}</TableCell>
              </TableRow>)}</TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            Queued
            {queued.length > 0 && (
              <Badge className="bg-yellow-100 text-yellow-700">{queued.length}</Badge>
            )}
          </CardTitle>
        </CardHeader>
        <CardContent>
          {queued.length === 0 ? (
            <div className="text-center py-8">
              <p className="text-muted-foreground">No queued items.</p>
              <p className="text-sm text-muted-foreground mt-1">
                QUEUED items are waiting for automation to process.
              </p>
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Repo / PR</TableHead>
                  <TableHead>Reason</TableHead>
                  <TableHead>Lane</TableHead>
                  <TableHead>Queued At</TableHead>
                  <TableHead></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {queued.map((item) => (
                  <TableRow key={item.id}>
                    <TableCell>
                      {handedOutAtCurrentGeneration(item) && (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => requeue(item)}
                          disabled={requeueingKeys.has(requeueKey(item))}
                          className="mb-1"
                        >
                          {requeueingKeys.has(requeueKey(item)) ? "Requeueing…" : "Requeue"}
                        </Button>
                      )}
                      <div className="font-medium text-sm">{prTitle(item)}</div>
                      <div className="text-xs text-muted-foreground">{item.repo}</div>
                    </TableCell>
                    <TableCell className="text-sm max-w-xs truncate">{item.reason}</TableCell>
                    <TableCell>
                      <Badge variant="secondary">{item.lane}</Badge>
                      {item.humanOwned && (
                        <Badge className="ml-1 bg-purple-100 text-purple-800" title={`Claimed by human${item.claimant ? ` (${item.claimant})` : ""}; never auto-offered to connectors (#1615)`}>
                          claimed by human
                        </Badge>
                      )}
                      {item.claimantAmbiguous && (
                        <Badge className="ml-1 bg-amber-100 text-amber-800" title="Ownership sources conflict (e.g. several distinct agent labels on the cached issue); hand-out stays refused until re-ingestion, an operator requeue, or a maintainer claimant repair resolves it (#1623)">
                          claimant ambiguous
                        </Badge>
                      )}
                    </TableCell>
                    <TableCell className="text-sm text-muted-foreground">{formatTime(item.queuedAt)}</TableCell>
                    <TableCell>
                      <a
                        href={prLink(item)}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-muted-foreground hover:text-primary"
                      >
                        <ExternalLink className="h-4 w-4" />
                      </a>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}