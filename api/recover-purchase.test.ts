// Invariants of the email-ownership recovery flow.
//
// This endpoint is the only path that grants paid access without a payment
// event, so each test here pins a property an attacker would want to break:
// single use, expiry, no access without a purchase, and binding only to the
// account+browser that asked for the link. The real entitlement helpers run
// against an in-memory store (the same pattern as entitlements.test.ts); only
// the store factory, the mailer and the session lookup are substituted, so the
// indexes, status filtering and binding rules under test are the shipped ones.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SiteUser } from "../netlify/functions/_lib/auth-session";
import type { EntitlementStore } from "../netlify/functions/_lib/entitlements";
import { memoryIncrement, resetInProcessFallback } from "../netlify/lib/rate-limit";

const mocks = vi.hoisted(() => ({
  store: null as EntitlementStore | null,
  currentUser: null as SiteUser | null,
  sent: [] as Array<{ to: string; text: string }>,
}));

vi.mock("../netlify/functions/_lib/entitlements", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../netlify/functions/_lib/entitlements")>();
  return { ...actual, getEntitlementStore: () => mocks.store };
});

vi.mock("../netlify/functions/_lib/auth-session", () => ({
  getCurrentSiteUserFromEvent: async () => mocks.currentUser,
}));

vi.mock("../netlify/lib/email", () => ({
  isEmailConfigured: () => true,
  sendEmail: async (to: string, _subject: string, _html: string, text: string) => {
    mocks.sent.push({ to, text });
    return { ok: true as const };
  },
}));

const { findActiveEntitlementsByPurchaseEmail, upsertEntitlement } = await import(
  "../netlify/functions/_lib/entitlements",
);
const handler = (await import("./recover-purchase")).default;

let storeReads = 0;

function memoryStore(): EntitlementStore {
  const data = new Map<string, unknown>();
  return {
    mode: "local",
    async delete(key: string) {
      data.delete(key);
    },
    async get<T>(key: string) {
      storeReads += 1;
      return (data.get(key) as T | undefined) ?? null;
    },
    async set(key: string, value: unknown) {
      data.set(key, value);
    },
    async setIfAbsent(key: string, value: unknown) {
      await Promise.resolve();
      if (data.has(key)) return false;
      data.set(key, value);
      return true;
    },
    increment: memoryIncrement((key) => data.get(key), (key, value) => data.set(key, value)),
  };
}

type Captured = {
  status: number;
  body: Record<string, unknown>;
  headers: Record<string, string>;
};

function makeRes() {
  const captured: Captured = { status: 0, body: {}, headers: {} };
  const res = {
    status(code: number) {
      captured.status = code;
      return res;
    },
    json(body: unknown) {
      captured.body = (body ?? {}) as Record<string, unknown>;
    },
    setHeader(name: string, value: string) {
      captured.headers[name] = value;
    },
  };
  return { res, captured };
}

const SITE = "https://recover.test";

function makeUser(id: string, email: string): SiteUser {
  return {
    id,
    email,
    username: id,
    displayName: id,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

function headers(extra: Record<string, string> = {}) {
  return {
    "content-type": "application/json",
    "sec-fetch-site": "same-origin",
    "x-forwarded-for": "198.51.100.7",
    ...extra,
  };
}

async function post(body: unknown, extraHeaders: Record<string, string> = {}) {
  const { res, captured } = makeRes();
  await handler({ method: "POST", body, headers: headers(extraHeaders) }, res);
  return captured;
}

/** An active premium purchase made with `email` and bound to no account. */
async function seedPurchase(email: string, id = `ent-${email}`) {
  return upsertEntitlement(mocks.store!, {
    id,
    tier: "premium",
    source: "stripe",
    label: "Premium",
    status: "active",
    activatedAt: new Date().toISOString(),
    email,
  });
}

/** The 43-char token the restore email links to, or null if no mail was sent. */
function mailedToken(to: string) {
  const mail = mocks.sent.find((entry) => entry.to === to);
  return mail?.text.match(/#restore=([A-Za-z0-9_-]{43})/)?.[1] ?? null;
}

/** The account a purchase is bound to, read back through the shipped lookup. */
async function boundUserId(email: string) {
  const [record] = await findActiveEntitlementsByPurchaseEmail(mocks.store!, email);
  return record?.userId ?? null;
}

/** The nonce the browser was given, as a Cookie header for the confirm step. */
function nonceHeader(captured: Captured) {
  const value = captured.headers["Set-Cookie"]?.match(/ai_advantage_restore_nonce=([^;]+)/)?.[1];
  return value ? { cookie: `ai_advantage_restore_nonce=${value}` } : {};
}

const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of ["PUBLIC_APP_URL", "URL", "RECOVERY_MIN_RESPONSE_MS"]) savedEnv[key] = process.env[key];
  process.env.PUBLIC_APP_URL = SITE;
  delete process.env.URL;
  // The shipped 2.5s padding is a timing-attack defence, not behaviour under
  // test; every assertion here would otherwise wait it out.
  process.env.RECOVERY_MIN_RESPONSE_MS = "0";
  mocks.store = memoryStore();
  mocks.currentUser = null;
  mocks.sent = [];
  storeReads = 0;
  resetInProcessFallback();
});

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  vi.useRealTimers();
});

