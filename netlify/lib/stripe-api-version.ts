/**
 * The one place the Stripe API version is pinned.
 *
 * stripe-node types `apiVersion` as a literal equal to the SDK's own default, so
 * this value has to move in lockstep with the `stripe` dependency. It used to be
 * copied into all four modules that construct a client, and every SDK bump broke
 * the build in four places at once — three times now (#155, #156, and the 23.2.0
 * bump that landed on main with a red `build`).
 *
 * TypeScript already catches a stale value, so the point of a single constant is
 * not safety: it is that the next bump is one edit instead of four, and a
 * half-applied update is impossible. `stripe-api-version.test.ts` checks this
 * against the installed SDK's default and fails with a readable message, so the
 * cause is obvious without decoding a TS2322 in four files.
 *
 * When this needs changing: read stripe-node's CHANGELOG for the release, check
 * its breaking changes against the calls this repo actually makes (checkout
 * sessions create/retrieve, billingPortal.sessions.create, subscriptions
 * retrieve, customers.retrieve, webhooks.constructEvent), then update here.
 *
 * Note the webhook endpoint's own API version is configured in the Stripe
 * dashboard and is what shapes incoming events. Changing this constant does not
 * reshape them.
 */
export const STRIPE_API_VERSION = "2026-11-18.endive";
