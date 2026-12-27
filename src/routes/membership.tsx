import { Hono } from "hono";
import type { Env, Vars } from "../lib/util";
import { demoMode, fmtDate, gbp, int } from "../lib/util";
import { requireShop } from "../lib/auth";
import { sellerShell } from "./seller";

/** The seller's membership page: one price for every shop, with unlimited listings. */

const app = new Hono<{ Bindings: Env; Variables: Vars }>();
app.use("/seller/membership", requireShop);

app.get("/seller/membership", (c) => {
  const shop = c.get("shop")!;
  const subOk = ["trialing", "active"].includes(shop.subscription_status);
  const months = Math.round((int(c.env.TRIAL_DAYS) || 90) / 30);
  const firstTime = !shop.stripe_subscription_id && shop.subscription_status === "none";
  const demo = demoMode(c.env);
  return sellerShell(c, "Membership", "/seller/membership",
    <>
      <h1>Membership</h1>
      {!subOk && <p>{firstTime ? `Start your membership to open your shop. Your first ${months} months are free, and you can cancel at any time.` : "Your membership is not active. Start it again to put your shop back on sale."}</p>}
      <div class="plan">
        <p class="plan-price"><b>{gbp(int(c.env.SHOP_FEE_PENCE))}</b> a month</p>
        <p>Your own shop page with unlimited listings. We take no commission on your sales.</p>
        {subOk ? (
          <p><span class="tag good">Active</span>{shop.subscription_status === "trialing" && shop.trial_ends_at && <> Free until {fmtDate(shop.trial_ends_at)}.</>}</p>
        ) : (
          <form method="post" action="/seller/subscription/start"><button class="btn small">{firstTime ? "Start free trial" : "Start membership"}{demo ? " (demo)" : ""}</button></form>
        )}
      </div>
      {subOk && !demo && shop.stripe_customer_id && (
        <form method="post" action="/seller/billing"><button class="btn small ghost">Manage billing, card and cancellation</button></form>
      )}
    </>
  );
});

export default app;
