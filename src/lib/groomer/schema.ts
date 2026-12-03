import type { GroomAction } from "@/types";

/**
 * The legacy, loose groomer output. The model now emits a GroomingPlan
 * (./plan.ts); this shape survives as the compatibility view the run path and
 * existing run/history consumers read (toGroomerOutput), and as the shape of
 * GroomingRun.validatedOutput rows recorded before the plan contract.
 */
export interface GroomerOutput {
  actionability?: "ready" | "needs_info" | "blocked" | "backlog" | "already_done";
  confidence?: "high" | "medium" | "low";
  labelsToAdd: string[];
  labelsToRemove: string[];
  lane: { id: string; confidence: "high" | "medium" | "low"; reason: string };
  summary?: string;
  githubComment?: string;
  needsInfoReason?: string;
  blockedReason?: string;
  notReadyReason?: string;
  nextGroomingAction?: GroomAction;
  proposedTitle?: string;
  proposedBody?: string;
}
