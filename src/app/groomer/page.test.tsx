import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, within } from "@testing-library/react";

const { mockAuthedFetch } = vi.hoisted(() => ({
  mockAuthedFetch: vi.fn(),
}));

vi.mock("@/lib/client-auth", () => ({
  authedFetch: mockAuthedFetch,
}));

import GroomerHistoryPage from "./page";

const HEAD_SHA = "a".repeat(40);
const DIGEST = "b".repeat(64);
const FINGERPRINT = "c".repeat(64);

function baseRun(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "run-1",
    repoFullName: "org/repo",
    issueNumber: 42,
    issueUrl: "https://github.com/org/repo/issues/42",
    status: "completed",
    stage: "applied",
    dryRun: false,
    model: "test-model",
    labelsBefore: ["status/backlog"],
    labelsAfter: ["status/ready"],
    laneBefore: "backlog",
    laneAfter: "local",
    errorMessage: null,
    createdAt: "2026-10-10T00:00:00.000Z",
    ...overrides,
  };
}

function appliedView(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    stage: "applied",
    status: "completed",
    evidence: {
      available: true,
      capturedAt: "2026-10-10T00:00:00.000Z",
      headSha: HEAD_SHA,
      pinnedRef: HEAD_SHA,
      defaultBranch: "main",
      evidenceDigest: DIGEST,
      issueFingerprint: FINGERPRINT,
      pinned: true,
      repositoryReadCount: 2,
      repositorySurfacedCount: 1,
      relatedWorkCount: 1,
      humanCommentCount: 2,
      automationCommentCount: 1,
      sources: [],
      warnings: [],
    },
    plan: { schemaVersion: 1, format: "grooming-plan", actionability: "ready", ready: true, admission: "implementation", summary: "Ready" },
    precondition: { recorded: true, ok: true, failures: [], checks: [{ name: "issue", status: "passed", detail: "unchanged" }], stale: false, unverifiable: false },
    application: { applicationKey: "key-1", applyOutcome: "applied", replayed: false, freshApplication: true, applicationCount: 1, lastApplicationAt: "2026-10-10T00:00:00.000Z", structuralLanding: false, applicationStatus: "applied" },
    decision: { close: null, readyPromotion: null, decomposition: null },
    ...overrides,
  };
}

