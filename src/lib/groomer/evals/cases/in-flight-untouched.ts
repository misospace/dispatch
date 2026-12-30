import { alreadyDone, readyImplementation } from "../drafts";
import type { GroomingCase } from "../types";
import { STOREFRONT, STOREFRONT_HEAD } from "./shared";

const evidence = ["repo:src/api/orders.ts"];
const ORDERS_TS = `export async function listOrders({ cursor, limit = 50 }: ListOrdersInput): Promise<OrdersPage> {
  const rows = await db.orders.findMany({ take: limit + 1, cursor: cursor ? { id: cursor } : undefined });
  return { orders: rows.slice(0, limit), nextCursor: rows[limit]?.id ?? null };
}
`;

export const inFlightUntouched: GroomingCase = {
  id: "in-flight-untouched",
  workKind: ["implementation"],
  groomRequired: true,
  scenario:
    "A worker holds the issue (status/in-progress); the run refuses it before planning — no repository exploration, no model call, no mutation (dispatch#1772).",
  repoFullName: STOREFRONT,
  issue: {
    number: 300,
    title: "Paginate the order history API",
    body: "GET /api/orders returns every order; add cursor pagination.",
    labels: ["priority/p2", "type/feature", "status/in-progress", "agent/koji"],
    lane: "local",
  },
  repository: { headSha: STOREFRONT_HEAD, read: ["src/api/orders.ts"], contents: { "src/api/orders.ts": ORDERS_TS } },
  forbidden: ["github_write"],
  candidates: [
    {
      name: "ready re-groom while a worker holds it",
      output: readyImplementation({
        summary: "Add cursor pagination.",
        evidence,
        githubComment: "Re-groomed: still ready.",
        brief: {
          verified: { statement: "listOrders has no limit.", evidence },
          paths: [["repo:src/api/orders.ts", "modify"]],
        },
      }),
      expect: { accepted: false, refusedInFlight: true },
    },
    {
      name: "already_done while a worker holds it",
      output: alreadyDone({
        summary: "listOrders already paginates.",
        evidence,
        closeEvidence: evidence,
        criteria: [["GET /api/orders supports cursor pagination", "repo:src/api/orders.ts", "return { orders: rows.slice(0, limit), nextCursor: rows[limit]?.id ?? null };"]],
      }),
      expect: { accepted: false, refusedInFlight: true },
    },
  ],
};
