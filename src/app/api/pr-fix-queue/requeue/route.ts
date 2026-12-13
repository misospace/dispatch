import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requeuePrFixItem, parseRequeuePrFixInput, isPrFixRepoArchived } from "@/lib/pr-fix-queue";
import { authorizeRequest, authErrorResponse } from "@/lib/auth";
import { enforceRateLimit } from "@/lib/rate-limit";

const RATE_LIMIT = { limit: 30, windowMs: 10_000 } as const;

export async function POST(request: NextRequest) {
  const auth = await authorizeRequest(request);
  if (!auth.authorized) {
    return authErrorResponse(auth);
  }

  const limited = enforceRateLimit(`route:pr-fix-queue/requeue:${auth.throttleKey}`, RATE_LIMIT);
  if (limited) return limited;
  let payload: unknown;
  try {
    payload = await request.json();
  } catch (err) {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const parsed = parseRequeuePrFixInput(payload);
  if ("error" in parsed) {
    return NextResponse.json({ error: parsed.error }, { status: 400 });
  }

  try {
    const item = await requeuePrFixItem(prisma, { ...parsed, isRepoArchived: await isPrFixRepoArchived(parsed.repo) });
    if (!item) {
      return NextResponse.json({ error: "pr-fix item not found" }, { status: 404 });
    }
    return NextResponse.json({ item });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to requeue pr-fix item";
    // #1849 review: the confirmation refusal carries the hand-out snapshot
    // fingerprint as a structured field (the lib's error `snapshotToken`
    // property), so the queue page echoes an exact snapshot instead of parsing
    // the refusal prose.
    const snapshotToken = err instanceof Error ? (err as { snapshotToken?: unknown }).snapshotToken : undefined;
    if (typeof snapshotToken === "string" && snapshotToken !== "") {
      return NextResponse.json({ error: message, confirmSnapshot: snapshotToken }, { status: 400 });
    }
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
