import { Hono } from "hono";
import type { Env, Vars } from "../lib/util";
import { int } from "../lib/util";
import { verifyWebhook } from "../lib/stripe";
import { markOrderPaid, transferToSellers } from "../lib/orders";
import { applySubscription, refreshPayouts } from "./seller";
import { markStallPaid } from "./events";

const app = new Hono<{ Bindings: Env; Variables: Vars }>();

/**
 * Stripe webhook. Two Stripe destinations point here, each with its own signing secret:
 * - your account (STRIPE_WEBHOOK_SECRET): checkout.session.completed, checkout.session.async_payment_succeeded,
 *   customer.subscription.created/updated/deleted
 * - connected accounts (STRIPE_CONNECT_WEBHOOK_SECRET): account.updated
 */
app.post("/webhooks/stripe", async (c) => {
  const secrets = [c.env.STRIPE_WEBHOOK_SECRET, c.env.STRIPE_CONNECT_WEBHOOK_SECRET].filter((s): s is string => !!s);
  if (secrets.length === 0) return c.text("not configured", 503);
  const payload = await c.req.text();
  const signature = c.req.header("stripe-signature");
  let valid = false;
  for (const s of secrets) valid = valid || (await verifyWebhook(payload, signature, s));
  if (!valid) return c.text("bad signature", 400);
  const event = JSON.parse(payload);
  const obj = event.data?.object ?? {};

  // Each event is handled once; a failure below removes the marker so Stripe's retry is processed.
  const fresh = await c.env.DB.prepare("INSERT OR IGNORE INTO webhook_events (id) VALUES (?)").bind(event.id).run();
  if (!fresh.meta.changes) return c.text("ok");

  try {
    switch (event.type) {
      case "checkout.session.completed":
      case "checkout.session.async_payment_succeeded": {
        if (obj.mode === "payment" && obj.payment_status === "paid" && obj.metadata?.kind === "stall") {
          // A stall booking: the fee stays with the site, so there is nothing to pass on to a seller.
          const bookingId = int(obj.metadata?.booking_id);
          if (Number.isFinite(bookingId)) await markStallPaid(c.env, bookingId, obj.payment_intent, new URL(c.req.url).origin);
        } else if (obj.mode === "payment" && obj.payment_status === "paid") {
          const orderId = int(obj.metadata?.order_id ?? obj.client_reference_id);
          if (Number.isFinite(orderId)) {
            await markOrderPaid(c.env, orderId, obj.payment_intent);
            await transferToSellers(c.env, orderId, obj.payment_intent);
          }
        }
        break;
      }
      case "customer.subscription.created":
      case "customer.subscription.updated":
      case "customer.subscription.deleted": {
        const shopId = int(obj.metadata?.shop_id);
        if (Number.isFinite(shopId)) await applySubscription(c.env, shopId, event.type.endsWith("deleted") ? { ...obj, status: "canceled" } : obj);
        break;
      }
      case "account.updated": {
        const shop = await c.env.DB.prepare("SELECT id FROM shops WHERE stripe_account_id = ?").bind(obj.id).first<{ id: number }>();
        if (shop) await refreshPayouts(c.env, shop.id, obj.id);
        break;
      }
    }
  } catch (e) {
    console.error("webhook handling failed", event.type, e);
    await c.env.DB.prepare("DELETE FROM webhook_events WHERE id = ?").bind(event.id).run();
    return c.text("error", 500);
  }
  return c.text("ok");
});

export default app;