describe("recover-purchase transport guards", () => {
  it("refuses anything but a same-origin JSON POST", async () => {
    const get = makeRes();
    await handler({ method: "GET", headers: headers() }, get.res);
    expect(get.captured.status).toBe(405);

    const form = makeRes();
    await handler(
      { method: "POST", body: {}, headers: { ...headers(), "content-type": "application/x-www-form-urlencoded" } },
      form.res,
    );
    expect(form.captured.status).toBe(415);

    const crossSite = makeRes();
    await handler({ method: "POST", body: {}, headers: headers({ "sec-fetch-site": "cross-site" }) }, crossSite.res);
    expect(crossSite.captured.status).toBe(403);
  });

  it("rejects an address that is not an email before touching the store", async () => {
    const result = await post({ email: "not-an-email" });
    expect(result.status).toBe(400);
    expect(mocks.sent).toHaveLength(0);
  });
});

describe("recover-purchase link request", () => {
  it("answers identically whether or not the address has a purchase", async () => {
    await seedPurchase("buyer@example.com");

    const buyer = await post({ email: "buyer@example.com" });
    const stranger = await post({ email: "stranger@example.com" }, { "x-forwarded-for": "203.0.113.9" });

    expect(buyer.status).toBe(200);
    expect(stranger.status).toBe(200);
    expect(stranger.body).toEqual(buyer.body);
    // Only the real buyer is mailed; the response cannot be used to tell.
    expect(mocks.sent.map((entry) => entry.to)).toEqual(["buyer@example.com"]);
  });

  it("links to the configured origin, never to the request's Host header", async () => {
    await seedPurchase("buyer@example.com");
    await post({ email: "buyer@example.com" }, { host: "attacker.example", "x-forwarded-host": "attacker.example" });

    const text = mocks.sent[0]?.text ?? "";
    expect(text).toContain(`${SITE}/profile#restore=`);
    expect(text).not.toContain("attacker.example");
  });

  it("caps repeated requests for the same address from one IP", async () => {
    await seedPurchase("buyer@example.com");

    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect((await post({ email: "buyer@example.com" })).status).toBe(200);
    }
    const blocked = await post({ email: "buyer@example.com" });

    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers["Retry-After"])).toBeGreaterThan(0);
    expect(mocks.sent).toHaveLength(3);
  });
});

