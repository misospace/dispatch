// @vitest-environment node
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import crypto from "node:crypto";
import { TEST_AGENT_TOKEN as mockToken, makeDispatchEnvMock } from "@/test/route-helpers";

process.env.DISPATCH_AGENT_TOKEN = mockToken;
vi.mock("@/lib/dispatch-env", () => makeDispatchEnvMock());
vi.mock("@/lib/prisma", () => ({
  prisma: { auditLog: { create: vi.fn() } },
}));

import { authenticateWebhookDelivery, verifyWebhookSignature } from "./webhook-signature";
import { resetAuthCaches } from "@/lib/auth";
import { resetRateLimitKey, resetRateLimits } from "@/lib/rate-limit";

const WEBHOOK_SECRET = "test-secret";
const NOT_CONFIGURED_ERROR =
  "Webhook signature verification is not configured. Set WEBHOOK_SECRET or enable WEBHOOK_GATEWAY_MODE.";

/** Build a request plus the raw payload bytes the HMAC is computed over. */
function signedDelivery(
  body: unknown = { ok: true },
  opts: { secret?: string; signature?: string | null; headers?: Record<string, string> } = {},
) {
  const raw = JSON.stringify(body);
  const secret = opts.secret ?? WEBHOOK_SECRET;
  const computed = crypto.createHmac("sha256", secret).update(raw).digest("hex");
  const signature = opts.signature === undefined ? `sha256=${computed}` : opts.signature;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "x-github-event": "issues",
    ...opts.headers,
  };
  if (signature !== null) headers["x-hub-signature-256"] = signature;

  const request = new Request("http://localhost/api/issues/webhook", {
    method: "POST",
    headers,
    body: raw,
  });
  return { request, payload: Buffer.from(raw) };
}

describe("verifyWebhookSignature", () => {
  const body = Buffer.from(JSON.stringify({ ok: true }));
  const good = crypto.createHmac("sha256", WEBHOOK_SECRET).update(body).digest("hex");

  it("verifies a valid signature", () => {
    expect(verifyWebhookSignature(WEBHOOK_SECRET, body, `sha256=${good}`)).toBe(true);
  });

  it("rejects a non-ASCII signature of the expected string length without throwing (#1716)", () => {
    // 64 "é" chars are 64 JS string units (matching the hex digest length)
    // but 128 UTF-8 bytes, so a string-length guard let them reach
    // timingSafeEqual and throw RangeError.
    const malformed = "é".repeat(64);
    expect(malformed.length).toBe(good.length);
    expect(() => verifyWebhookSignature(WEBHOOK_SECRET, body, `sha256=${malformed}`)).not.toThrow();
    expect(verifyWebhookSignature(WEBHOOK_SECRET, body, `sha256=${malformed}`)).toBe(false);
  });

  it("rejects mixed multi-byte signatures without throwing (#1716)", () => {
    for (const malformed of ["0".repeat(63) + "é", "é".repeat(32), "deadbeéff".padEnd(64, "0")]) {
      expect(() => verifyWebhookSignature(WEBHOOK_SECRET, body, `sha256=${malformed}`)).not.toThrow();
      expect(verifyWebhookSignature(WEBHOOK_SECRET, body, `sha256=${malformed}`)).toBe(false);
    }
  });
});

