import { render, screen } from "@testing-library/react";
import React from "react";
import { describe, expect, it } from "vitest";
import { LaneAvailabilitySummaryStrip } from "./lane-availability-summary";
import type { LaneAvailabilitySummary } from "@/lib/lane-routing";

function summary(overrides: Partial<LaneAvailabilitySummary> = {}): LaneAvailabilitySummary {
  return {
    id: "frontier",
    title: "Frontier",
    claimable: true,
    role: "escalation",
    state: "disabled",
    policy: "fallback",
    fallbackLane: "local",
    effectiveDestination: "local",
    allowEscalationOnlyFallback: true,
    reason: 'Lane "frontier" is disabled by configuration; policy "fallback" routes to "local"',
    affectedCount: 3,
    lastEvidence: { source: "config", state: "disabled", detail: "availability=disabled" },
    ...overrides,
  };
}

describe("LaneAvailabilitySummaryStrip", () => {
  it("renders configured lane, effective destination, reason, affected count and last evidence", () => {
    render(<React.Fragment><LaneAvailabilitySummaryStrip summaries={[summary()]} /></React.Fragment>);

    const card = screen.getByTestId("lane-availability-frontier");
    expect(card).toHaveAttribute("data-state", "disabled");
    expect(card).toHaveTextContent("Frontier");
    expect(card).toHaveTextContent("Configured: frontier");
    expect(card).toHaveTextContent("Effective: local");
    expect(card).toHaveTextContent("Affected: 3");
    expect(card).toHaveTextContent("disabled by configuration");
    expect(card).toHaveTextContent("Last evidence: config: availability=disabled");
  });

  it("shows consumer signal evidence and stale unknown warning", () => {
    render(
      <React.Fragment>
        <LaneAvailabilitySummaryStrip
          summaries={[summary({
            state: "unknown",
            policy: "wait",
            effectiveDestination: "frontier",
            reason: 'Lane "frontier" availability is unknown: consumer telemetry is stale and reassignment is not authorized',
            affectedCount: 2,
            lastEvidence: {
              source: "consumer-signal",
              state: "available",
              agentName: "worker-a",
              observedAt: "2026-12-25T11:00:00.000Z",
              stale: true,
            },
          })]}
        />
      </React.Fragment>,
    );

    const card = screen.getByTestId("lane-availability-frontier");
    expect(card).toHaveTextContent("unknown");
    expect(card).toHaveTextContent("consumer signal available by worker-a");
    expect(card).toHaveTextContent("stale");
    expect(card).toHaveTextContent("Reassignment is not authorized");
  });
});
