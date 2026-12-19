/**
 * Shared deterministic classification of automated-reviewer observations (#1833).
 *
 * Missing reviewer approval is not evidence that a PR needs code changes. An
 * INCOMPLETE review with no PR-owned finding, a partial/approved review that
 * only carries reviewer-owned coverage gaps, and a NO VERDICT / unavailable
 * run with an empty handoff must never create, reopen, requeue, or advance
 * stagnation of a coding attempt. The published `review-handoff/v1` document
 * (misospace/pr-reviewer-action, consumed the same way as Courier's
 * `internal/reviewhandoff`) is the supported machine surface: it names the
 * exact head it reviewed, and the consumer only trusts it from a configured
 * reviewer publisher. Prose labels and markers alone are never authority.
 *
 * Fail-open to the pre-#1833 intake path is deliberate in every case where
 * the machine surface cannot decide: an unconfigured publisher, an absent,
 * malformed, or stale envelope, or an event with no head to bind against.
 * Malformed, foreign, or stale metadata must not suppress genuine feedback
 * and must not certify approval; it simply decides nothing, so the existing
 * gates (native state for reviews, the actionable-comment gate) still apply.
 * It never decides the OTHER direction either: only a valid, current-head
 * envelope from a configured reviewer can produce `review_owned_hold`.
 *
 * Ownership split that keeps merge eligibility distinct from fix eligibility:
 * - `unresolved_review_obligations` rows carry status `unmet` by contract —
 *   a confirmed negative is a PR-owned unmet requirement, so it is actionable.
 * - Coverage statements (`derived_obligation_state`, unresolved requirement /
 *   required-check ids, degraded/partial states) withhold trusted approval;
 *   they are reviewer-owned investigation gaps, never coding instructions.
 */

export const REVIEW_HANDOFF_ANCHOR = "<!-- ai-pr-reviewer-handoff:v1 -->";
export const REVIEW_HANDOFF_SCHEMA = "review-handoff/v1";

/** The producer's own bound on the serialized handoff document. */
const HANDOFF_MAX_BYTES = 8192;
const HANDOFF_MAX_ITEMS = 25;
const HANDOFF_MAX_OBLIGATIONS = 10;

const HANDOFF_SEVERITIES = new Set(["blocker", "major", "minor", "info"]);
const OBLIGATION_SOURCES = new Set(["must_check", "trusted_base_guidance"]);
const OBLIGATION_CAUSES = new Set([
  "tool-capability",
  "budget-exhausted",
  "provider-failure",
  "missing-source-evidence",
  "derivation-incomplete",
]);

/** Values of the legacy `ai-pr-reviewer:` telemetry marker that named carried findings. */
const LEGACY_FINDINGS_RESULTS = new Set(["findings", "issues"]);
/** Values that named an abstention or a clean run — never PR-owned work. */
const LEGACY_HOLD_RESULTS = new Set(["partial", "clean"]);

// ─── Operator configuration ──────────────────────────────────────────────────

/**
 * `PR_REVIEWER_IDENTITIES` — case-insensitive logins of automated reviewer
 * publishers whose managed bodies carry the supported machine surfaces.
 * Unset or empty configures no reviewer publisher: nothing is ever held by a
 * machine envelope, and intake behaves exactly as before #1833 (fail-open,
 * same shape as `DISPATCH_PR_FIX_AGENTS`). The login is operator config;
 * there is no hardcoded reviewer identity.
 *
 * `PR_REVIEW_CHECK_NAMES` — case-insensitive check-run names produced by the
 * reviewer workflow. A failed check under one of these names is decided by
 * failure evidence instead of the generic CI_FAILURE gate. Unset declares no
 * reviewer job and keeps today's behavior.
 */
function readLoginSet(raw: string | undefined): Set<string> {
  return new Set(
    (raw ?? "")
      .split(/[,\n]/)
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean),
  );
}

export function configuredReviewerIdentities(): Set<string> {
  return readLoginSet(process.env.PR_REVIEWER_IDENTITIES);
}

export function isReviewerIdentity(login: string | null | undefined): boolean {
  if (!login) return false;
  return configuredReviewerIdentities().has(login.trim().toLowerCase());
}

