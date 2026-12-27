"use client";

import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { Issue, LABEL_COLOR_TOKENS, LABEL_COLOR_FALLBACK_TOKEN, AGENT_PREFIX, OWNER_PREFIX, GROOM_ACTION_LABELS, GroomAction, isValidGroomAction, isSupersededGroomReason, getAgentFromLabels, getOwnerFromLabels, getPriorityFromLabels } from "@/types";
import type { LaneConfig } from "@/lib/lane-config";

import { GitPullRequest, MessageSquare, ExternalLink, MoreVertical, User, Users, X, Scissors, AlertTriangle, Info, Ban } from "lucide-react";
import { useState, useCallback } from "react";
import { authedFetch } from "@/lib/client-auth";

interface IssueCardProps {
  issue: Issue;
  lanes?: LaneConfig[];
  isDragging?: boolean;
  onIssueUpdate?: (updatedIssue: Issue) => void;
}

/** Turn a linked-PR-health follow-up reason code into human-readable text. */
function formatFollowupReason(reason: string): string {
  switch (reason) {
    case "changes_requested":
      return "changes requested";
    case "failing_checks":
      return "failing checks";
    case "merge_conflict":
      return "merge conflict";
    default:
      return reason.startsWith("merge_state_") ? reason.replace("merge_state_", "merge state: ") : reason;
  }
}

/** Normalize a hex color string to always include a leading `#`. */
function normalizeHexColor(color: string): string {
  return color.startsWith("#") ? color : `#${color}`;
}

function laneEvidenceText(evidence: NonNullable<Issue["laneRouting"]>["lastEvidence"]): string {
  if (!evidence) return "none";
  if (evidence.source === "config") return `config (${evidence.detail ?? "disabled"})`;
  const stale = evidence.stale ? ", stale" : "";
  const agent = evidence.agentName ? ` by ${evidence.agentName}` : "";
  const at = evidence.observedAt ? ` at ${evidence.observedAt}` : "";
  return `signal ${evidence.state ?? "unknown"}${agent}${at}${stale}`;
}

