import Stripe from "stripe";
import { STRIPE_API_VERSION as API_VERSION } from "../netlify/lib/stripe-api-version";
import { getCurrentSiteUserFromEvent } from "../netlify/functions/_lib/auth-session";
import { hasCheckoutClaim } from "../netlify/lib/checkout-claim";
import {
  createEntitlementSession,
  entitlementSessionCookie,
  getEntitlementStore,
  isActiveEntitlement,
  upsertStripeCheckoutSessionEntitlement,
} from "../netlify/functions/_lib/entitlements";

type RequestLike = {
  blobs?: string;
  method?: string;
  headers?: Record<string, string | string[] | undefined>;
  query?: Record<string, string | string[] | undefined>;
};

type ResponseLike = {
  status: (code: number) => ResponseLike;
  json: (body: unknown) => void;
  send: (body: string) => void;
  setHeader: (name: string, value: string) => void;
};


let stripeClient: Stripe | null = null;

function isConfigured(value: string | undefined, prefix: string) {
  return Boolean(value && value.startsWith(prefix) && !/your_|placeholder/i.test(value));
}

function getStripeClient() {
  if (!stripeClient) {
    const secretKey = process.env.STRIPE_SECRET_KEY;
    if (!isConfigured(secretKey, "sk_")) {
      throw new Error("Missing STRIPE_SECRET_KEY.");
    }

    stripeClient = new Stripe(secretKey, {
      apiVersion: API_VERSION,
    });
  }

  return stripeClient;
}

function getSessionId(req: RequestLike) {
  const value = req.query?.session_id;
  return Array.isArray(value) ? value[0] : value;
}

function jsonError(res: ResponseLike, status: number, code: string, message: string) {
  res.status(status).json({ success: false, code, message });
}

export default async function handler(req: RequestLike, res: ResponseLike) {
  res.setHeader("Content-Type", "application/json");

  if (req.method !== "GET") {
    jsonError(res, 405, "method_not_allowed", "Method not allowed.");
    return;
  }

  const sessionId = getSessionId(req);
  if (!sessionId || !sessionId.startsWith("cs_")) {
    jsonError(res, 400, "missing_session_id", "Missing or invalid session_id.");
    return;
  }

  if (!isConfigured(process.env.STRIPE_SECRET_KEY, "sk_")) {
    jsonError(res, 500, "stripe_secret_missing", "Card checkout verification is not configured yet.");
    return;
  }

  try {
    const stripe = getStripeClient();
    const session = await stripe.checkout.sessions.retrieve(sessionId);
    const hasBrowserClaim = hasCheckoutClaim(req.headers, sessionId, session.metadata?.checkout_claim_hash);
    const siteUser = hasBrowserClaim
      ? null
      : await getCurrentSiteUserFromEvent({ blobs: req.blobs, headers: req.headers });
    const ownsCheckout = hasBrowserClaim
      || Boolean(siteUser && session.client_reference_id && siteUser.id === session.client_reference_id);
    if (!ownsCheckout) {
      jsonError(res, 403, "checkout_not_owned", "Checkout session does not belong to this browser or account.");
      return;
    }

    const paid =
      session.status === "complete" &&
      (session.payment_status === "paid" || session.payment_status === "no_payment_required");
    let entitlement = null;

    if (paid) {
      const store = getEntitlementStore({ blobs: req.blobs, headers: req.headers });
      if (store) {
        // A completed session is a historical receipt. For a subscription, access
        // follows the subscription's current status, so reloading an old success
        // URL cannot resurrect a cancelled or unpaid subscription.
        const subscriptionId =
          typeof session.subscription === "string" ? session.subscription : session.subscription?.id;
        const options =
          session.mode === "subscription" && subscriptionId
            ? { subscriptionStatus: (await stripe.subscriptions.retrieve(subscriptionId))?.status ?? null }
            : undefined;
        entitlement = await upsertStripeCheckoutSessionEntitlement(store, session, options);
        if (isActiveEntitlement(entitlement)) {
          const entitlementSession = await createEntitlementSession(store, entitlement);
          res.setHeader(
            "Set-Cookie",
            entitlementSessionCookie(req.headers, entitlementSession.token, entitlementSession.maxAge),
          );
        }
      }
    }

    res.status(200).json({
      paid,
      mode: session.mode,
      status: session.status,
      paymentStatus: session.payment_status,
      customerEmail: session.customer_details?.email ?? null,
      customerId: typeof session.customer === "string" ? session.customer : session.customer?.id ?? null,
      entitlement,
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Unable to verify Stripe Checkout session.";
    jsonError(res, 500, "stripe_checkout_verify_error", message);
  }
}