describe("authenticateWebhookDelivery", () => {
  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    delete process.env.WEBHOOK_SECRET;
    delete process.env.WEBHOOK_GATEWAY_MODE;
    resetAuthCaches();
    resetRateLimits();
  });

  afterEach(() => {
    // Do not leak webhook env into other test files sharing this worker.
    delete process.env.WEBHOOK_SECRET;
    delete process.env.WEBHOOK_GATEWAY_MODE;
  });

  describe("fail-closed mode selection", () => {
    it("rejects 503 when neither WEBHOOK_SECRET nor WEBHOOK_GATEWAY_MODE is configured", async () => {
      const { request, payload } = signedDelivery();

      const result = await authenticateWebhookDelivery(request, payload, "issues-webhook");

      expect(result.authenticated).toBe(false);
      if (result.authenticated) throw new Error("expected rejection");
      expect(result.response.status).toBe(503);
      expect((await result.response.json()).error).toBe(NOT_CONFIGURED_ERROR);
    });
  });

  describe("signature verification", () => {
    beforeEach(() => {
      process.env.WEBHOOK_SECRET = WEBHOOK_SECRET;
    });

    it("rejects 401 when the x-hub-signature-256 header is missing", async () => {
      const { request, payload } = signedDelivery(undefined, { signature: null });

      const result = await authenticateWebhookDelivery(request, payload, "issues-webhook");

      expect(result.authenticated).toBe(false);
      if (result.authenticated) throw new Error("expected rejection");
      expect(result.response.status).toBe(401);
      expect((await result.response.json()).error).toBe("Missing x-hub-signature-256 header");
    });

    it("rejects 401 when the signature does not match the payload", async () => {
      const { request, payload } = signedDelivery(undefined, { signature: "sha256=deadbeef" });

      const result = await authenticateWebhookDelivery(request, payload, "issues-webhook");

      expect(result.authenticated).toBe(false);
      if (result.authenticated) throw new Error("expected rejection");
      expect(result.response.status).toBe(401);
      expect((await result.response.json()).error).toBe("Invalid webhook signature");
    });

    it("rejects 401, not 500, for a non-ASCII signature of the expected string length (#1716)", async () => {
      const { request, payload } = signedDelivery(undefined, { signature: `sha256=${"é".repeat(64)}` });

      const result = await authenticateWebhookDelivery(request, payload, "issues-webhook");

      expect(result.authenticated).toBe(false);
      if (result.authenticated) throw new Error("expected rejection");
      expect(result.response.status).toBe(401);
      expect((await result.response.json()).error).toBe("Invalid webhook signature");
    });

    it("authenticates a signature-only delivery with no Authorization header", async () => {
      const { request, payload } = signedDelivery();

      const result = await authenticateWebhookDelivery(request, payload, "issues-webhook");

      expect(result.authenticated).toBe(true);
      if (!result.authenticated) throw new Error("expected authentication");
      expect(result.actor).toMatch(/^body:[0-9a-f]{64}$/);
    });

    it("attributes verified deliveries by their HMAC-covered body, not the caller-supplied GUID (#1698)", async () => {
      const first = signedDelivery(undefined, {
        headers: { "x-github-delivery": "0f9d7d10-b3ea-4f28-8f6e-2f5f21d3a111" },
      });
      const sameBody = signedDelivery(undefined, {
        headers: { "x-github-delivery": "aaaaaaaa-b3ea-4f28-8f6e-2f5f21d3a222" },
      });
      const otherBody = signedDelivery({ ok: false });

      const result = await authenticateWebhookDelivery(first.request, first.payload, "issues-webhook");
      expect(result.authenticated).toBe(true);
      if (!result.authenticated) throw new Error("expected authentication");
      expect(result.actor).toMatch(/^body:[0-9a-f]{64}$/);

      const same = await authenticateWebhookDelivery(sameBody.request, sameBody.payload, "issues-webhook");
      const other = await authenticateWebhookDelivery(otherBody.request, otherBody.payload, "issues-webhook");
      if (!same.authenticated) throw new Error("expected authentication");
      if (!other.authenticated) throw new Error("expected authentication");
      // Same body → same bucket; the GUID never enters the key.
      expect(same.actor).toBe(result.actor);
      expect(other.actor).not.toBe(result.actor);
    });

    it("rejects a signature computed over a different payload", async () => {
      const { request, payload } = signedDelivery({ ok: true });
      const other = signedDelivery({ ok: false });

      const result = await authenticateWebhookDelivery(request, other.payload, "issues-webhook");

      expect(result.authenticated).toBe(false);
      if (result.authenticated) throw new Error("expected rejection");
      expect(result.response.status).toBe(401);
    });

    it("does not fall back to the auth layer when the signature is invalid", async () => {
      const { request, payload } = signedDelivery(undefined, {
        signature: "sha256=deadbeef",
        headers: { Authorization: `Bearer ${mockToken}` },
      });

      const result = await authenticateWebhookDelivery(request, payload, "issues-webhook");

      expect(result.authenticated).toBe(false);
      if (result.authenticated) throw new Error("expected rejection");
      expect(result.response.status).toBe(401);
      expect((await result.response.json()).error).toBe("Invalid webhook signature");
    });
  });

  describe("authorizeRequest fallback (gateway mode)", () => {
    beforeEach(() => {
      process.env.WEBHOOK_GATEWAY_MODE = "true";
    });

    it("rejects 401 when no credential is presented", async () => {
      const { request, payload } = signedDelivery();

      const result = await authenticateWebhookDelivery(request, payload, "issues-webhook");

      expect(result.authenticated).toBe(false);
      if (result.authenticated) throw new Error("expected rejection");
      expect(result.response.status).toBe(401);
    });

    it("authenticates a credentialed delivery and keys the actor on the credential", async () => {
      const { request, payload } = signedDelivery(undefined, {
        headers: { Authorization: `Bearer ${mockToken}` },
      });

      const result = await authenticateWebhookDelivery(request, payload, "issues-webhook");

      expect(result.authenticated).toBe(true);
      if (!result.authenticated) throw new Error("expected authentication");
      // Credential-derived, never caller-supplied.
      expect(result.actor).toMatch(/^maintainer-cred:[0-9a-f]{32}$/);
    });

    it("never takes the caller-supplied agent name as the actor", async () => {
      const { request, payload } = signedDelivery(undefined, {
        headers: { Authorization: `Bearer ${mockToken}`, "x-agent-name": "spoofed-agent" },
      });

      const result = await authenticateWebhookDelivery(request, payload, "issues-webhook");

      expect(result.authenticated).toBe(true);
      if (!result.authenticated) throw new Error("expected authentication");
      expect(result.actor).not.toContain("spoofed-agent");
    });

    // Gateway mode keeps the per-credential bucket unchanged (#1698): only
    // verify-mode actor resolution moved to per-delivery keying.
    it("still 429s the same credential after 30 gateway-mode deliveries", async () => {
      for (let i = 0; i < 30; i++) {
        const { request, payload } = signedDelivery(undefined, {
          headers: { Authorization: `Bearer ${mockToken}`, "x-github-delivery": crypto.randomUUID() },
        });
        const result = await authenticateWebhookDelivery(request, payload, "issues-webhook");
        expect(result.authenticated).toBe(true);
      }

      const { request, payload } = signedDelivery(undefined, {
        headers: { Authorization: `Bearer ${mockToken}`, "x-github-delivery": crypto.randomUUID() },
      });
      const limited = await authenticateWebhookDelivery(request, payload, "issues-webhook");

      expect(limited.authenticated).toBe(false);
      if (limited.authenticated) throw new Error("expected rejection");
      expect(limited.response.status).toBe(429);
    });
  });

  describe("rate limiting", () => {
    beforeEach(() => {
      process.env.WEBHOOK_SECRET = WEBHOOK_SECRET;
    });

    // These deliveries all carry the same body, so they share one per-body
    // bucket and the 31st is throttled (#1698).
    it("returns 429 with Retry-After once 30 same-body deliveries land in the window", async () => {
      for (let i = 0; i < 30; i++) {
        const { request, payload } = signedDelivery();
        const result = await authenticateWebhookDelivery(request, payload, "issues-webhook");
        expect(result.authenticated).toBe(true);
      }

      const { request, payload } = signedDelivery();
      const limited = await authenticateWebhookDelivery(request, payload, "issues-webhook");

      expect(limited.authenticated).toBe(false);
      if (limited.authenticated) throw new Error("expected rejection");
      expect(limited.response.status).toBe(429);
      expect((await limited.response.json()).error).toBe("Rate limit exceeded");
      const retryAfter = Number(limited.response.headers.get("Retry-After"));
      expect(retryAfter).toBeGreaterThanOrEqual(1);
      // The window is 10 seconds, so the wait can never exceed it.
      expect(retryAfter).toBeLessThanOrEqual(10);
    });

    it("keys distinct deliveries per body, so a burst of valid signed deliveries is not throttled even under one GUID (#1698)", async () => {
      // Distinct bodies each get their own bucket. Sharing one GUID across
      // the burst pins that the GUID is not the key: GUID keying would have
      // 429'd the 31st delivery.
      for (let i = 0; i < 35; i++) {
        const { request, payload } = signedDelivery({ n: i }, {
          headers: { "x-github-delivery": "same-guid-across-the-burst" },
        });
        const result = await authenticateWebhookDelivery(request, payload, "issues-webhook");
        expect(result.authenticated).toBe(true);
      }
    });

    it("caps a captured (body, signature) pair replayed under fresh GUIDs at the per-body bucket (#1698)", async () => {
      // The body digest is the bucket key, so GUID rotation cannot mint
      // fresh buckets: the whole replay lands in one 30/10s bucket — the
      // old shared-bucket bound (3/s) — far below the aggregate ceiling.
      const captured = signedDelivery({ ok: true });
      const capturedSignature = captured.request.headers.get("x-hub-signature-256") as string;

      for (let i = 0; i < 30; i++) {
        const { request, payload } = signedDelivery({ ok: true }, {
          signature: capturedSignature,
          headers: { "x-github-delivery": crypto.randomUUID() },
        });
        const result = await authenticateWebhookDelivery(request, payload, "issues-webhook");
        expect(result.authenticated).toBe(true);
      }

      const { request, payload } = signedDelivery({ ok: true }, {
        signature: capturedSignature,
        headers: { "x-github-delivery": crypto.randomUUID() },
      });
      const capped = await authenticateWebhookDelivery(request, payload, "issues-webhook");

      expect(capped.authenticated).toBe(false);
      if (capped.authenticated) throw new Error("expected rejection");
      expect(capped.response.status).toBe(429);
    });

    it("keys the bucket on a digest of the exact HMAC-covered payload bytes", async () => {
      const { request, payload } = signedDelivery({ ok: true });

      const result = await authenticateWebhookDelivery(request, payload, "issues-webhook");

      expect(result.authenticated).toBe(true);
      if (!result.authenticated) throw new Error("expected authentication");
      expect(result.actor).toBe(`body:${crypto.createHash("sha256").update(payload).digest("hex")}`);
    });

    it("keeps the aggregate ceiling over distinct signed bodies so a secret-holder cannot grow the key space unbounded", async () => {
      // Distinct bodies never fill a per-body bucket (one delivery each),
      // so the 1001st distinct signed body can only be rejected by the
      // aggregate ceiling.
      for (let i = 0; i < 1000; i++) {
        const { request, payload } = signedDelivery({ n: i });
        const result = await authenticateWebhookDelivery(request, payload, "issues-webhook");
        expect(result.authenticated).toBe(true);
      }

      const { request, payload } = signedDelivery({ n: 1000 });
      const capped = await authenticateWebhookDelivery(request, payload, "issues-webhook");

      expect(capped.authenticated).toBe(false);
      if (capped.authenticated) throw new Error("expected rejection");
      expect(capped.response.status).toBe(429);
    });

    it("creates no per-body bucket for a delivery the aggregate ceiling rejects", async () => {
      for (let i = 0; i < 1000; i++) {
        const { request, payload } = signedDelivery({ n: i });
        const result = await authenticateWebhookDelivery(request, payload, "issues-webhook");
        expect(result.authenticated).toBe(true);
      }

      const rejected = signedDelivery({ rejected: true });
      const capped = await authenticateWebhookDelivery(rejected.request, rejected.payload, "issues-webhook");
      expect(capped.authenticated).toBe(false);
      if (capped.authenticated) throw new Error("expected rejection");
      expect(capped.response.status).toBe(429);

      // The aggregate runs before the body key is ever created, so the
      // rejected delivery left no per-body window behind.
      const digest = crypto.createHash("sha256").update(rejected.payload).digest("hex");
      expect(resetRateLimitKey(`issues-webhook:body:${digest}`)).toBe(false);
    });

    it("scopes the aggregate ceiling per route and per secret", async () => {
      for (let i = 0; i < 1000; i++) {
        const { request, payload } = signedDelivery({ n: i });
        await authenticateWebhookDelivery(request, payload, "issues-webhook");
      }

      // A different route prefix gets a fresh aggregate bucket...
      const otherRoute = signedDelivery({ n: "other-route" });
      const other = await authenticateWebhookDelivery(otherRoute.request, otherRoute.payload, "pr-followup-webhook");
      expect(other.authenticated).toBe(true);

      // ...as does the same route under a different shared secret.
      process.env.WEBHOOK_SECRET = "other-secret";
      const otherSecret = signedDelivery({ n: "other-secret" }, { secret: "other-secret" });
      const fresh = await authenticateWebhookDelivery(otherSecret.request, otherSecret.payload, "issues-webhook");
      expect(fresh.authenticated).toBe(true);
    });

    it("does not let the GUID header value change the bucket key (oversized GUIDs share the body bucket)", async () => {
      const oversized = "g".repeat(129);
      for (let i = 0; i < 30; i++) {
        const { request, payload } = signedDelivery(undefined, {
          headers: { "x-github-delivery": oversized },
        });
        const result = await authenticateWebhookDelivery(request, payload, "issues-webhook");
        expect(result.authenticated).toBe(true);
      }

      // A GUID-less delivery with the same body contends on the same
      // bucket — the header is not part of the key at all.
      const { request, payload } = signedDelivery();
      const limited = await authenticateWebhookDelivery(request, payload, "issues-webhook");

      expect(limited.authenticated).toBe(false);
      if (limited.authenticated) throw new Error("expected rejection");
      expect(limited.response.status).toBe(429);
    });

    it("throttles same-body redeliveries together (GitHub redeliveries resend the same body)", async () => {
      const guid = "11111111-2222-3333-4444-555555555555";
      for (let i = 0; i < 30; i++) {
        const { request, payload } = signedDelivery(undefined, {
          headers: { "x-github-delivery": guid },
        });
        const result = await authenticateWebhookDelivery(request, payload, "issues-webhook");
        expect(result.authenticated).toBe(true);
      }

      const { request, payload } = signedDelivery(undefined, {
        headers: { "x-github-delivery": guid },
      });
      const replay = await authenticateWebhookDelivery(request, payload, "issues-webhook");

      expect(replay.authenticated).toBe(false);
      if (replay.authenticated) throw new Error("expected rejection");
      expect(replay.response.status).toBe(429);
    });

    it("keeps each route's bucket separate", async () => {
      for (let i = 0; i < 30; i++) {
        const { request, payload } = signedDelivery();
        await authenticateWebhookDelivery(request, payload, "issues-webhook");
      }

      const { request, payload } = signedDelivery();
      const other = await authenticateWebhookDelivery(request, payload, "pr-followup-webhook");

      expect(other.authenticated).toBe(true);
    });
  });
});