export function hasReviewerIdentitiesConfigured(): boolean {
  return configuredReviewerIdentities().size > 0;
}

export function isReviewerCheckName(name: string | null | undefined): boolean {
  if (!name) return false;
  const lower = name.trim().toLowerCase();
  if (!lower) return false;
  return readLoginSet(process.env.PR_REVIEW_CHECK_NAMES).has(lower);
}

// ─── Handoff block parsing (fail-closed, mirrors the producer parser) ───────

/**
 * Locate the first anchored handoff block in a managed body: the anchor
 * must end its line, the next line opens a `json` fence of at least three
 * backticks, the payload is a single line, and the closer repeats the opener
 * exactly. A look-alike anchor embedded in other prose still resolves the
 * same way — what makes it authoritative is the CALLER's author check
 * (`isReviewerIdentity`), never the marker alone: any reader of a repository
 * can post a look-alike block.
 *
 * #1833: the locator distinguishes "no anchor at all" (`absent`) from
 * "anchor present but the fence grammar is broken" (`malformed_fence`). A
 * malformed anchored block is refused metadata the caller reads as deciding
 * nothing — it must never silently fall through to the legacy telemetry
 * marker.
 */
export type ReviewerHandoffBlock =
  | { status: "absent" }
  | { status: "malformed_fence" }
  | { status: "ok"; payload: string };

