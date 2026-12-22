import { parseAiReviewerFindings } from "@/lib/reviewer-observation";

/**
 * Dispatch's own hidden comment markers, owned here so the informational
 * predicate below and `pr-fix-surfacing` (which re-exports them for its
 * importers) read one definition each.
 */
export const PARKED_COMMENT_MARKER = "<!-- dispatch-pr-fix-parked -->";
/**
 * Hidden marker on every `/dispatch-fix` command reply (#1622 review, minor):
 * registers the bot's own confirmation/refusal comments as informational so
 * the ingestion path never ingests them as ordinary comment feedback — on a
 * bot-authored PR the reply is attributed to the (bot) PR author and would
 * otherwise pass the bot-author gate as feedback against the same queue row.
 */
export const DISPATCH_FIX_REPLY_MARKER = "<!-- dispatch-fix-reply -->";

/**
 * Markers identifying comments that report state rather than request work:
 * CI size-diff tables, coverage summaries, and dispatch's own BLOCKED notice.
 * The sticky-comment convention (marvinpinto/sticky-pull-request-comment and
 * friends) embeds a hidden marker so the action can update its comment in
 * place — which makes it a structural discriminator, not a prose guess.
 */
const INFORMATIONAL_COMMENT_MARKERS = [
  "<!-- Sticky Pull Request Comment",
  "<!-- dispatch-pr-fix-blocked -->",
  PARKED_COMMENT_MARKER,
  DISPATCH_FIX_REPLY_MARKER,
];

/**
 * Report whether a comment is informational rather than review feedback.
 *
 * The comment path previously ingested every non-author comment on a bot PR,
 * so a CI bot posting "size change: +0 B" became a REVIEW_FEEDBACK item;
 * classifyFeedback finds no actionable pattern in a markdown table, defaults
 * to needs_human, and the PR is BLOCKED on a human forever. Observed on
 * misospace/llmkube-images#114: a mergeable PR blocked by a size-diff table
 * reporting no change at all.
 *
 * An ai-pr-reviewer comment is exempt even when it carries a marker: it ships
 * a structured findings payload and is genuine review feedback that the
 * routing in `reviewLane` is built to act on.
 *
 * Lives in its own leaf module (#1922 review) so the successor evidence
 * reconciliation can reuse the ingestion gate without importing
 * `pr-followup-ingestion` (which imports the pr-fix-queue barrel, closing a
 * cycle) or `pr-fix-surfacing` (a partially-mocked forge-adjacent module).
 */
export function isInformationalComment(body: string | undefined | null): boolean {
  if (!body) return false;
  if (parseAiReviewerFindings(body)) return false;
  return INFORMATIONAL_COMMENT_MARKERS.some((marker) => body.includes(marker));
}