describe("recover-purchase redemption", () => {
  it("redeems a link once and grants browser access", async () => {
    await seedPurchase("buyer@example.com");
    const request = await post({ email: "buyer@example.com" });
    const token = mailedToken("buyer@example.com");
    expect(token).toBeTruthy();

    const preview = await post({ action: "preview", token }, nonceHeader(request));
    expect(preview.body).toMatchObject({ valid: true });

    const first = await post({ action: "redeem", token }, nonceHeader(request));
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ success: true });
    expect(first.headers["Set-Cookie"]).toContain("ai_advantage_entitlement=");

    const replay = await post({ action: "redeem", token }, nonceHeader(request));
    expect(replay.status).toBe(410);
    expect(replay.body).toMatchObject({ success: false });
  });

  // Deleting the token would already stop a *sequential* replay; the
  // setIfAbsent marker is what stops two clicks that both read the token
  // before either deletes it (a double-click, or a link scanner racing the
  // human). Only a concurrent attempt can tell the two mechanisms apart.
  it("lets only one of two concurrent redemptions win", async () => {
    await seedPurchase("buyer@example.com");
    const request = await post({ email: "buyer@example.com" });
    const token = mailedToken("buyer@example.com");

    const [a, b] = await Promise.all([
      post({ action: "redeem", token }, nonceHeader(request)),
      post({ action: "redeem", token }, nonceHeader(request)),
    ]);

    expect([a.status, b.status].sort()).toEqual([200, 410]);
    const granted = [a, b].filter((result) => (result.headers["Set-Cookie"] ?? "").includes("ai_advantage_entitlement="));
    expect(granted).toHaveLength(1);
  });

  it("refuses a token past its 30-minute expiry", async () => {
    vi.useFakeTimers();
    await seedPurchase("buyer@example.com");
    const request = await post({ email: "buyer@example.com" });
    const token = mailedToken("buyer@example.com");

    vi.advanceTimersByTime(30 * 60 * 1000 + 1000);

    expect((await post({ action: "preview", token }, nonceHeader(request))).body).toEqual({ valid: false });
    expect((await post({ action: "redeem", token }, nonceHeader(request))).status).toBe(410);
  });

  it("rejects a malformed token on shape, without reading the store", async () => {
    await seedPurchase("buyer@example.com");
    storeReads = 0;

    for (const token of ["", "short", "../../../etc/passwd", "a".repeat(44), { not: "a string" }]) {
      expect((await post({ action: "redeem", token })).status).toBe(410);
      expect((await post({ action: "preview", token })).body).toEqual({ valid: false });
    }
    // A token that cannot be one of ours is turned away by its shape; nothing
    // reaches the store, so no key is probed and no marker is written.
    expect(storeReads).toBe(0);
  });

  it("refuses a well-formed token that was never issued", async () => {
    await seedPurchase("buyer@example.com");

    expect((await post({ action: "redeem", token: "a".repeat(43) })).status).toBe(410);
    expect((await post({ action: "preview", token: "a".repeat(43) })).body).toEqual({ valid: false });
  });

  it("grants nothing once the purchase behind a live link stops being active", async () => {
    // A refund or chargeback between asking for the link and clicking it: the
    // token is still live and its email still matches, but there is no longer
    // an active purchase to restore.
    const purchase = await seedPurchase("buyer@example.com");
    const request = await post({ email: "buyer@example.com" });
    const token = mailedToken("buyer@example.com");
    const { updatedAt: _updatedAt, ...rest } = purchase;
    await upsertEntitlement(mocks.store!, { ...rest, status: "cancelled" });

    expect((await post({ action: "preview", token }, nonceHeader(request))).body).toEqual({ valid: false });
    const redeem = await post({ action: "redeem", token }, nonceHeader(request));
    expect(redeem.status).toBe(410);
    expect(redeem.headers["Set-Cookie"] ?? "").not.toContain("ai_advantage_entitlement=");
  });

  it("mints no restorable grant for an address that never bought anything", async () => {
    const request = await post({ email: "stranger@example.com" });

    // A token is written for every request so the timing says nothing, but it
    // is never mailed, and the browser is given only a nonce - no access.
    expect(mocks.sent).toHaveLength(0);
    expect(request.headers["Set-Cookie"] ?? "").toContain("ai_advantage_restore_nonce=");
    expect(request.headers["Set-Cookie"] ?? "").not.toContain("ai_advantage_entitlement=");
  });
});

describe("recover-purchase account binding", () => {
  const alice = makeUser("user-alice", "alice@example.com");
  const bob = makeUser("user-bob", "bob@example.com");

  async function requestAsAlice() {
    await seedPurchase("buyer@example.com", "ent-shared");
    mocks.currentUser = alice;
    const request = await post({ email: "buyer@example.com" });
    return { token: mailedToken("buyer@example.com"), cookie: nonceHeader(request) };
  }

  it("binds the purchase when the same account confirms from the same browser", async () => {
    const { token, cookie } = await requestAsAlice();

    const redeem = await post({ action: "redeem", token }, cookie);

    expect(redeem.status).toBe(200);
    expect(redeem.body).toMatchObject({ account: "a***@example.com" });
    expect(await boundUserId("buyer@example.com")).toBe(alice.id);
  });

  it("does not bind when a different account confirms, but still restores the browser", async () => {
    const { token, cookie } = await requestAsAlice();
    mocks.currentUser = bob;

    const redeem = await post({ action: "redeem", token }, cookie);

    expect(redeem.status).toBe(200);
    expect(redeem.body).toMatchObject({ success: true, account: null });
    expect(await boundUserId("buyer@example.com")).toBeNull();
  });

  it("does not bind when the right account confirms from a browser without the nonce", async () => {
    const { token } = await requestAsAlice();

    // Same signed-in account, but the link was opened somewhere the request's
    // HttpOnly nonce cookie does not exist (a forwarded email, say).
    const redeem = await post({ action: "redeem", token });

    expect(redeem.status).toBe(200);
    expect(redeem.body).toMatchObject({ success: true, account: null });
    expect(await boundUserId("buyer@example.com")).toBeNull();
  });

  it("does not bind when a guest requested the link and an account confirms it", async () => {
    await seedPurchase("buyer@example.com", "ent-shared");
    mocks.currentUser = null;
    const request = await post({ email: "buyer@example.com" });
    const token = mailedToken("buyer@example.com");
    mocks.currentUser = alice;

    const redeem = await post({ action: "redeem", token }, nonceHeader(request));

    expect(redeem.body).toMatchObject({ success: true, account: null });
    expect(await boundUserId("buyer@example.com")).toBeNull();
  });
});