export function parseReviewerHandoffBlock(body: string | null | undefined): ReviewerHandoffBlock {
  if (!body) return { status: "absent" };
  const lines = body.split("\n");
  for (let i = 0; i + 3 < lines.length; i++) {
    if (lines[i].trimEnd() !== REVIEW_HANDOFF_ANCHOR) continue;
    const opener = lines[i + 1].trimEnd().match(/^(`{3,})json$/);
    if (!opener) return { status: "malformed_fence" };
    const payload = lines[i + 2].trimEnd();
    if (lines[i + 3].trimEnd() !== opener[1]) return { status: "malformed_fence" };
    return { status: "ok", payload };
  }
  return { status: "absent" };
}

export type HandoffRejectCode =
  | "oversized"
  | "unparseable"
  | "schema"
  | "review_id"
  | "fields"
  | "items_shape"
  | "obligations_shape"
  | "counters";

export interface ReviewerHandoffSummary {
  head_sha: string;
  verdict: string;
  review_result: string;
  required_checks: string;
  /** Listed item count (shape-checked, counters verified). */
  items: number;
  /** Honest total behind a possibly short list; null when the document predates counters. */
  itemsTotal: number | null;
  /** Severity of every LISTED item (#1901); empty when the document lists none. */
  itemSeverities: string[];
  /** Listed proven-unmet obligation rows. */
  obligations: number;
  obligationsTotal: number | null;
  /** Reviewer-owned coverage presence (withholds approval; never PR-owned work). */
  unresolvedRequirementIds: boolean;
  unresolvedRequiredChecks: boolean;
}

function countersConflict(total: unknown, truncated: unknown, listed: number): boolean {
  if (typeof total !== "number" || !Number.isFinite(total)) return false;
  if (total < listed) return true;
  // A `null` flag is "discloses no truncation", never `false`: only an
  // explicit flag participates in the cross-check.
  if (truncated === false && total !== listed) return true;
  if (truncated === true && total === listed) return true;
  return false;
}

/**
 * Parse and fail-closed-validate a handoff payload. Mirrors the producer and
 * Courier's consumer: exact schema, non-empty review_id, present string
 * disposition fields, closed vocabularies, and self-consistent list counters.
 * A refused document reads as ABSENT metadata (the caller falls back to the
 * legacy intake path) — it never certifies approval and never holds work.
 * Unknown keys are ignored: the producer adds fields, and an added field
 * must not turn a genuine envelope into noise.
 */
export function parseReviewerHandoff(payload: string):
  | { ok: true; doc: ReviewerHandoffSummary }
  | { ok: false; code: HandoffRejectCode } {
  if (Buffer.byteLength(payload, "utf8") > HANDOFF_MAX_BYTES) return { ok: false, code: "oversized" };
  let raw: unknown;
  try {
    raw = JSON.parse(payload);
  } catch {
    return { ok: false, code: "unparseable" };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, code: "unparseable" };
  const doc = raw as Record<string, unknown>;
  if (doc.schema !== REVIEW_HANDOFF_SCHEMA) return { ok: false, code: "schema" };
  if (typeof doc.review_id !== "string" || !doc.review_id.trim()) return { ok: false, code: "review_id" };
  if (
    typeof doc.head_sha !== "string" ||
    typeof doc.verdict !== "string" ||
    !doc.verdict.trim() ||
    typeof doc.review_result !== "string" ||
    typeof doc.required_checks !== "string"
  ) {
    return { ok: false, code: "fields" };
  }

  let items = 0;
  const itemSeverities: string[] = [];
  if (doc.items !== undefined) {
    if (!Array.isArray(doc.items) || doc.items.length > HANDOFF_MAX_ITEMS) return { ok: false, code: "items_shape" };
    for (const item of doc.items) {
      if (!item || typeof item !== "object") return { ok: false, code: "items_shape" };
      const entry = item as Record<string, unknown>;
      if (typeof entry.severity !== "string" || !HANDOFF_SEVERITIES.has(entry.severity)) {
        return { ok: false, code: "items_shape" };
      }
      if (typeof entry.message !== "string" || !entry.message.trim()) return { ok: false, code: "items_shape" };
      if (entry.id !== null && entry.id !== undefined && typeof entry.id !== "string") {
        return { ok: false, code: "items_shape" };
      }
      if (
        entry.line !== null &&
        entry.line !== undefined &&
        !(typeof entry.line === "number" && Number.isInteger(entry.line))
      ) {
        return { ok: false, code: "items_shape" };
      }
      itemSeverities.push(entry.severity);
    }
    items = doc.items.length;
  }

  let obligations = 0;
  if (doc.unresolved_review_obligations !== undefined) {
    const rows = doc.unresolved_review_obligations;
    if (!Array.isArray(rows) || rows.length > HANDOFF_MAX_OBLIGATIONS) {
      return { ok: false, code: "obligations_shape" };
    }
    for (const row of rows) {
      if (!row || typeof row !== "object") return { ok: false, code: "obligations_shape" };
      const entry = row as Record<string, unknown>;
      if (typeof entry.id !== "string" || !entry.id.trim()) return { ok: false, code: "obligations_shape" };
      if (typeof entry.source !== "string" || !OBLIGATION_SOURCES.has(entry.source)) {
        return { ok: false, code: "obligations_shape" };
      }
      // Per #1505 only a confirmed-negative row is a blocking obligation; an
      // `unresolved`/`derived`/`satisfied` row did not come from the action.
      if (entry.status !== "unmet") return { ok: false, code: "obligations_shape" };
      if (entry.cause !== null && entry.cause !== undefined) {
        if (typeof entry.cause !== "string" || !OBLIGATION_CAUSES.has(entry.cause)) {
          return { ok: false, code: "obligations_shape" };
        }
      }
      if (typeof entry.text !== "string") return { ok: false, code: "obligations_shape" };
    }
    obligations = rows.length;
  }

  if (
    countersConflict(doc.items_total, doc.items_truncated, items) ||
    countersConflict(
      doc.unresolved_review_obligations_total,
      doc.unresolved_review_obligations_truncated,
      obligations,
    )
  ) {
    return { ok: false, code: "counters" };
  }
  // A shared-cap count below the listed length contradicts the list.
  for (const key of [
    "unresolved_requirement_ids_source_total",
    "unresolved_required_checks_source_total",
  ] as const) {
    const listed = key === "unresolved_requirement_ids_source_total"
      ? doc.unresolved_requirement_ids
      : doc.unresolved_required_checks;
    const count = doc[key];
    if (typeof count === "number" && Array.isArray(listed) && count < listed.length) {
      return { ok: false, code: "counters" };
    }
  }

  return {
    ok: true,
    doc: {
      head_sha: doc.head_sha.trim(),
      verdict: doc.verdict,
      review_result: doc.review_result,
      required_checks: doc.required_checks,
      items,
      itemsTotal: typeof doc.items_total === "number" ? doc.items_total : null,
      itemSeverities,
      obligations,
      obligationsTotal:
        typeof doc.unresolved_review_obligations_total === "number"
          ? doc.unresolved_review_obligations_total
          : null,
      unresolvedRequirementIds: Array.isArray(doc.unresolved_requirement_ids)
        ? doc.unresolved_requirement_ids.length > 0
        : false,
      unresolvedRequiredChecks: Array.isArray(doc.unresolved_required_checks)
        ? doc.unresolved_required_checks.length > 0
        : false,
    },
  };
}

// ─── Legacy telemetry marker (compatibility surface) ────────────────────────

interface LegacyTelemetry {
  reviewResult?: string;
  headSha?: string;
}

/**
 * The older published surface: `<!-- ai-pr-reviewer:{...} -->` telemetry with
 * `review_result` / `head_sha`. Still emitted alongside the handoff, and the
 * only machine fields on reviews published before the handoff existed. It is
 * consulted only when no handoff block is present and only for a configured
 * reviewer publisher; an unknown `review_result` vocabulary decides nothing.
 */
function parseLegacyReviewerTelemetry(body: string): LegacyTelemetry | null {
  const match = body.match(/<!--\s*ai-pr-reviewer:\s*([\s\S]*?)-->/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[1].trim()) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return {
      reviewResult: typeof parsed.review_result === "string" ? parsed.review_result.trim().toLowerCase() : undefined,
      headSha: typeof parsed.head_sha === "string" ? parsed.head_sha.trim() : undefined,
    };
  } catch {
    return null;
  }
}

// ─── Structured AI-reviewer findings ────────────────────────────────────────

/** A single finding from the ai-pr-reviewer structured payload. */
export interface AiReviewerFinding {
  severity?: string;
  category?: string;
  file?: string | null;
  line?: number | null;
  message?: string;
}

/** The machine-readable verdict the ai-pr-reviewer embeds in a review body. */
export interface AiReviewerPayload {
  review_result?: string;
  open_findings?: AiReviewerFinding[];
}

/**
 * The ai-pr-reviewer embeds a machine-readable verdict in the review body as an
 * HTML comment: `<!-- ai-pr-reviewer:{...json...} -->`. Parse it so the router
 * can act on the structured findings instead of keyword-classifying the review
 * prose — the reviewer writes long narrative markdown that matches none of the
 * classifyFeedback patterns and would always fall through to needs_human,
 * dead-ending every AI review at human escalation.
 *
 * The bare `<!-- ai-pr-reviewer -->` marker and the sibling `ai-pr-review-sha:` /
 * `ai-pr-review-fingerprint:` comments are ignored (only the `ai-pr-reviewer:`
 * JSON payload matches). Returns null when absent or unparseable.
 */
export function parseAiReviewerFindings(body: string | undefined | null): AiReviewerPayload | null {
  if (!body) return null;
  // Capture up to the closing `-->`; JSON never contains it, so a non-greedy
  // match yields the whole object even though it has nested braces.
  const match = body.match(/<!--\s*ai-pr-reviewer:\s*([\s\S]*?)-->/);
  if (!match) return null;
  try {
    return JSON.parse(match[1].trim()) as AiReviewerPayload;
  } catch {
    return null;
  }
}

// ─── Shared classification ──────────────────────────────────────────────────

/**
 * Why the machine surface did or did not decide. Audit-stable codes; the
 * `document_refused` variants carry the parser reject code.
 */
export type ReviewerObservationAuthority =
  /** Publisher is not a configured reviewer identity — the surface decides nothing. */
  | "not_reviewer"
  /** No supported or legacy machine envelope — the legacy intake path applies. */
  | "unavailable"
  /** An envelope was present but refused — never a hold, never a certification. */
  | "malformed"
  /** The envelope names a different head than the observed one. */
  | "stale"
  /** Nothing to bind the envelope against (no observed head). */
  | "unbound"
  /** A valid, current-head envelope decided the observation. */
  | "current";

export interface ReviewerObservation {
  authority: ReviewerObservationAuthority;
  /** Only meaningful when `authority` is `current`. */
  actionable: boolean;
  source: "handoff" | "legacy-telemetry" | "none";
  /** Bounded machine-readable reason for audit logs. */
  reason: string;
  prOwnedSignals: { items: number; obligations: number };
  /** Reviewer-owned coverage: names what stayed open on the reviewer's side. */
  reviewOwned: { requirements: boolean; requiredChecks: boolean };
}

function holdObservation(
  authority: ReviewerObservationAuthority,
  source: ReviewerObservation["source"],
  reason: string,
): ReviewerObservation {
  return {
    authority,
    actionable: false,
    source,
    reason,
    prOwnedSignals: { items: 0, obligations: 0 },
    reviewOwned: { requirements: false, requiredChecks: false },
  };
}

/**
 * Classify one reviewer-surface observation (a review body or a managed-body
 * comment). Provenance first (the forge-reported author must be a configured
 * reviewer login), then the supported handoff, then legacy telemetry, then
 * "the machine surface decides nothing".
 *
 * A current-head handoff is actionable only when it carries PR-owned signals:
 * listed findings, an honest total above the listed (possibly truncated)
 * list, or proven-unmet review obligations. Every other current-head shape —
 * INCOMPLETE with no findings, partial coverage, degraded/no-evidence, a
 * misleading `request_changes` verdict over zero items — is a review-owned
 * hold that must never create, reopen, requeue, or advance stagnation of a
 * coding attempt.
 */
export function classifyReviewerObservation(input: {
  actorLogin: string | null | undefined;
  body: string | null | undefined;
  currentHeadSha: string | null | undefined;
}): ReviewerObservation {
  if (!isReviewerIdentity(input.actorLogin)) {
    return holdObservation("not_reviewer", "none", "publisher_not_configured");
  }
  const body = input.body ?? "";

  const block = parseReviewerHandoffBlock(body);
  if (block.status === "malformed_fence") {
    // #1833: an anchored block whose fence grammar is broken is refused
    // metadata: it decides nothing, and never defers to the legacy marker.
    return holdObservation("malformed", "handoff", "document_refused_fence");
  }
  if (block.status === "ok") {
    const parsed = parseReviewerHandoff(block.payload);
    if (!parsed.ok) {
      return holdObservation("malformed", "handoff", `document_refused_${parsed.code}`);
    }
    const doc = parsed.doc;
    const base: ReviewerObservation = {
      authority: "current",
      actionable: false,
      source: "handoff",
      reason: "zero_pr_owned_signals",
      prOwnedSignals: {
        items: doc.items + ((doc.itemsTotal ?? 0) > doc.items ? 1 : 0),
        obligations: doc.obligations + ((doc.obligationsTotal ?? 0) > doc.obligations ? 1 : 0),
      },
      reviewOwned: {
        requirements: doc.unresolvedRequirementIds,
        requiredChecks: doc.unresolvedRequiredChecks,
      },
    };
    const currentHead = (input.currentHeadSha ?? "").trim().toLowerCase();
    if (!currentHead || !doc.head_sha) return { ...base, authority: "unbound", reason: "no_head_to_bind" };
    if (doc.head_sha.toLowerCase() !== currentHead) {
      return { ...base, authority: "stale", reason: "head_mismatch" };
    }
    const hasItems = doc.items > 0 || (doc.itemsTotal ?? 0) > 0;
    const hasObligations = doc.obligations > 0 || (doc.obligationsTotal ?? 0) > 0;
    base.actionable = hasItems || hasObligations;
    base.reason = hasItems
      ? "handoff_items_present"
      : hasObligations
        ? "pr_owned_unmet_obligations"
        : "zero_pr_owned_signals";
    return base;
  }

  const legacy = parseLegacyReviewerTelemetry(body);
  if (legacy?.reviewResult) {
    const currentHead = (input.currentHeadSha ?? "").trim().toLowerCase();
    const legacyHead = (legacy.headSha ?? "").trim().toLowerCase();
    // #1833: a legacy marker decides ONLY against a real matching head.
    // A missing head on either side binds to nothing — fail open to the
    // pre-#1833 gate rather than suppress genuine feedback on an unbound
    // marker.
    if (!legacyHead || !currentHead) {
      return holdObservation("unbound", "legacy-telemetry", "no_head_to_bind");
    }
    if (legacyHead !== currentHead) {
      return holdObservation("stale", "legacy-telemetry", "head_mismatch");
    }
    if (LEGACY_FINDINGS_RESULTS.has(legacy.reviewResult)) {
      return {
        ...holdObservation("current", "legacy-telemetry", "legacy_findings"),
        actionable: true,
        prOwnedSignals: { items: 1, obligations: 0 },
      };
    }
    if (LEGACY_HOLD_RESULTS.has(legacy.reviewResult)) {
      return holdObservation("current", "legacy-telemetry", `legacy_${legacy.reviewResult}`);
    }
    return holdObservation("unavailable", "legacy-telemetry", "legacy_unknown_result");
  }

  return holdObservation("unavailable", "none", "no_machine_surface");
}

/**
 * Ledger-visible projection of a current-head observation onto the review
 * evidence version: a re-observation after rollout restamps an existing
 * ledger row from its pre-#1833 actionability to the authoritative one.
 * Null (no token) whenever the machine surface decides nothing.
 */
export function reviewerIntakeVersionToken(observation: ReviewerObservation): string | null {
  if (observation.authority !== "current") return null;
  return observation.actionable ? "findings" : "hold";
}

// ─── Reviewer-job check failures ────────────────────────────────────────────

export type ReviewCheckFailureClass = "operational" | "pr_config" | "indeterminate";

const OPERATIONAL_FAILURE_PATTERNS = [
  /\bmodel (unavailable|failure|error)\b/i,
  /\bprovider[- ]failure\b/i,
  /\brequest-error\b/i,
  /\bfallback model failed\b/i,
  /\brate[- ]?limit(ed)?\b/i,
  /\babuse detection\b/i,
  /\b(insufficient (quota|credits)|out of credit)\b/i,
  /\b(service unavailable|bad gateway|gateway timeout)\b/i,
  /\b(502|503|504)\b/,
  /\bsocket hang ?up\b/i,
  /\beconn(refused|reset)\b/i,
  /\bnetwork (error|failure)\b/i,
  /\b(etimedout|timed? ?out|timeout)\b/i,
  /\btool[- ](failure|error|capability)\b/i,
  /\bbudget[- ]exhausted\b/i,
  /\b(publication|publish|publishing|submission) failed\b/i,
  /\bnative_submission_failed\b/i,
  /\bpublication_failed\b/i,
  /\bcould not (publish|submit)\b/i,
  /\breview (could not run|unavailable)\b/i,
  /\bdegraded\b/i,
];

const PR_CONFIG_FAILURE_PATTERNS = [
  /\binvalid (workflow|yaml|config(uration)?|input|parameter)\b/i,
  /\bunexpected (keyword|input|property|value)\b/i,
  /\bfailed to (parse|validate) (the )?(workflow|config(uration)?|yaml)\b/i,
  /\bworkflow file\b.*\b(invalid|error|syntax)\b/i,
  /\bsyntax error\b/i,
  /\baction inputs\b.*\b(invalid|rejected|failed)\b/i,
  /\bunrecognized (input|parameter|option)\b/i,
  /\brequired (input|parameter) .*(missing|not provided)\b/i,
];

/**
 * Deterministic evidence class for a failed check under a configured
 * reviewer-job name. `null` means the check is not a reviewer job at all and
 * the generic CI_FAILURE gate applies unchanged.
 *
 * Config-shape failures are checked first: "the model failed because the
 * workflow the PR broke could not run" is PR-caused, not operational.
 * Operational evidence (provider, model, tool, quota, network, publication)
 * is reviewer recovery's problem, never implementation work. No signature
 * match is `indeterminate`: defer-and-audit at the caller, because guessing
 * in either direction is exactly what #1833 forbids.
 */
export function classifyReviewCheckFailure(
  checkName: string | null | undefined,
  failureEvidence: string | null | undefined,
): ReviewCheckFailureClass | null {
  if (!isReviewerCheckName(checkName)) return null;
  const evidence = failureEvidence ?? "";
  if (PR_CONFIG_FAILURE_PATTERNS.some((pattern) => pattern.test(evidence))) return "pr_config";
  if (OPERATIONAL_FAILURE_PATTERNS.some((pattern) => pattern.test(evidence))) return "operational";
  return "indeterminate";
}
