/**
 * Whether an application's recorded steps landed structural work (#1738 review).
 *
 * Dependency-free so the undo service, the read-only preview and the operator
 * run view all answer the same question from one rule.
 */

import { isObj } from "@/lib/json-guards";

/** The steps whose landing an inverse of labels/lane/reason cannot represent. */
const STRUCTURAL_STEP_NAMES = ["children", "close"] as const;

function nonEmpty(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0;
}

/**
 * Whether the recorded steps of one application landed a decomposition
 * (`children`) or a closure (`close`). The applier's `labels` snapshot folds the
 * umbrella label in after a landed children step and the done-status after a
 * landed close, so an inverse computed from the labels alone would remove the
 * umbrella or revert the done-status while the children or the closure stand.
 * The answer comes from the application's own recorded steps — never from the
 * label diff, which cannot tell a groomer's structural landing from an
 * operator's label edit. A failed children step still counts when it carries
 * children that landed before the failure (the applier's partial-step carry).
 */
export function stepsLandedStructuralWork(steps: unknown): boolean {
  if (!isObj(steps)) return false;
  for (const stepName of STRUCTURAL_STEP_NAMES) {
    const result = steps[stepName];
    if (!isObj(result) || typeof result.status !== "string") continue;
    if (result.status === "applied" || result.status === "replayed") return true;
    const children = isObj(result.children) ? result.children : null;
    if (children && (nonEmpty(children.created) || nonEmpty(children.reused))) return true;
  }
  return false;
}
