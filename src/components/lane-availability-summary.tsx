import type { LaneAvailabilitySummary } from "@/lib/lane-routing";

const STATE_LABELS: Record<LaneAvailabilitySummary["state"], string> = {
  available: "available",
  disabled: "disabled",
  unserved: "unserved",
  temporarily_busy: "temporarily busy",
  unknown: "unknown",
};

function evidenceLabel(summary: LaneAvailabilitySummary): string {
  const evidence = summary.lastEvidence;
  if (!evidence) return "no evidence";
  if (evidence.source === "config") return `config: ${evidence.detail ?? "disabled"}`;
  const stale = evidence.stale ? " (stale)" : "";
  const agent = evidence.agentName ? ` by ${evidence.agentName}` : "";
  const at = evidence.observedAt ? ` at ${evidence.observedAt}` : "";
  return `consumer signal ${evidence.state ?? "unknown"}${agent}${at}${stale}`;
}

export function LaneAvailabilitySummaryStrip({ summaries }: { summaries: LaneAvailabilitySummary[] }) {
  if (summaries.length === 0) return null;
  return (
    <section aria-label="Lane availability" className="rounded-md border p-3 text-xs" data-testid="lane-availability-summary">
      <h2 className="mb-2 text-sm font-semibold">Lane availability</h2>
      <div className="grid gap-2 md:grid-cols-2 xl:grid-cols-3">
        {summaries.map((summary) => {
          const stateLabel = STATE_LABELS[summary.state];
          const changed = summary.effectiveDestination !== summary.id || summary.state !== "available";
          return (
            <div
              key={summary.id}
              className="rounded border p-2"
              data-testid={`lane-availability-${summary.id}`}
              data-state={summary.state}
            >
              <div className="flex flex-wrap items-center gap-2">
                <strong>{summary.title}</strong>
                <code>{summary.id}</code>
                <span
                  className={
                    summary.state === "available"
                      ? "text-green-700"
                      : summary.state === "unknown"
                        ? "text-muted-foreground"
                        : "text-amber-700"
                  }
                >
                  {stateLabel}
                </span>
              </div>
              <div className="mt-1 text-muted-foreground">
                Configured: <code>{summary.id}</code>
                {" · "}Effective: <code>{summary.effectiveDestination ?? summary.id}</code>
                {" · "}Policy: <code>{summary.policy}</code>
                {" · "}Affected: {summary.affectedCount}
              </div>
              <div className="mt-1">
                <span className="text-muted-foreground">Reason: </span>
                {summary.reason}
              </div>
              <div className="mt-1">
                <span className="text-muted-foreground">Last evidence: </span>
                {evidenceLabel(summary)}
              </div>
              {changed && summary.state === "unknown" && (
                <div className="mt-1 text-amber-700">Reassignment is not authorized from stale or unknown evidence.</div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
