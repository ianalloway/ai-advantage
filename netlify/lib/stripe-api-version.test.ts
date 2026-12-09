import { describe, it, expect } from "vitest";
import Stripe from "stripe";
import { STRIPE_API_VERSION } from "./stripe-api-version";

/**
 * A stripe bump has broken the build three times: the SDK types `apiVersion` as
 * a literal equal to its own default, so the moment the dependency moves the
 * pin is wrong. The symptom was four copies of
 *
 *   error TS2322: Type '"2026-10-28.endive"' is not assignable
 *                 to type '"2026-11-18.endive"'.
 *
 * which says what broke but not why or what to do, and only shows up in a
 * typecheck. The 23.2.0 bump reached main with `build` already red.
 *
 * This asserts the pin against the SDK's own default, which the client exposes
 * at runtime with no network call and no API key needed, so the failure arrives
 * from `npm test` with an actionable message instead.
 */
describe("pinned Stripe API version", () => {
  it("matches the installed SDK's default", () => {
    // Never used for a request; the constructor just needs a syntactically
    // plausible key to hand back its resolved config.
    const sdkDefault = new Stripe("sk_test_pin_check").getApiField("version");

    expect(
      STRIPE_API_VERSION,
      `The pinned Stripe API version (${STRIPE_API_VERSION}) no longer matches the ` +
        `installed stripe SDK's default (${sdkDefault}).\n\n` +
        `The stripe dependency has moved. Before changing the pin, read stripe-node's ` +
        `CHANGELOG for that release and check its breaking changes against the calls this ` +
        `repo makes: checkout.sessions create/retrieve, billingPortal.sessions.create, ` +
        `subscriptions.retrieve, customers.retrieve, webhooks.constructEvent.\n\n` +
        `Then update STRIPE_API_VERSION in netlify/lib/stripe-api-version.ts (the only copy).`,
    ).toBe(sdkDefault);
  });

  it("is the version every Stripe client is actually built with", async () => {
    // Guards against a module reintroducing its own local pin: the constant is
    // only useful if all four client constructors still read it.
    const { readFile } = await import("node:fs/promises");
    const files = [
      "api/checkout-session.ts",
      "api/create-checkout-session.ts",
      "api/create-portal-session.ts",
      "netlify/functions/stripe-webhook.ts",
    ];

    for (const file of files) {
      const source = await readFile(new URL(`../../${file}`, import.meta.url), "utf8");
      expect(source, `${file} constructs a Stripe client but does not import the shared pin`).toContain(
        "stripe-api-version",
      );
      expect(source, `${file} reintroduced a local API version literal`).not.toMatch(
        /const API_VERSION\s*=\s*"/,
      );
    }
  });
});
