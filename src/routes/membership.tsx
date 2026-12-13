import { Hono } from "hono";
import type { Env, Vars } from "../lib/util";
import { demoMode, fmtDate, gbp, int, setFlash, stripeReady } from "../lib/util";
import { requireShop } from "../lib/auth";
import { stripe } from "../lib/stripe";
import { PLANS, activeListings, limitText, planByKey, planOf } from "../lib/plans";
import { sellerShell } from "./seller";

/** The seller's membership page: see the plans, start one, or move between them. */

const app = new Hono<{ Bindings: Env; Variables: Vars }>();
app.use("/seller/membership", requireShop);
app.use("/seller/membership/*", requireShop);

app.get("/seller/membership", async (c) => {
  const shop = c.get("shop")!;
  const current = planOf(shop);
  const subOk = ["trialing", "active"].includes(shop.subscription_status);
  const used = await activeListings(c.env.DB, shop.id);
  const days = int(c.env.TRIAL_DAYS) || 90;
  const firstTime = !shop.stripe_subscription_id && shop.subscription_status === "none";
  const demo = demoMode(c.env);
  return sellerShell(c, "Membership", "/seller/membership",
    <>
      <h1>Membership</h1>
      {subOk ? (
        <p>
          You are on the <b>{current.name}</b> plan: {gbp(current.pence)} a month, {limitText(current).toLowerCase()}.
          {shop.subscription_status === "trialing" && shop.trial_ends_at && <> Free until {fmtDate(shop.trial_ends_at)}.</>}
          {" "}You have <b>{used}</b>{current.limit !== null && <> of {current.limit}</>} listing{used === 1 && current.limit === null ? "" : "s"} on sale.
        </p>
      ) : (
        <p>{firstTime ? `Choose a plan to open your shop. Your first ${Math.round(days / 30)} months are free on any plan, and you can cancel or change plan at any time.` : "Your membership is not active. Choose a plan to put your shop back on sale."}</p>
      )}
      <div class="plans">
        {PLANS.map((p) => {
          const isCurrent = subOk && p.key === current.key;
          const tooMany = p.limit !== null && used > p.limit;
          return (
            <div class={`plan ${isCurrent ? "current" : ""}`}>
              <h2>{p.name}</h2>
              <p class="plan-price"><b>{gbp(p.pence)}</b> a month</p>
              <p>{limitText(p)} on sale</p>
              {isCurrent ? (
                <span class="tag good">Your plan</span>
              ) : subOk ? (
                tooMany ? (
                  <small class="muted">You have {used} listings on sale. Take {used - p.limit!} off sale to move to this plan.</small>
                ) : (
                  <form method="post" action="/seller/membership/change">
                    <input type="hidden" name="plan" value={p.key} />
                    <button class="btn small ghost">{p.pence > current.pence ? "Move up" : "Move down"} to {p.name}</button>
                  </form>
                )
              ) : (
                <form method="post" action="/seller/subscription/start">
                  <input type="hidden" name="plan" value={p.key} />
                  <button class="btn small">{firstTime ? "Start free trial" : "Choose"}{demo ? " (demo)" : ""}</button>
                </form>
              )}
            </div>
          );
        })}
      </div>
      <p class="muted">Only listings that are on sale count towards your plan; drafts do not. When you change plan the new price starts straight away, and the difference for the rest of the month is added to or taken off your next bill. We take no commission on your sales.</p>
      {subOk && !demo && shop.stripe_customer_id && (
        <form method="post" action="/seller/billing"><button class="btn small ghost">Manage billing, card and cancellation</button></form>
      )}
    </>
  );
});

app.post("/seller/membership/change", async (c) => {
  const shop = c.get("shop")!;
  const f = await c.req.parseBody();
  const plan = planByKey(f.plan);
  const back = () => c.redirect("/seller/membership");
  if (!plan || plan.key === planOf(shop).key) return back();
  if (!["trialing", "active"].includes(shop.subscription_status)) return back();
  const used = await activeListings(c.env.DB, shop.id);
  if (plan.limit !== null && used > plan.limit) {
    setFlash(c, "err", `You have ${used} listings on sale and the ${plan.name} plan covers ${plan.limit}. Take ${used - plan.limit} off sale first.`);
    return back();
  }
  if (!demoMode(c.env)) {
    if (!shop.stripe_subscription_id || !stripeReady(c.env)) {
      setFlash(c, "err", "We could not change your plan. Please try again.");
      return back();
    }
    try {
      // The membership is one line on the Stripe subscription; swap its price for the new plan's.
      const sub = await stripe(c.env, "GET", `/subscriptions/${encodeURIComponent(shop.stripe_subscription_id)}`);
      const item = sub.items?.data?.[0];
      const product = typeof item?.price?.product === "string" ? item.price.product : item?.price?.product?.id;
      if (!item?.id || !product) throw new Error("subscription has no item to change");
      await stripe(c.env, "POST", `/subscriptions/${encodeURIComponent(shop.stripe_subscription_id)}`, {
        items: { 0: { id: item.id, price_data: { currency: "gbp", product, unit_amount: plan.pence, recurring: { interval: "month" } } } },
        metadata: { shop_id: shop.id, plan: plan.key },
        proration_behavior: "create_prorations",
      });
    } catch (e) {
      console.error("plan change failed", e);
      setFlash(c, "err", "We could not change your plan. Nothing has been changed; please try again.");
      return back();
    }
  }
  await c.env.DB.prepare("UPDATE shops SET plan = ? WHERE id = ?").bind(plan.key, shop.id).run();
  setFlash(c, "ok", `You are now on the ${plan.name} plan: ${gbp(plan.pence)} a month, ${limitText(plan).toLowerCase()}.`);
  return back();
});

export default app;
