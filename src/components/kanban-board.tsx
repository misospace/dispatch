"use client";

import { useState, useEffect, useCallback, useRef, useImperativeHandle, forwardRef } from "react";
import { cn } from "@/lib/utils";
import {
  DndContext,
  DragOverlay,
  closestCorners,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  DragStartEvent,
  DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { KanbanColumn } from "./kanban-column";
import { IssueCard } from "./issue-card";
import { Button } from "@/components/ui/button";
import { BOARD_COLUMNS, Issue, StatusLabel } from "@/types";

/**
 * xl track count for the board, keyed by BOARD_COLUMNS.length. Tailwind scans
 * source for literal class names, so this cannot be interpolated.
 */
const XL_GRID_COLS: Record<number, string> = {
  4: "xl:grid-cols-4",
  5: "xl:grid-cols-5",
  6: "xl:grid-cols-6",
  7: "xl:grid-cols-7",
  8: "xl:grid-cols-8",
};

const BOARD_GRID_COLUMNS = XL_GRID_COLS[BOARD_COLUMNS.length] ?? "xl:grid-cols-6";

import { getIssuesByStatus, getIssueStatus, getUnroutableLaneIssues, excludeUnroutableLaneIssues } from "@/lib/kanban";
import type { LaneConfig } from "@/lib/lane-config";
import { authedFetch } from "@/lib/client-auth";

/**
 * Display-only bucket (#1590) for issues whose currentLane is not in the
 * configured lane set. Not a BOARD_COLUMNS entry: dropping onto it is a no-op
 * and these issues keep their real status labels.
 */
const UNROUTABLE_COLUMN: { id: string; title: string } = { id: "un-routable", title: "Un-routable" };

const AUTO_REFRESH_INTERVAL_MS = 30_000; // 30 seconds
// 10s debounce balances responsiveness with rate-limiting: long enough to batch
// rapid drag-and-drop moves on the same repo into a single sync, short enough
// that stale board state is reconciled with GitHub within a typical user session.
const MOVE_SYNC_DEBOUNCE_MS = 10_000;

interface KanbanBoardProps {
  initialIssues: Issue[];
  lanes?: LaneConfig[];
}

export interface KanbanBoardRef {
  refresh: () => void;
}

export const KanbanBoard = forwardRef<KanbanBoardRef, KanbanBoardProps>(function KanbanBoard(
  { initialIssues, lanes },
  ref
) {
  const [issues, setIssues] = useState<Issue[]>(initialIssues);
  const [activeIssue, setActiveIssue] = useState<Issue | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notification, setNotification] = useState<{ type: "success" | "error"; message: string } | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [lastRefreshedAt, setLastRefreshedAt] = useState<Date | null>(null);
  const pendingSyncReposRef = useRef<Set<string>>(new Set());
  const syncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refreshSeqRef = useRef(0);

  // #1590: un-routable issues are surfaced as their own display state instead
  // of being counted under Blocked.
  const unroutableIssues = getUnroutableLaneIssues(issues);
  const routableIssues = excludeUnroutableLaneIssues(issues);
  const showUnroutableColumn = unroutableIssues.length > 0;
  const boardGridColumns = XL_GRID_COLS[BOARD_COLUMNS.length + (showUnroutableColumn ? 1 : 0)] ?? BOARD_GRID_COLUMNS;

  // Store latest issues in a ref for doRefresh to always use current state
  const issuesRef = useRef(issues);
  useEffect(() => {
    issuesRef.current = issues;
  }, [issues]);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );

  useEffect(() => {
    setIssues(initialIssues);
  }, [initialIssues]);

  useEffect(() => {
    setLastRefreshedAt(new Date());
  }, []);

  // Auto-dismiss notification after 5 seconds
  useEffect(() => {
    if (notification) {
      const timer = setTimeout(() => setNotification(null), 5000);
      return () => clearTimeout(timer);
    }
  }, [notification]);

  const doRefresh = useCallback(async () => {
    // Newest-request-wins is deliberate (#1905): a late-settling older response may be fresher, but committing it could revert the board.
    const seq = ++refreshSeqRef.current;
    setRefreshing(true);
    try {
      const params = new URLSearchParams(window.location.search);
      const query = params.toString();
      const url = `/api/issues${query ? `?${query}` : ""}`;
      const res = await authedFetch(url);
      if (!res.ok) {
        throw new Error("Failed to refresh board");
      }
      const data = await res.json();
      if (seq !== refreshSeqRef.current) return;
      setIssues(data);
      setLastRefreshedAt(new Date());
      setRefreshError(null);
    } catch {
      if (seq !== refreshSeqRef.current) return;
      setRefreshError("Board refresh failed. Showing previous state.");
    } finally {
      if (seq === refreshSeqRef.current) {
        setRefreshing(false);
      }
    }
  }, []);

  const scheduleSync = useCallback((repoFullName: string) => {
    pendingSyncReposRef.current.add(repoFullName);

    if (syncTimerRef.current) {
      clearTimeout(syncTimerRef.current);
    }

    syncTimerRef.current = setTimeout(() => {
      const repos = Array.from(pendingSyncReposRef.current);
      pendingSyncReposRef.current.clear();
      syncTimerRef.current = null;

      void Promise.all(
        repos.map(async (repo) => {
          const response = await authedFetch("/api/sync", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ repoFullName: repo }),
          });

          if (!response.ok) {
            throw new Error(`Sync failed for ${repo}`);
          }
        })
      ).catch(() => {
        setNotification({
          type: "error",
          message: "GitHub sync failed. Board changes were saved; try Sync Issues or refresh later.",
        });
      });
    }, MOVE_SYNC_DEBOUNCE_MS);
  }, []);

  useEffect(() => {
    return () => {
      if (syncTimerRef.current) {
        clearTimeout(syncTimerRef.current);
      }
    };
  }, []);

  // Auto-refresh every 30 seconds
  useEffect(() => {
    const intervalId = setInterval(async () => {
      await doRefresh();
    }, AUTO_REFRESH_INTERVAL_MS);
    return () => clearInterval(intervalId);
  }, [doRefresh]);

  // Refresh when tab/window regains focus
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        void doRefresh();
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => document.removeEventListener("visibilitychange", handleVisibilityChange);
  }, [doRefresh]);

  // Expose refresh method via ref
  useImperativeHandle(ref, () => ({
    refresh: doRefresh,
  }), [doRefresh]);

  function handleDragStart(event: DragStartEvent) {
    const { active } = event;
    const issue = issuesRef.current.find((i) => i.id === active.id);
    if (issue) setActiveIssue(issue);
  }

  async function handleDragEnd(event: DragEndEvent) {
    const { active, over } = event;
    setActiveIssue(null);

    if (!over) return;

    const activeId = active.id as string;
    const overId = over.id as string;

    const overColumn = BOARD_COLUMNS.find((c) => c.id === overId);
    if (!overColumn) {
      // Dropping onto the display-only un-routable bucket (or any card inside
      // it) is a no-op: the bucket is heterogeneous and these issues keep
      // their real status labels (#1590).
      if (overId === UNROUTABLE_COLUMN.id) return;
      if (getUnroutableLaneIssues(issuesRef.current).some((i) => i.id === overId)) return;

      const overIssue = issuesRef.current.find((i) => i.id === overId);
      if (!overIssue) return;

      await moveIssue(activeId, getIssueStatus(overIssue));
    } else {
      await moveIssue(activeId, overColumn.id);
    }
  }

  async function moveIssue(issueId: string, newStatus: StatusLabel) {
    const issue = issuesRef.current.find((i) => i.id === issueId);
    if (!issue) return;

    const oldLabels = [...issue.labels];
    const statusLabel = `status/${newStatus.replace("status/", "")}`;
    const newLabels = oldLabels.filter((l) => !l.startsWith("status/"));
    newLabels.push(statusLabel);

    setIssues((prev) =>
      prev.map((i) =>
        i.id === issueId ? { ...i, labels: newLabels } : i
      )
    );

    setError(null);

    try {
      const response = await authedFetch("/api/issues/move", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          issueId: issue.id,
          repoFullName: issue.repository.fullName,
          issueNumber: issue.number,
          oldLabels,
          newLabels,
        }),
      });

      if (!response.ok) {
        const data = await response.json();
        throw new Error(data.error || "Failed to move issue");
      }

      await doRefresh();
      scheduleSync(issue.repository.fullName);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to move issue");
      setIssues((prev) =>
        prev.map((i) =>
          i.id === issueId ? { ...i, labels: oldLabels } : i
        )
      );
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div className="text-sm text-muted-foreground flex items-center gap-3">
          <span>
            {lastRefreshedAt ? `Last refreshed ${lastRefreshedAt.toLocaleTimeString([], {
              hour: "numeric",
              minute: "2-digit",
            })}` : "Last refreshed after page load"}
          </span>
          {showUnroutableColumn && (
            <span data-testid="unroutable-count" className="text-amber-700">
              {unroutableIssues.length} un-routable
            </span>
          )}
        </div>
        <Button onClick={() => void doRefresh()} disabled={refreshing}>
          {refreshing ? "Refreshing..." : "Refresh board"}
        </Button>
      </div>
      {refreshError && (
        <div className="bg-yellow-50 text-yellow-900 text-sm p-3 rounded flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <span>{refreshError}</span>
          <button
            className="font-medium underline-offset-2 hover:underline"
            onClick={() => void doRefresh()}
            disabled={refreshing}
          >
            Retry
          </button>
        </div>
      )}
      {error && (
        <div className="bg-destructive/10 text-destructive text-sm p-3 rounded flex items-center justify-between">
          <span>{error}</span>
          <button
            className="text-destructive hover:text-destructive-foreground ml-4"
            onClick={() => setError(null)}
          >
            ✕
          </button>
        </div>
      )}
      {notification && (
        <div className={cn(
          "text-sm p-3 rounded flex items-center justify-between",
          notification.type === "success" ? "bg-green-50 text-green-800" : "bg-destructive/10 text-destructive"
        )}>
          <span>{notification.message}</span>
          <button
            className="ml-4 opacity-60 hover:opacity-100"
            onClick={() => setNotification(null)}
          >
            ✕
          </button>
        </div>
      )}
      <DndContext
        sensors={sensors}
        collisionDetection={closestCorners}
        onDragStart={handleDragStart}
        onDragEnd={handleDragEnd}
      >
        {/* Stacks on small screens, then fits every column on screen at once.
            Fixed-width columns in a scrolling row meant Done (the sixth) sat
            off the right edge and had to be scrolled to. Column widths are
            fractional instead, and the track count is derived from
            BOARD_COLUMNS so adding a seventh column re-fits rather than
            wrapping it onto a second row. overflow-x-auto stays as a fallback
            for viewports too narrow for the tracks to hold their min width. */}
        <div className="overflow-x-auto pb-2">
          <div
            className={cn("grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4", boardGridColumns)}
          >
            {BOARD_COLUMNS.map((column) => {
              const columnIssues = getIssuesByStatus(routableIssues, column.id);
              return (
                <KanbanColumn
                  key={column.id}
                  id={column.id}
                  title={column.title}
                  count={columnIssues.length}
                >
                  <SortableContext
                    items={columnIssues.map((i) => i.id)}
                    strategy={verticalListSortingStrategy}
                  >
                    <div className="space-y-2">
                      {columnIssues.map((issue) => (
                        <IssueCard
                          key={issue.id}
                          issue={issue}
                          lanes={lanes}
                          onIssueUpdate={() => doRefresh()}
                        />
                      ))}
                    </div>
                  </SortableContext>
                </KanbanColumn>
              );
            })}
            {showUnroutableColumn && (
              <KanbanColumn
                id={UNROUTABLE_COLUMN.id}
                title={UNROUTABLE_COLUMN.title}
                count={unroutableIssues.length}
              >
                <SortableContext
                  items={unroutableIssues.map((i) => i.id)}
                  strategy={verticalListSortingStrategy}
                >
                  <div className="space-y-2">
                    {unroutableIssues.map((issue) => (
                      <IssueCard
                        key={issue.id}
                        issue={issue}
                        lanes={lanes}
                        onIssueUpdate={() => doRefresh()}
                      />
                    ))}
                  </div>
                </SortableContext>
              </KanbanColumn>
            )}
          </div>
        </div>
        <DragOverlay>
          {activeIssue ? (
            <div className="rotate-3 opacity-90">
              <IssueCard issue={activeIssue} isDragging />
            </div>
          ) : null}
        </DragOverlay>
      </DndContext>
    </div>
  );
});
