import { Hono } from "hono";
import type { Env, Vars } from "../lib/util";
import { int } from "../lib/util";
import { verifyWebhook } from "../lib/stripe";
import { markOrderPaid, transferToSellers } from "../lib/orders";
import { applySubscription, refreshPayouts } from "./seller";

const app = new Hono<{ Bindings: Env; Variables: Vars }>();

/**
 * Stripe webhook. Point one endpoint here with these events:
 * checkout.session.completed, checkout.session.async_payment_succeeded,
 * customer.subscription.created/updated/deleted, and (as a Connect event) account.updated.
 */
app.post("/webhooks/stripe", async (c) => {
  const secret = c.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) return c.text("not configured", 503);
  const payload = await c.req.text();
  if (!(await verifyWebhook(payload, c.req.header("stripe-signature"), secret))) return c.text("bad signature", 400);
  const event = JSON.parse(payload);
  const obj = event.data?.object ?? {};

  // Each event is handled once; a failure below removes the marker so Stripe's retry is processed.
  const fresh = await c.env.DB.prepare("INSERT OR IGNORE INTO webhook_events (id) VALUES (?)").bind(event.id).run();
  if (!fresh.meta.changes) return c.text("ok");

  try {
    switch (event.type) {
      case "checkout.session.completed":
      case "checkout.session.async_payment_succeeded": {
        if (obj.mode === "payment" && obj.payment_status === "paid") {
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