export function IssueCard({ issue, lanes, isDragging, onIssueUpdate }: IssueCardProps) {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
  } = useSortable({ id: issue.id });

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
  };

  const [menuOpen, setMenuOpen] = useState(false);
  const [loadingAction, setLoadingAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [agents, setAgents] = useState<string[]>([]);
  const [fetchingAgents, setFetchingAgents] = useState(false);
  const [ownerNameInput, setOwnerNameInput] = useState("");

  // Groom state
  const [groomAction, setGroomAction] = useState<GroomAction | null>(null);
  const [groomSummary, setGroomSummary] = useState("");
  const [groomReason, setGroomReason] = useState("");

  // Unclaim confirm dialog state (issue #564)
  const [unclaimConfirmOpen, setUnclaimConfirmOpen] = useState(false);
  const [unclaimLoading, setUnclaimLoading] = useState(false);

  const statusLabel = issue.labels.find((l) => l.startsWith("status/"));
  const statusColor = (statusLabel && LABEL_COLOR_TOKENS[statusLabel]) || LABEL_COLOR_FALLBACK_TOKEN;

  const agentLabel = getAgentFromLabels(issue.labels);
  const ownerLabel = getOwnerFromLabels(issue.labels);
  const priorityLabel = getPriorityFromLabels(issue.labels);
  const agentName = agentLabel?.replace(AGENT_PREFIX, "");
  const laneRouting = issue.laneRouting ?? null;
  const configuredLane = laneRouting?.configuredLane ?? issue.currentLane;
  const laneRoutingChanged = Boolean(
    laneRouting &&
      (laneRouting.state !== "available" ||
        laneRouting.held ||
        laneRouting.effectiveLane !== laneRouting.configuredLane),
  );

  // Fetch available agents on mount (once)
  const fetchAgents = useCallback(async () => {
    if (agents.length > 0 || fetchingAgents) return;
    setFetchingAgents(true);
    try {
      const res = await authedFetch("/api/issues/actions/agents");
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.agents)) setAgents(data.agents);
      }
    } catch {
      // Silently fail — agents list is optional
    } finally {
      setFetchingAgents(false);
    }
  }, [agents.length, fetchingAgents]);

  // Trigger fetch when menu opens
  const handleMenuToggle = (open: boolean) => {
    setMenuOpen(open);
    if (open) fetchAgents();
  };

  // Refresh the board after a successful action
  const handleSuccess = async () => {
    setLoadingAction(null);
    setError(null);
    setOwnerNameInput("");

    // Trigger a repo-scoped sync to pick up label changes from GitHub
    try {
      await authedFetch("/api/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repoFullName: issue.repository.fullName }),
      });
    } catch {
      // Sync failure is non-blocking
    }

    if (onIssueUpdate) {
      // Re-fetch the issue data by triggering a board refresh
      onIssueUpdate(issue);
    }

    setMenuOpen(false);
  };

  const handleError = (msg: string) => {
    setError(msg);
    setLoadingAction(null);
  };

  /** Shared POST wrapper for assignment endpoints. */
  async function postAssignmentAction(
    endpoint: string,
    loadingKey: string,
    payload: Record<string, unknown>,
    fallbackError: string,
  ) {
    setLoadingAction(loadingKey);
    setError(null);
    try {
      const res = await authedFetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          issueId: issue.id,
          repoFullName: issue.repository.fullName,
          issueNumber: issue.number,
          ...payload,
        }),
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || `HTTP ${res.status}`);
      }

      await handleSuccess();
    } catch (err) {
      handleError(err instanceof Error ? err.message : fallbackError);
    }
  }

  async function handleAssign(type: "agent" | "owner", name: string) {
    const value = type === "agent" ? `${AGENT_PREFIX}${name}` : `${OWNER_PREFIX}${name}`;
    await postAssignmentAction(
      "/api/issues/actions",
      `${type}-${name}`,
      {
        action: type === "agent" ? "assign_agent" : "assign_owner",
        value,
      },
      "Assignment failed",
    );
  }

  async function handleUnassign(type: "agent" | "owner") {
    await postAssignmentAction(
      "/api/issues/unassign",
      `unassign-${type}`,
      { action: type === "agent" ? "unassign_agent" : "unassign_owner" },
      "Unassignment failed",
    );
  }

  /**
   * Operator-initiated unclaim (issue #564): releases the lease, marks
   * AgentWork RELEASED, flips status/in-progress -> status/ready, removes
   * the agent/* label, and writes a unclaim_issue_by_operator audit row.
   */
  async function handleUnclaimConfirm() {
    if (!agentName) return;
    setUnclaimLoading(true);
    setError(null);
    try {
      const res = await authedFetch("/api/issues/unclaim", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          issueId: issue.id,
          repoFullName: issue.repository.fullName,
          issueNumber: issue.number,
          agentName,
        }),
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || `HTTP ${res.status}`);
      }

      setUnclaimConfirmOpen(false);
      await handleSuccess();
    } catch (err) {
      // Keep the dialog open and surface the error inside it so the user
      // can dismiss or retry without losing context.
      const msg = err instanceof Error ? err.message : "Unclaim failed";
      setError(msg);
      setLoadingAction(null);
    } finally {
      setUnclaimLoading(false);
    }
  }

  async function handleAssignOwnerSubmit(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = ownerNameInput.trim();
    if (!trimmed) return;
    await handleAssign("owner", trimmed);
  }

  async function handleGroom(action: GroomAction) {
    const reasonField = action === "mark_not_ready" ? "notReadyReason"
      : action === "mark_blocked" ? "blockedReason"
      : action === "mark_needs_info" ? "needsInfoReason"
      : undefined;

    const reasonValue = reasonField ? groomReason.trim() : undefined;
    if (reasonField && (!reasonValue || reasonValue.length === 0)) {
      setError(`A ${reasonField.replace(/([A-Z])/g, " $1").toLowerCase()} is required for this action`);
      return;
    }

    setLoadingAction(`groom-${action}`);
    setError(null);
    try {
      const res = await authedFetch("/api/issues/groom", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          issueId: issue.id,
          repoFullName: issue.repository.fullName,
          issueNumber: issue.number,
          action,
          groomingSummary: groomSummary.trim() || undefined,
          ...(reasonField && reasonValue ? { [reasonField]: reasonValue } : {}),
        }),
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || `HTTP ${res.status}`);
      }

      setGroomAction(null);
      setGroomSummary("");
      setGroomReason("");

      // Build updated issue with grooming state for reactivity
      const groomedIssue: Issue = {
        ...issue,
        ...(action === "promote_to_ready" ? { labels: ["status/ready", ...issue.labels.filter((l) => !l.startsWith("status/"))] } : {}),
        groomedAt: new Date(),
        groomingSummary: groomSummary.trim() || null,
        ...(action === "mark_not_ready" ? { notReadyReason: groomReason.trim() } : {}),
        ...(action === "mark_blocked" ? { blockedReason: groomReason.trim() } : {}),
        ...(action === "mark_needs_info" ? { needsInfoReason: groomReason.trim() } : {}),
      };

      await handleSuccess();
      onIssueUpdate?.(groomedIssue);
    } catch (err) {
      handleError(err instanceof Error ? err.message : "Grooming failed");
    }
  }

  function resetGroomForm() {
    setGroomAction(null);
    setGroomSummary("");
    setGroomReason("");
    setError(null);
  }

  return (
    <Card
      ref={setNodeRef}
      style={style}
      {...attributes}
      {...listeners}
      className={cn(
        "cursor-grab active:cursor-grabbing relative",
        isDragging && "opacity-50 ring-2 ring-primary"
      )}
    >
      <CardHeader className="p-3 pb-1">
        <div className="flex items-start justify-between gap-2">
          <span className="text-xs font-mono text-muted-foreground">
            #{issue.number}
          </span>
          <div className="flex items-center gap-1">
            {issue.commentsCount > 0 && (
              <span className="flex items-center text-xs text-muted-foreground">
                <MessageSquare className="h-3 w-3 mr-0.5" />
                {issue.commentsCount}
              </span>
            )}
            <a
              href={issue.url}
              target="_blank"
              rel="noopener noreferrer"
              className="text-muted-foreground hover:text-primary"
              onClick={(e) => e.stopPropagation()}
            >
              <ExternalLink className="h-3 w-3" />
            </a>
            {/* Operator-facing Unclaim button (issue #564). Only shown when the
                issue actually has an agent/* label so the affordance is
                discoverable without rummaging through the dropdown. */}
            {agentLabel && agentName && (
              <button
                className="text-xs px-1.5 py-0.5 rounded text-muted-foreground hover:text-destructive hover:bg-destructive/10 disabled:opacity-50"
                onClick={(e) => {
                  e.stopPropagation();
                  setError(null);
                  setUnclaimConfirmOpen(true);
                }}
                disabled={loadingAction !== null || unclaimLoading}
                aria-label={`Unclaim from ${agentName}`}
                title={`Unclaim from ${agentName}`}
                data-testid="unclaim-button"
              >
                Unclaim
              </button>
            )}
            {/* Assignment controls dropdown trigger */}
            <div className="relative">
              <button
                className="text-muted-foreground hover:text-primary p-0.5 rounded"
                onClick={(e) => {
                  e.stopPropagation();
                  handleMenuToggle(!menuOpen);
                }}
                aria-label="Assignment controls"
              >
                <MoreVertical className="h-3 w-3" />
              </button>
              {menuOpen && (
                <>
                  {/* Backdrop to close menu */}
                  <div
                    className="fixed inset-0 z-40"
                    onClick={() => handleMenuToggle(false)}
                  />
                  {/* Dropdown menu */}
                  <div className="absolute right-0 top-full z-50 mt-1 w-64 bg-popover border rounded-md shadow-lg p-2 text-popover-foreground">
                    {error && (
                      <div className="text-xs text-destructive mb-2 p-2 bg-destructive/10 rounded">
                        {error}
                      </div>
                    )}

                    {/* Current assignments */}
                    {(agentLabel || ownerLabel) && (
                      <div className="mb-2 pb-2 border-b">
                        <p className="text-xs font-medium mb-1 text-muted-foreground">Currently assigned</p>
                        {agentLabel && (
                          <div className="flex items-center justify-between text-xs mb-1">
                            <span className="px-1.5 py-0.5 rounded bg-purple-100 text-purple-700">
                              Agent: {agentLabel.replace(AGENT_PREFIX, "")}
                            </span>
                            <button
                              className="text-muted-foreground hover:text-destructive ml-2"
                              onClick={(e) => {
                                e.stopPropagation();
                                handleUnassign("agent");
                              }}
                              disabled={loadingAction !== null}
                              aria-label={`Unassign agent ${agentLabel.replace(AGENT_PREFIX, "")}`}
                            >
                              <X className="h-3 w-3" />
                            </button>
                          </div>
                        )}
                        {ownerLabel && (
                          <div className="flex items-center justify-between text-xs">
                            <span className="px-1.5 py-0.5 rounded bg-blue-100 text-blue-700">
                              Owner: {ownerLabel.replace(OWNER_PREFIX, "")}
                            </span>
                            <button
                              className="text-muted-foreground hover:text-destructive ml-2"
                              onClick={(e) => {
                                e.stopPropagation();
                                handleUnassign("owner");
                              }}
                              disabled={loadingAction !== null}
                              aria-label={`Unassign owner ${ownerLabel.replace(OWNER_PREFIX, "")}`}
                            >
                              <X className="h-3 w-3" />
                            </button>
                          </div>
                        )}
                      </div>
                    )}

                    {/* Assign agent */}
                    <div className="mb-2 pb-2 border-b">
                      <p className="text-xs font-medium mb-1 text-muted-foreground flex items-center gap-1">
                        <Users className="h-3 w-3" /> Assign agent
                      </p>
                      {fetchingAgents ? (
                        <p className="text-xs text-muted-foreground">Loading agents…</p>
                      ) : agents.length > 0 ? (
                        <div className="flex flex-wrap gap-1">
                          {agents.map((agent) => (
                            <button
                              key={agent}
                              className={cn(
                                "px-2 py-0.5 text-xs rounded transition-colors",
                                agentLabel === `${AGENT_PREFIX}${agent}`
                                  ? "bg-purple-200 text-purple-800 ring-1 ring-purple-400"
                                  : "bg-muted hover:bg-muted-foreground/20"
                              )}
                              onClick={(e) => {
                                e.stopPropagation();
                                handleAssign("agent", agent);
                              }}
                              disabled={loadingAction !== null}
                            >
                              {agent}
                            </button>
                          ))}
                        </div>
                      ) : (
                        <p className="text-xs text-muted-foreground">No agents configured. Set the AGENTS env var.</p>
                      )}
                    </div>

                    {/* Assign owner */}
                    <div>
                      <p className="text-xs font-medium mb-1 text-muted-foreground flex items-center gap-1">
                        <User className="h-3 w-3" /> Assign owner
                      </p>
                      <form onSubmit={handleAssignOwnerSubmit} className="flex gap-1">
                        <input
                          type="text"
                          placeholder="e.g. alice"
                          value={ownerNameInput}
                          onChange={(e) => setOwnerNameInput(e.target.value)}
                          disabled={loadingAction !== null}
                          className="flex-1 min-w-0 px-2 py-0.5 text-xs rounded border bg-background text-popover-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-primary"
                          aria-label="Owner name"
                        />
                        <button
                          type="submit"
                          disabled={loadingAction !== null || !ownerNameInput.trim()}
                          className="px-2 py-0.5 text-xs rounded bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                          aria-label="Assign owner"
                        >
                          Assign
                        </button>
                      </form>
                      <p className="text-xs text-muted-foreground mt-1">
                        Owner labels are applied as <code>owner/{ownerNameInput || "name"}</code>.
                      </p>
                    </div>

                    {/* Groom section */}
                    <div className="pt-2 border-t">
                      <p className="text-xs font-medium mb-1 text-muted-foreground flex items-center gap-1">
                        <Scissors className="h-3 w-3" /> Groom issue
                      </p>
                      {issue.labels.includes("status/backlog") && !groomAction && (
                        <div className="flex flex-wrap gap-1">
                          <button
                            className="px-2 py-0.5 text-xs rounded bg-green-100 text-green-700 hover:bg-green-200 disabled:opacity-50"
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleGroom("promote_to_ready");
                            }}
                            disabled={loadingAction !== null}
                          >
                            Promote to Ready
                          </button>
                          <button
                            className="px-2 py-0.5 text-xs rounded bg-amber-100 text-amber-700 hover:bg-amber-200 disabled:opacity-50"
                            onClick={(e) => {
                              e.stopPropagation();
                              setGroomAction("mark_not_ready");
                            }}
                            disabled={loadingAction !== null}
                          >
                            Not Ready
                          </button>
                          <button
                            className="px-2 py-0.5 text-xs rounded bg-blue-100 text-blue-700 hover:bg-blue-200 disabled:opacity-50"
                            onClick={(e) => {
                              e.stopPropagation();
                              setGroomAction("mark_needs_info");
                            }}
                            disabled={loadingAction !== null}
                          >
                            Needs Info
                          </button>
                          <button
                            className="px-2 py-0.5 text-xs rounded bg-red-100 text-red-700 hover:bg-red-200 disabled:opacity-50"
                            onClick={(e) => {
                              e.stopPropagation();
                              setGroomAction("mark_blocked");
                            }}
                            disabled={loadingAction !== null}
                          >
                            Blocked
                          </button>
                        </div>
                      )}
                      {!issue.labels.includes("status/backlog") && !groomAction && (
                        <div className="flex flex-wrap gap-1">
                          <button
                            className="px-2 py-0.5 text-xs rounded bg-purple-100 text-purple-700 hover:bg-purple-200 disabled:opacity-50"
                            onClick={(e) => {
                              e.stopPropagation();
                              setGroomAction("escalate");
                            }}
                            disabled={loadingAction !== null}
                          >
                            Escalate
                          </button>
                        </div>
                      )}
                      {groomAction && (
                        <div className="space-y-2">
                          <p className="text-xs font-medium">{GROOM_ACTION_LABELS[groomAction]}</p>
                          <input
                            type="text"
                            placeholder="Grooming summary (optional)"
                            value={groomSummary}
                            onChange={(e) => setGroomSummary(e.target.value)}
                            disabled={loadingAction !== null}
                            className="w-full px-2 py-0.5 text-xs rounded border bg-background text-popover-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-primary"
                          />
                          {(groomAction === "mark_not_ready" || groomAction === "mark_blocked" || groomAction === "mark_needs_info") && (
                            <input
                              type="text"
                              placeholder={groomAction === "mark_not_ready" ? "Why is this not ready?" : groomAction === "mark_blocked" ? "What is blocking this?" : "What information is needed?"}
                              value={groomReason}
                              onChange={(e) => setGroomReason(e.target.value)}
                              disabled={loadingAction !== null}
                              className="w-full px-2 py-0.5 text-xs rounded border bg-background text-popover-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-primary"
                            />
                          )}
                          <div className="flex gap-1">
                            <button
                              className="flex-1 px-2 py-0.5 text-xs rounded bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                              onClick={(e) => {
                                e.stopPropagation();
                                if (groomAction) void handleGroom(groomAction);
                              }}
                              disabled={loadingAction !== null}
                            >
                              Confirm
                            </button>
                            <button
                              className="px-2 py-0.5 text-xs rounded bg-muted hover:bg-muted-foreground/20 disabled:opacity-50"
                              onClick={(e) => {
                                e.stopPropagation();
                                resetGroomForm();
                              }}
                              disabled={loadingAction !== null}
                            >
                              Cancel
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      </CardHeader>
      <CardContent className="p-3 pt-0">
        <p className="text-sm font-medium line-clamp-2">{issue.title}</p>
        <div className="flex flex-wrap gap-1 mt-2">
          {(() => {
            const statusText = issue.labels.find((l) => l.startsWith("status/"))?.replace("status/", "") || "backlog";
            // #1590: nothing in a nonexistent lane is blocked on anything — an
            // un-routable issue displays its own state instead of "blocked".
            if (issue.unroutableLane && statusText === "blocked") {
              return (
                <span
                  className="px-1.5 py-0.5 text-xs rounded bg-amber-100 text-amber-700"
                  data-testid="unroutable-status"
                  title={`Un-routable lane: ${issue.unroutableLane.rawId} (not in the configured lane set)`}
                >
                  un-routable
                </span>
              );
            }
              return (
                <span
                  className="label-tint px-1.5 py-0.5 text-xs rounded"
                  style={{ "--label-color": statusColor } as React.CSSProperties}
                >
                  {statusText}
                </span>
              );
          })()}
          {agentLabel && (
            <span className="px-1.5 py-0.5 text-xs rounded bg-purple-100 text-purple-700">
              {agentLabel.replace(AGENT_PREFIX, "")}
            </span>
          )}
          {ownerLabel && (
            <span className="px-1.5 py-0.5 text-xs rounded bg-blue-100 text-blue-700">
              {ownerLabel.replace(OWNER_PREFIX, "")}
            </span>
          )}
          {priorityLabel && (
            <span
              className="label-tint px-1.5 py-0.5 text-xs rounded"
              style={{ "--label-color": LABEL_COLOR_TOKENS[priorityLabel] || LABEL_COLOR_FALLBACK_TOKEN } as React.CSSProperties}
            >
              {priorityLabel.replace("priority/", "p")}
            </span>
          )}
          {issue.currentLane && issue.unroutableLane ? (
            <span
              className="px-1.5 py-0.5 text-xs rounded bg-amber-100 text-amber-700"
              data-testid="unroutable-lane-badge"
              title={`Un-routable lane: ${issue.unroutableLane.rawId} (not in the configured lane set)`}
            >
              Un-routable: {issue.unroutableLane.rawId}
            </span>
          ) : configuredLane && lanes ? (() => {
            const laneConfig = lanes.find((l) => l.id === configuredLane);
            if (laneConfig) {
              const rawColor = laneConfig.color ?? "#6b7280";
              const hex = normalizeHexColor(rawColor).slice(1);
              return (
                <span
                  className="px-1.5 py-0.5 text-xs rounded"
                  style={{
                    backgroundColor: `#${hex}20`,
                    color: `#${hex}`,
                    opacity: laneConfig.claimable ? 1 : 0.6,
                  }}
                  title={`Lane: ${laneConfig.title}${laneConfig.claimable ? "" : " (non-claimable)"}`}
                >
                  {laneConfig.title}
                </span>
              );
            }
            // Unknown/unconfigured lane — show a diagnostic badge
            return (
              <span
                className="px-1.5 py-0.5 text-xs rounded bg-gray-200 text-gray-600"
                title={`Unknown lane: ${configuredLane} (not configured)`}
              >
                Unknown: {configuredLane}
              </span>
            );
          })() : null}
          {laneRouting && laneRoutingChanged && !issue.unroutableLane && (
            <span
              className={`px-1.5 py-0.5 text-xs rounded ${
                laneRouting.held ? "bg-amber-100 text-amber-700" : "bg-blue-100 text-blue-700"
              }`}
              data-testid="lane-routing-badge"
              title={`${laneRouting.reason}; effective destination ${laneRouting.effectiveLane ?? "none"}; affected ${laneRouting.affectedCount}; last evidence ${laneEvidenceText(laneRouting.lastEvidence)}`}
            >
              {laneRouting.held
                ? `Held: ${laneRouting.configuredLane ?? "none"}`
                : `${laneRouting.configuredLane ?? "none"} → ${laneRouting.effectiveLane ?? "none"}`}
            </span>
          )}
          {issue.linkedPrNeedsFollowup && (
            <a
              href={issue.linkedPrUrl ?? issue.url}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => e.stopPropagation()}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 text-xs rounded bg-amber-100 text-amber-700 hover:bg-amber-200"
              title={(issue.linkedPrFollowupReasons ?? []).map(formatFollowupReason).join(", ")}
            >
              <GitPullRequest className="h-3 w-3" />
              PR needs work
            </a>
          )}
        </div>
        {(() => {
          // #1453: a stored hosted-groomer verdict names the issue's current
          // grooming decision, so a reason field owned by a different verdict
          // is legacy text (e.g. a promoted issue still carrying a needs-info
          // question) and must not render as the current question. The
          // dependency and admission annotations describe live external state
          // and always render.
          const notReadyReason = issue.notReadyReason && !isSupersededGroomReason(issue.nextGroomingAction, "notReadyReason") ? issue.notReadyReason : null;
          const blockedReason = issue.blockedReason && !isSupersededGroomReason(issue.nextGroomingAction, "blockedReason") ? issue.blockedReason : null;
          const needsInfoReason = issue.needsInfoReason && !isSupersededGroomReason(issue.nextGroomingAction, "needsInfoReason") ? issue.needsInfoReason : null;
          const routingReason = laneRouting && laneRoutingChanged ? (
            <div className="flex items-start gap-1 text-xs text-amber-700" data-testid="lane-routing-reason">
              <AlertTriangle className="h-3 w-3 mt-0.5 shrink-0" />
              <span>
                Lane {laneRouting.configuredLane ?? "none"} → {laneRouting.effectiveLane ?? "none"} ({laneRouting.state}, policy{" "}
                {laneRouting.policy}; affected {laneRouting.affectedCount}; last evidence {laneEvidenceText(laneRouting.lastEvidence)}):{" "}
                {laneRouting.reason}
              </span>
            </div>
          ) : null;
          return notReadyReason || blockedReason || issue.dependencyBlockReason || issue.admissionWithheldReason || needsInfoReason || issue.groomingSummary || routingReason ? (
            <div className="mt-2 space-y-1">
              {notReadyReason && (
                <div className="flex items-start gap-1 text-xs text-amber-700" data-testid="not-ready-reason">
                  <AlertTriangle className="h-3 w-3 mt-0.5 shrink-0" />
                  <span>{notReadyReason}</span>
                </div>
              )}
              {blockedReason && (
                <div className="flex items-start gap-1 text-xs text-red-700" data-testid="blocked-reason">
                  <Ban className="h-3 w-3 mt-0.5 shrink-0" />
                  <span>{blockedReason}</span>
                </div>
              )}
              {issue.dependencyBlockReason && (
                <div className="flex items-start gap-1 text-xs text-red-700">
                  <Ban className="h-3 w-3 mt-0.5 shrink-0" />
                  <span>{issue.dependencyBlockReason}</span>
                </div>
              )}
              {issue.admissionWithheldReason && (
                <div className="flex items-start gap-1 text-xs text-amber-700" data-testid="admission-withheld-reason">
                  <AlertTriangle className="h-3 w-3 mt-0.5 shrink-0" />
                  <span>{issue.admissionWithheldReason}</span>
                </div>
              )}
              {routingReason}
              {needsInfoReason && (
                <div className="flex items-start gap-1 text-xs text-blue-700" data-testid="needs-info-reason">
                  <Info className="h-3 w-3 mt-0.5 shrink-0" />
                  <span>{needsInfoReason}</span>
                </div>
              )}
              {issue.groomingSummary && issue.groomingSummary.length > 0 && (
                <p className="text-xs text-muted-foreground italic">{issue.groomingSummary}</p>
              )}
            </div>
          ) : null;
        })()}
        <div className="flex items-center mt-2 text-xs text-muted-foreground">
          <span>{issue.repository.fullName}</span>
          {issue.assignees.length > 0 && (
            <span className="ml-2">· {issue.assignees.join(", ")}</span>
          )}
        </div>
      </CardContent>

      {/* Unclaim confirm dialog (issue #564) */}
      {unclaimConfirmOpen && agentName && (
        <>
          <div
            className="fixed inset-0 z-[60] bg-black/50"
            onClick={() => {
              if (!unclaimLoading) setUnclaimConfirmOpen(false);
            }}
            data-testid="unclaim-dialog-backdrop"
          />
          <div
            className="fixed inset-0 z-[70] flex items-center justify-center p-4 pointer-events-none"
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby="unclaim-dialog-title"
              data-testid="unclaim-dialog"
              className="pointer-events-auto bg-popover text-popover-foreground border rounded-md shadow-lg p-4 w-full max-w-sm"
            >
              <h2 id="unclaim-dialog-title" className="text-sm font-semibold">
                Unclaim from <code>agent/{agentName}</code>?
              </h2>
              <p className="text-xs text-muted-foreground mt-2">
                This releases the lease and moves the issue back to <strong>Ready</strong>.
              </p>
              {error && (
                <div
                  data-testid="unclaim-error"
                  className="text-xs text-destructive mt-3 p-2 bg-destructive/10 rounded"
                >
                  {error}
                </div>
              )}
              <div className="flex justify-end gap-2 mt-4">
                <button
                  className="px-3 py-1 text-xs rounded bg-muted hover:bg-muted-foreground/20 disabled:opacity-50"
                  onClick={() => {
                    if (!unclaimLoading) setUnclaimConfirmOpen(false);
                  }}
                  disabled={unclaimLoading}
                  data-testid="unclaim-cancel"
                >
                  Cancel
                </button>
                <button
                  className="px-3 py-1 text-xs rounded bg-destructive text-destructive-foreground hover:bg-destructive/90 disabled:opacity-50"
                  onClick={(e) => {
                    e.stopPropagation();
                    void handleUnclaimConfirm();
                  }}
                  disabled={unclaimLoading}
                  data-testid="unclaim-confirm"
                >
                  {unclaimLoading ? "Unclaiming…" : "Confirm"}
                </button>
              </div>
            </div>
          </div>
        </>
      )}
    </Card>
  );
}