describe("Hosted Groomer history page", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuthedFetch.mockImplementation((url: string) => {
      if (String(url).includes("/api/groomer/runs")) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve([]),
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
    });
  });

  it("shows the evidence column for pinned runs and no snapshot for legacy runs", async () => {
    mockAuthedFetch.mockImplementation((url: string) => {
      if (String(url).includes("/api/groomer/runs")) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve([
              baseRun({ view: appliedView() }),
              baseRun({ id: "run-legacy", issueNumber: 7, view: undefined }),
            ]),
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
    });

    render(<GroomerHistoryPage />);

    expect(await screen.findByText(HEAD_SHA.slice(0, 12))).toBeInTheDocument();
    expect(screen.getByText(`digest ${DIGEST.slice(0, 12)}`)).toBeInTheDocument();
    expect(screen.getByText("2 human / 1 automation")).toBeInTheDocument();
    expect(screen.getByText("no snapshot")).toBeInTheDocument();
  });

  it("expands a run to show revision, precondition, idempotency and decision evidence", async () => {
    mockAuthedFetch.mockImplementation((url: string) => {
      if (String(url).includes("/api/groomer/runs")) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve([
              baseRun({
                view: appliedView({
                  decision: {
                    close: { reason: "already_done", rationale: "verified at pinned head", confidence: "high", evidenceRefs: ["repo:src/a.ts"] },
                    readyPromotion: null,
                    decomposition: {
                      required: true,
                      reason: "parent audit",
                      confidence: null,
                      evidenceRefs: [],
                      childrenCreated: [{ number: 1300, url: "https://github.com/org/repo/issues/1300" }],
                      childrenReused: [],
                    },
                  },
                }),
              }),
            ]),
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
    });

    render(<GroomerHistoryPage />);

    const row = await screen.findByText(/org\/repo#42/);
    fireEvent.click(row);

    const panel = await screen.findByTestId("run-evidence-panel");
    expect(panel).toHaveTextContent(HEAD_SHA);
    expect(panel).toHaveTextContent("main");
    expect(panel).toHaveTextContent("evidence digest:");
    expect(panel).toHaveTextContent("2 human (authoritative)");
    expect(panel).toHaveTextContent("automation");
    expect(panel).toHaveTextContent("non-authoritative");
    expect(panel).toHaveTextContent("Close as already_done");
    expect(panel).toHaveTextContent("confidence: high");
    expect(panel).toHaveTextContent("verified at pinned head");
    expect(panel).toHaveTextContent("evidence: repo:src/a.ts");
    expect(panel).toHaveTextContent("Decomposition: parent audit");
    const childLink = panel.querySelector('a[href="https://github.com/org/repo/issues/1300"]');
    expect(childLink).not.toBeNull();
    expect(childLink).toHaveTextContent("#1300");
    expect(screen.getByText("fresh application")).toBeInTheDocument();
  });

  it("shows staleness and what changed for a stale-aborted run", async () => {
    mockAuthedFetch.mockImplementation((url: string) => {
      if (String(url).includes("/api/groomer/runs")) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve([
              baseRun({
                id: "run-stale",
                status: "stale",
                stage: "validated",
                view: appliedView({
                  status: "stale",
                  stage: "validated",
                  precondition: {
                    recorded: true,
                    ok: false,
                    failures: ["issue changed since the evidence snapshot: labels"],
                    checks: [
                      { name: "issue", status: "changed", detail: "issue changed since the evidence snapshot: labels" },
                      { name: "head", status: "passed", detail: "main head unchanged" },
                    ],
                    stale: true,
                    unverifiable: false,
                  },
                  application: { applicationKey: "key-2", applyOutcome: "stale", replayed: false, freshApplication: false, applicationCount: null, lastApplicationAt: null },
                }),
              }),
            ]),
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
    });

    render(<GroomerHistoryPage />);

    const row = await screen.findByText(/org\/repo#42/);
    fireEvent.click(row);

    const panel = await screen.findByTestId("run-evidence-panel");
    expect(within(panel).getAllByText("stale").length).toBeGreaterThan(0);
    expect(panel).toHaveTextContent("issue — changed: issue changed since the evidence snapshot: labels");
    expect(panel).toHaveTextContent("head — passed: main head unchanged");
    expect(panel).toHaveTextContent("issue changed since the evidence snapshot: labels");
    expect(panel).toHaveTextContent("stale");
    expect(within(panel).queryAllByText("fresh application")).toHaveLength(0);
  });

  it("marks a replayed run as visibly different from a fresh application", async () => {
    mockAuthedFetch.mockImplementation((url: string) => {
      if (String(url).includes("/api/groomer/runs")) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve([
              baseRun({
                view: appliedView({
                  application: {
                    applicationKey: "key-3",
                    applyOutcome: "replayed",
                    replayed: true,
                    freshApplication: false,
                    applicationCount: 2,
                    lastApplicationAt: "2026-10-09T00:00:00.000Z",
                  },
                }),
              }),
            ]),
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
    });

    render(<GroomerHistoryPage />);

    const row = await screen.findByText(/org\/repo#42/);
    fireEvent.click(row);

    const panel = await screen.findByTestId("run-evidence-panel");
    expect(within(panel).getAllByText("replayed").length).toBeGreaterThan(0);
    expect(panel).toHaveTextContent("a previous run with the same application key already applied this plan; nothing was written");
    expect(panel).toHaveTextContent("Recorded applications: 2");
    expect(within(panel).queryAllByText("fresh application")).toHaveLength(0);
  });

  it("tells the operator a legacy run carried no evidence snapshot", async () => {
    mockAuthedFetch.mockImplementation((url: string) => {
      if (String(url).includes("/api/groomer/runs")) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve([
              baseRun({
                id: "run-legacy",
                view: appliedView({
                  evidence: {
                    available: false,
                    capturedAt: null,
                    headSha: null,
                    pinnedRef: null,
                    defaultBranch: null,
                    evidenceDigest: null,
                    issueFingerprint: null,
                    pinned: false,
                    repositoryReadCount: 0,
                    repositorySurfacedCount: 0,
                    relatedWorkCount: 0,
                    humanCommentCount: 0,
                    automationCommentCount: 0,
                    sources: [],
                    warnings: [],
                  },
                  plan: { schemaVersion: null, format: "legacy", actionability: "ready", ready: null, admission: null, summary: "legacy" },
                }),
              }),
            ]),
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
    });

    render(<GroomerHistoryPage />);

    const row = await screen.findByText(/org\/repo#42/);
    fireEvent.click(row);

    const panel = await screen.findByTestId("run-evidence-panel");
    expect(panel).toHaveTextContent("No evidence snapshot was captured for this run (legacy run).");
  });

  it("lists evidence source identities and shows unknown confidence when unverifiable", async () => {
    mockAuthedFetch.mockImplementation((url: string) => {
      if (String(url).includes("/api/groomer/runs")) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve([
              baseRun({
                view: appliedView({
                  evidence: {
                    ...(appliedView().evidence as Record<string, unknown>),
                    repositoryReadCount: 1,
                    repositorySurfacedCount: 1,
                    relatedWorkCount: 1,
                    sources: [
                      { kind: "repository", path: "src/pinned.ts", via: "read", ref: HEAD_SHA },
                      { kind: "repository", path: "src/surfaced.ts", via: "surfaced", ref: null },
                      {
                        kind: "github_pull_request",
                        key: "github:pr:org/repo#12",
                        state: "merged",
                        url: "https://github.com/org/repo/pull/12",
                        via: "read",
                        observedAt: "2026-10-10T00:00:00.000Z",
                        closes: ["owner/repo#7"],
                      },
                    ],
                  },
                  decision: {
                    close: { reason: "already_done", rationale: "legacy close", confidence: null, evidenceRefs: ["repo:src/a.ts"] },
                    readyPromotion: null,
                    decomposition: null,
                  },
                }),
              }),
            ]),
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
    });

    render(<GroomerHistoryPage />);

    const row = await screen.findByText(/org\/repo#42/);
    fireEvent.click(row);

    const panel = await screen.findByTestId("run-evidence-panel");
    expect(panel).toHaveTextContent("src/pinned.ts");
    expect(panel).toHaveTextContent("read at " + HEAD_SHA.slice(0, 12));
    expect(panel).toHaveTextContent("src/surfaced.ts");
    expect(panel).toHaveTextContent("surfaced, unpinned");
    const prLink = panel.querySelector('a[href="https://github.com/org/repo/pull/12"]');
    expect(prLink).not.toBeNull();
    expect(prLink).toHaveTextContent("github:pr:org/repo#12");
    expect(panel).toHaveTextContent("pull_request, merged, read");
    expect(panel).toHaveTextContent("confidence: unknown");
  });

  it("renders the verdict cell from the view plan without validatedOutput", async () => {
    mockAuthedFetch.mockImplementation((url: string) => {
      if (String(url).includes("/api/groomer/runs")) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve([
              baseRun({ view: appliedView({ plan: { schemaVersion: 1, format: "grooming-plan", actionability: "ready", ready: true, admission: "implementation", summary: "Ready", citationCount: 2, materialUncertaintyCount: 1 } }) }),
              baseRun({
                id: "run-legacy",
                issueNumber: 7,
                view: appliedView({ plan: { schemaVersion: null, format: "legacy", actionability: "blocked", ready: null, admission: null, summary: "legacy", citationCount: 0, materialUncertaintyCount: 0 } }),
              }),
              baseRun({ id: "run-unknown", issueNumber: 9, view: undefined }),
            ]),
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
    });

    render(<GroomerHistoryPage />);

    expect(await screen.findByText("ready")).toBeInTheDocument();
    expect(screen.getByText("implementation")).toBeInTheDocument();
    expect(screen.getByText("2 cited, 1 open question")).toBeInTheDocument();
    expect(screen.getByText("blocked")).toBeInTheDocument();
    expect(screen.getByText("legacy")).toBeInTheDocument();
  });

  function mockFlow(opts: {
    view?: Record<string, unknown>;
    previewOk: boolean;
    previewBody: Record<string, unknown>;
    undoOk?: boolean;
    undoBody?: Record<string, unknown>;
  }) {
    mockAuthedFetch.mockImplementation((url: string) => {
      const target = String(url);
      if (target.includes("/api/groomer/runs")) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve([baseRun({ view: opts.view ?? appliedView() })]) });
      }
      if (target.includes("/undo-preview")) {
        return Promise.resolve({ ok: opts.previewOk, json: () => Promise.resolve(opts.previewBody) });
      }
      if (target.includes("/undo")) {
        return Promise.resolve({
          ok: opts.undoOk ?? true,
          json: () => Promise.resolve(opts.undoBody ?? { outcome: "complete", steps: [], auditLogId: "audit-1" }),
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
    });
  }

  async function expandRunAndOpenUndo() {
    render(<GroomerHistoryPage />);
    fireEvent.click(await screen.findByText(/org\/repo#42/));
    const panel = await screen.findByTestId("run-evidence-panel");
    fireEvent.click(within(panel).getByRole("button", { name: /Undo/ }));
    return panel;
  }

  it("previews an undo, shows the per-field diff, and executes on confirmation", async () => {
    mockFlow({
      previewOk: true,
      previewBody: {
        applicationKey: "key-1",
        repoFullName: "org/repo",
        issueNumber: 42,
        undoable: true,
        reason: null,
        message: null,
        dimensions: [
          { stepName: "labels", field: "labels", state: "at-source", current: ["status/ready"], removals: ["status/ready"], additions: ["status/backlog"], restore: null },
          { stepName: "lane", field: "currentLane", state: "at-source", current: "local", removals: [], additions: [], restore: "backlog" },
        ],
      },
      undoBody: {
        outcome: "complete",
        steps: [
          { step: "labels", status: "applied" },
          { step: "lane", status: "applied" },
        ],
        auditLogId: "audit-1",
      },
    });

    await expandRunAndOpenUndo();

    const confirm = await screen.findByTestId("undo-confirm");
    expect(confirm).toHaveTextContent("removes: status/ready");
    expect(confirm).toHaveTextContent("restores: status/backlog");
    expect(confirm).toHaveTextContent("restore: backlog");
    expect(within(confirm).getAllByText("at-source")).toHaveLength(2);

    fireEvent.click(within(confirm).getByRole("button", { name: "Confirm undo" }));

    const result = await screen.findByTestId("undo-result");
    expect(result).toHaveTextContent("Undo complete.");
    expect(result).toHaveTextContent("labels: applied");
    expect(result).toHaveTextContent("lane: applied");
  });

  it("sends no execute request when the operator cancels the confirmation", async () => {
    mockFlow({
      previewOk: true,
      previewBody: {
        undoable: true,
        reason: null,
        message: null,
        dimensions: [{ stepName: "labels", field: "labels", state: "at-source", current: [], removals: ["status/ready"], additions: ["status/backlog"], restore: null }],
      },
    });

    await expandRunAndOpenUndo();

    const confirm = await screen.findByTestId("undo-confirm");
    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));

    expect(await screen.findByRole("button", { name: /Undo/ })).toBeInTheDocument();
    const executed = mockAuthedFetch.mock.calls.some(([url, options]) => {
      const target = String(url);
      return target.includes("/undo") && !target.includes("/undo-preview") && (options as RequestInit | undefined)?.method === "POST";
    });
    expect(executed).toBe(false);
  });

  it("shows the refusal reason instead of a diff when the preview refuses", async () => {
    mockFlow({
      previewOk: false,
      previewBody: {
        error: "the live state no longer matches the recorded post-state",
        outcome: "refused",
        applicationKey: "key-1",
        repoFullName: "org/repo",
        issueNumber: 42,
        undoable: false,
        reason: "stale",
        message: "the live state no longer matches the recorded post-state",
        dimensions: [{ stepName: "labels", field: "labels", state: "drift", current: ["status/ready", "human/added"], removals: [], additions: [], restore: null }],
      },
    });

    await expandRunAndOpenUndo();

    const refusal = await screen.findByTestId("undo-refusal");
    expect(refusal).toHaveTextContent("the live state no longer matches the recorded post-state");
    expect(refusal).toHaveTextContent("reason: stale");
    expect(refusal).toHaveTextContent("drift");
    expect(refusal).toHaveTextContent("drifted from source; undo will refuse");
    expect(refusal).not.toHaveTextContent("nothing to change");
    expect(within(refusal).queryByRole("button", { name: "Confirm undo" })).toBeNull();
  });

  it("reports a partial undo truthfully with the steps that landed", async () => {
    mockFlow({
      previewOk: true,
      previewBody: {
        undoable: true,
        reason: null,
        message: null,
        dimensions: [{ stepName: "labels", field: "labels", state: "at-source", current: [], removals: ["status/ready"], additions: ["status/backlog"], restore: null }],
      },
      undoOk: false,
      undoBody: {
        error: "Undo partially applied",
        applicationKey: "key-1",
        outcome: "partial",
        repoFullName: "org/repo",
        issueNumber: 42,
        steps: [
          { step: "labels", status: "applied" },
          { step: "lane", status: "failed", detail: "github write failed" },
        ],
        auditLogId: "audit-2",
      },
    });

    await expandRunAndOpenUndo();

    const confirm = await screen.findByTestId("undo-confirm");
    fireEvent.click(within(confirm).getByRole("button", { name: "Confirm undo" }));

    const result = await screen.findByTestId("undo-result");
    expect(result).toHaveTextContent("Undo partially applied");
    expect(result).toHaveTextContent("A retry recomputes from the live state; it never compounds.");
    expect(result).toHaveTextContent("labels: applied");
    expect(result).toHaveTextContent("lane: failed — github write failed");
  });

  it("shows no undo control for a run whose application view carries no key", async () => {
    mockFlow({
      view: appliedView({
        application: { applicationKey: null, applyOutcome: null, replayed: false, freshApplication: false, applicationCount: null, lastApplicationAt: null },
      }),
      previewOk: true,
      previewBody: { undoable: true, reason: null, message: null, dimensions: [] },
    });

    render(<GroomerHistoryPage />);
    fireEvent.click(await screen.findByText(/org\/repo#42/));
    const panel = await screen.findByTestId("run-evidence-panel");

    expect(within(panel).queryByTestId("undo-control")).toBeNull();
  });

  it("shows no undo control for runs whose application never landed", async () => {
    const cases = [
      { run: { dryRun: true }, outcome: "dry_run" },
      { run: { mode: "observe" }, outcome: "would_replay" },
      { run: {}, outcome: "failed" },
      { run: {}, outcome: "stale" },
      { run: {}, outcome: "unverifiable" },
      { run: {}, outcome: "replayed" },
      { run: {}, outcome: "busy" },
    ];
    for (const [index, testCase] of cases.entries()) {
      const issueNumber = 100 + index;
      mockAuthedFetch.mockImplementation((url: string) => {
        if (String(url).includes("/api/groomer/runs")) {
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve([
                baseRun({
                  id: `run-${index}`,
                  issueNumber,
                  ...testCase.run,
                  view: appliedView({
                    application: {
                      applicationKey: `key-${index}`,
                      applyOutcome: testCase.outcome,
                      replayed: testCase.outcome === "replayed",
                      freshApplication: false,
                      applicationCount: 1,
                      lastApplicationAt: "2026-10-10T00:00:00.000Z",
                    },
                  }),
                }),
              ]),
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
      });

      const { unmount } = render(<GroomerHistoryPage />);
      fireEvent.click(await screen.findByText(new RegExp(`org/repo#${issueNumber}`)));
      const panel = await screen.findByTestId("run-evidence-panel");
      expect(within(panel).queryByTestId("undo-control")).toBeNull();
      unmount();
    }
  });

  it("hides the undo control of a landed application whose structural effects cannot be inverted", async () => {
    mockFlow({
      view: appliedView({
        application: {
          applicationKey: "key-close",
          applyOutcome: "applied",
          replayed: false,
          freshApplication: true,
          applicationCount: 1,
          lastApplicationAt: "2026-10-10T00:00:00.000Z",
          structuralLanding: true,
        },
      }),
      previewOk: true,
      previewBody: { undoable: true, reason: null, message: null, dimensions: [] },
    });

    render(<GroomerHistoryPage />);
    fireEvent.click(await screen.findByText(/org\/repo#42/));
    const panel = await screen.findByTestId("run-evidence-panel");

    expect(within(panel).queryByTestId("undo-control")).toBeNull();
    expect(within(panel).getByTestId("undo-unavailable")).toHaveTextContent(
      "No undo offered: this application landed a decomposition or a closure",
    );
  });

  it("hides the undo control once a settled undo has released the application", async () => {
    mockFlow({
      view: appliedView({
        application: {
          applicationKey: "key-undone",
          applyOutcome: "applied",
          replayed: false,
          freshApplication: true,
          applicationCount: 1,
          lastApplicationAt: "2026-10-10T00:00:00.000Z",
          structuralLanding: false,
          applicationStatus: "undone",
        },
      }),
      previewOk: true,
      previewBody: { undoable: true, reason: null, message: null, dimensions: [] },
    });

    render(<GroomerHistoryPage />);
    fireEvent.click(await screen.findByText(/org\/repo#42/));
    const panel = await screen.findByTestId("run-evidence-panel");

    // The run's own apply outcome still reads `applied`; the application's
    // current status is what ends the undo affordance (#1739 review).
    expect(within(panel).queryByTestId("undo-control")).toBeNull();
    expect(within(panel).getByTestId("undo-already-undone")).toHaveTextContent("already undone");
    expect(within(panel).queryByTestId("undo-unavailable")).toBeNull();
  });

  it("shows the undo control for a noop local landing", async () => {
    mockFlow({
      view: appliedView({
        application: {
          applicationKey: "key-noop",
          applyOutcome: "noop",
          replayed: false,
          freshApplication: false,
          applicationCount: 1,
          lastApplicationAt: "2026-10-10T00:00:00.000Z",
          structuralLanding: false,
        },
      }),
      previewOk: true,
      previewBody: { undoable: true, reason: null, message: null, dimensions: [] },
    });

    await expandRunAndOpenUndo();

    expect(await screen.findByTestId("undo-confirm")).toBeInTheDocument();
  });

  it("shows nothing to change (not the drift text) for an at-target labels dimension", async () => {
    mockFlow({
      previewOk: true,
      previewBody: {
        undoable: true,
        reason: null,
        message: null,
        dimensions: [{ stepName: "labels", field: "labels", state: "at-target", current: ["status/backlog"], removals: [], additions: [], restore: null }],
      },
    });

    await expandRunAndOpenUndo();

    const confirm = await screen.findByTestId("undo-confirm");
    expect(confirm).toHaveTextContent("nothing to change");
    expect(confirm).not.toHaveTextContent("drifted from source");
  });

  it("does not report success for a 200 undo carrying an unrecognized outcome", async () => {
    mockFlow({
      previewOk: true,
      previewBody: {
        undoable: true,
        reason: null,
        message: null,
        dimensions: [{ stepName: "labels", field: "labels", state: "at-source", current: [], removals: ["status/ready"], additions: ["status/backlog"], restore: null }],
      },
      undoOk: true,
      undoBody: { outcome: "weird", steps: [{ step: "labels", status: "applied" }], auditLogId: "audit-3" },
    });

    await expandRunAndOpenUndo();

    const confirm = await screen.findByTestId("undo-confirm");
    fireEvent.click(within(confirm).getByRole("button", { name: "Confirm undo" }));

    const result = await screen.findByTestId("undo-result");
    expect(result).toHaveTextContent("The undo returned an unexpected result.");
    expect(result).toHaveTextContent('reported "weird"');
    expect(result).not.toHaveTextContent("Undo complete.");
  });
});
