import { Hono } from "hono";
import type { Child } from "hono/jsx";
import type { Ctx, Env, Shop, Vars } from "../lib/util";
import { MAX_TAGS, SOCIAL_PLATFORMS, cleanTags, listTags, socialUrl, storeTags } from "../lib/social";
import { PLANS, activeListings, limitText, planByKey, planOf } from "../lib/plans";
import { MAX_OPTIONS, MAX_VARIATIONS, parseOptions, type ListingOption } from "../lib/options";
import { demoMode, fmtDate, gbp, int, orderNo, setFlash, shopIsLive, slugify, str, stripeReady, toPence } from "../lib/util";
import { requireShop, requireUser } from "../lib/auth";
import { unreadCount } from "../lib/orders";
import { stripe, stripeV2 } from "../lib/stripe";
import { decodeCsv, parseCsv, toCsv } from "../lib/csv";
import { Field, Img, Stars, StatusTag, page } from "../views/layout";

const app = new Hono<{ Bindings: Env; Variables: Vars }>();

// ---------- Becoming a seller ----------

app.get("/sell", (c) => {
  const shop = c.get("shop");
  if (shop) return c.redirect(shop.status === "approved" ? "/seller" : "/sell/status");
  const fee = gbp(PLANS[0].pence);
  return page(
    c,
    "Sell on Cumbria Handmade",
    <div class="prose narrow">
      <h1>Sell your craft on Cumbria Handmade</h1>
      <p>A marketplace only for makers in Cumbria. No commission, no listing fees.</p>
      <ul class="ticks">
        <li><b>Free for your first 3 months</b>, then from {fee} a month. Cancel any time.</li>
        <li>{PLANS.map((p) => `${p.limit === null ? "Unlimited" : p.limit} listings for ${gbp(p.pence)}`).join(", ")} a month. Move between plans whenever you like.</li>
        <li>Your own shop page, discount codes and customer messages.</li>
        <li>Buyers pay by card; the money is paid out to your bank account.</li>
        <li>Every shop is approved by us, so buyers know it is genuinely local and handmade.</li>
      </ul>
      <p>
        <a class="btn" href={c.get("user") ? "/sell/apply" : "/register?next=/sell/apply"}>Apply to open a shop</a>{" "}
        {!c.get("user") && <a class="btn ghost" href="/login?next=/sell/apply">I already have an account</a>}
      </p>
    </div>
  );
});

const ApplyForm = ({ v, error }: { v: Record<string, string>; error?: string }) => (
  <div class="narrow">
    <h1>Apply to open a shop</h1>
    <p class="muted">We review every application, usually within a few days.</p>
    {error && <div class="flash err">{error}</div>}
    <form method="post" action="/sell/apply" class="form">
      <Field label="Shop name" name="name" value={v.name} required maxlength={60} />
      <Field label="One-line description" name="tagline" value={v.tagline} required maxlength={120} placeholder="Hand-thrown stoneware from Keswick" />
      <Field label="Where in Cumbria are you based?" name="location" value={v.location} required maxlength={60} placeholder="Keswick" />
      <Field label="Tell us what you make and how you make it" name="application" value={v.application} rows={6} required maxlength={2000} hint="Only we see this. Links to photos or social media help." />
      <label class="check">
        <input type="checkbox" name="agree" value="1" required /> I make the items I will sell myself, in Cumbria.
      </label>
      <button class="btn">Send application</button>
    </form>
  </div>
);

app.get("/sell/apply", requireUser, (c) => {
  if (c.get("shop")) return c.redirect("/sell/status");
  return page(c, "Apply to open a shop", <ApplyForm v={{}} />);
});

app.post("/sell/apply", requireUser, async (c) => {
  if (c.get("shop")) return c.redirect("/sell/status");
  const f = await c.req.parseBody();
  const v = { name: str(f.name, 60), tagline: str(f.tagline, 120), location: str(f.location, 60), application: str(f.application, 2000) };
  const fail = (error: string) => page(c, "Apply to open a shop", <ApplyForm v={v} error={error} />, { status: 400 });
  if (!v.name || !v.tagline || !v.location || v.application.length < 20) return fail("Please fill in every field and tell us a little about what you make.");
  if (f.agree !== "1") return fail("Please confirm that you make your items yourself in Cumbria.");
  let slug = slugify(v.name);
  for (let i = 2; await c.env.DB.prepare("SELECT 1 AS x FROM shops WHERE slug = ?").bind(slug).first(); i++) slug = `${slugify(v.name)}-${i}`;
  // Someone whose earlier shop was deleted still has its row (past orders point to it), so the new application takes it over.
  await c.env.DB.prepare(
    `INSERT INTO shops (user_id, name, slug, tagline, location, application) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (user_id) DO UPDATE SET name = excluded.name, slug = excluded.slug, tagline = excluded.tagline, location = excluded.location,
       application = excluded.application, status = 'pending', created_at = datetime('now') WHERE shops.slug LIKE '~%'`
  )
    .bind(c.get("user")!.id, v.name, slug, v.tagline, v.location, v.application)
    .run();
  return c.redirect("/sell/status");
});

app.get("/sell/status", requireUser, (c) => {
  const shop = c.get("shop");
  if (!shop) return c.redirect("/sell");
  if (shop.status === "approved") return c.redirect("/seller");
  const text: Record<string, [string, string]> = {
    pending: ["Your application is being reviewed", "Thank you for applying. We will review your shop soon; check back here to see the outcome."],
    rejected: ["Your application was not approved", "Sorry, we could not approve your shop this time."],
    suspended: ["Your shop is suspended", "Your shop is currently hidden from buyers. Please contact us."],
  };
  const [h, p] = text[shop.status];
  return page(c, h, <div class="narrow center"><h1>{h}</h1><p>{p}</p>{shop.admin_note && <p class="panel">Note from Cumbria Handmade: {shop.admin_note}</p>}<p><b>{shop.name}</b> <StatusTag s={shop.status} /></p></div>);
});

// ---------- Seller area ----------

app.use("/seller/*", requireShop);
app.use("/seller", requireShop);

const shell = (c: Ctx, title: string, active: string, body: Child) => sellerShell(c, title, active, body);

export async function sellerShell(c: Ctx, title: string, active: string, body: Child) {
  const shop = c.get("shop")!;
  const unread = await unreadCount(c);
  const waiting = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM reviews WHERE shop_id = ? AND reply IS NULL").bind(shop.id).first<{ n: number }>();
  const cases = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM cases WHERE shop_id = ? AND status != 'closed' AND waiting_on = 'seller'").bind(shop.id).first<{ n: number }>();
  const links = [
    ["/seller", "Dashboard"],
    ["/seller/listings", "Listings"],
    ["/seller/orders", "Orders"],
    ["/seller/reviews", waiting?.n ? `Reviews (${waiting.n})` : "Reviews"],
    ["/seller/cases", cases?.n ? `Returns & disputes (${cases.n})` : "Returns & disputes"],
    ["/seller/discounts", "Discount codes"],
    ["/seller/events", "Your events"],
    ["/messages", unread ? `Messages (${unread})` : "Messages"],
    ["/seller/design", "Shop design"],
    ["/seller/membership", "Membership"],
    ["/seller/settings", "Shop settings"],
  ];
  return page(
    c,
    title,
    <div class="dash">
      <nav class="side" aria-label="Your shop">
        <b>{shop.name}</b>
        {links.map(([href, label]) => (
          <a href={href} class={href === active ? "on" : ""}>{label}</a>
        ))}
        <a href={`/shop/${shop.slug}`}>View shop page</a>
      </nav>
      <div class="dash-main">{body}</div>
    </div>
  );
}

app.get("/seller", async (c) => {
  const shop = c.get("shop")!;
  const demo = demoMode(c.env);
  // Stripe may finish checking a seller's details after they return, so look again whenever the dashboard is opened.
  if (!demo && stripeReady(c.env) && shop.stripe_account_id && !shop.payouts_ready) {
    try {
      if (await refreshPayouts(c.env, shop.id, shop.stripe_account_id)) shop.payouts_ready = 1;
    } catch (e) {
      console.error("payout refresh failed", e);
    }
  }
  const subOk = ["trialing", "active"].includes(shop.subscription_status);
  const [stats, toPost, live] = await Promise.all([
    c.env.DB.prepare("SELECT COUNT(*) AS orders, COALESCE(SUM(total_pence), 0) AS revenue FROM shop_orders WHERE shop_id = ? AND status IN ('paid','dispatched')").bind(shop.id).first<{ orders: number; revenue: number }>(),
    c.env.DB.prepare("SELECT COUNT(*) AS n FROM shop_orders WHERE shop_id = ? AND status = 'paid'").bind(shop.id).first<{ n: number }>(),
    c.env.DB.prepare("SELECT COUNT(*) AS n FROM listings WHERE shop_id = ? AND status = 'active'").bind(shop.id).first<{ n: number }>(),
  ]);
  const plan = planOf(shop);
  const fee = gbp(plan.pence);
  return shell(
    c,
    "Seller dashboard",
    "/seller",
    <>
      <h1>Dashboard</h1>
      {shopIsLive(shop) ? (
        <div class="flash ok">Your shop is live. Buyers can see your active listings.</div>
      ) : (
        <div class="flash err">Your shop is not visible to buyers yet. Finish the steps below.</div>
      )}
      <div class="steps">
        <div class="step done"><b>1. Shop approved</b><span>Welcome aboard.</span></div>
        <div class={`step ${subOk ? "done" : ""}`}>
          <b>2. Membership <StatusTag s={shop.subscription_status} /></b>
          {subOk ? (
            <>
              <span>
                {shop.subscription_status === "trialing" && shop.trial_ends_at ? `Free until ${fmtDate(shop.trial_ends_at)}, then ${fee} a month.` : `${fee} a month.`}
              </span>
              <span>{plan.name} plan: {live?.n ?? 0}{plan.limit !== null && <> of {plan.limit}</>} listings on sale.</span>
              <a class="btn small ghost" href="/seller/membership">Change plan</a>
              {!demo && <form method="post" action="/seller/billing"><button class="btn small ghost">Manage billing</button></form>}
            </>
          ) : (
            <>
              <span>3 months free, then from {gbp(PLANS[0].pence)} a month. Cancel any time.</span>
              <a class="btn small" href="/seller/membership">Choose a plan</a>
            </>
          )}
        </div>
        <div class={`step ${shop.payouts_ready ? "done" : ""}`}>
          <b>3. Payouts {shop.payouts_ready ? <span class="tag good">ready</span> : <span class="tag warn">not set up</span>}</b>
          {shop.payouts_ready ? (
            <span>Sales are paid out to your bank account.</span>
          ) : (
            <>
              <span>Tell our payment provider where to send your money.</span>
              <form method="post" action="/seller/payouts/connect"><button class="btn small">{demo ? "Set up payouts (demo)" : shop.stripe_account_id ? "Continue payout setup" : "Set up payouts"}</button></form>
            </>
          )}
        </div>
      </div>
      <div class="stats">
        <div><b>{toPost?.n ?? 0}</b><span>orders to post</span></div>
        <div><b>{stats?.orders ?? 0}</b><span>orders in total</span></div>
        <div><b>{gbp(stats?.revenue ?? 0)}</b><span>sales in total</span></div>
        <div><b>{live?.n ?? 0}</b><span>active listings</span></div>
      </div>
      <div class="actions">
        <a class="btn" href="/seller/listings/new">Add a listing</a>
        <a class="btn ghost" href="/seller/orders">View orders</a>
        <a class="btn ghost" href="/seller/reviews">Read reviews</a>
      </div>
    </>
  );
});

// ---------- Membership (subscription) and payouts ----------

app.post("/seller/subscription/start", async (c) => {
  const shop = c.get("shop")!;
  const user = c.get("user")!;
  const days = int(c.env.TRIAL_DAYS) || 90;
  if (["trialing", "active"].includes(shop.subscription_status)) return c.redirect("/seller");
  const plan = planByKey((await c.req.parseBody()).plan) ?? planOf(shop);
  // Coming back after a lapse: the chosen plan must cover what is already on sale.
  const onSale = await activeListings(c.env.DB, shop.id);
  if (plan.limit !== null && onSale > plan.limit) {
    setFlash(c, "err", `You have ${onSale} listings on sale and the ${plan.name} plan covers ${plan.limit}. Choose a larger plan, or take some off sale first.`);
    return c.redirect("/seller/membership");
  }
  if (demoMode(c.env)) {
    await c.env.DB.prepare("UPDATE shops SET subscription_status = 'trialing', trial_ends_at = ?, plan = ? WHERE id = ?").bind(new Date(Date.now() + days * 86400_000).toISOString(), plan.key, shop.id).run();
    setFlash(c, "ok", "Free trial started (demo).");
    return c.redirect("/seller");
  }
  if (!stripeReady(c.env)) {
    setFlash(c, "err", "Payments are not set up on the site yet.");
    return c.redirect("/seller");
  }
  const origin = new URL(c.req.url).origin;
  try {
    const session = await stripe(c.env, "POST", "/checkout/sessions", {
      mode: "subscription",
      ...(shop.stripe_customer_id ? { customer: shop.stripe_customer_id } : { customer_email: user.email }),
      client_reference_id: `shop_${shop.id}`,
      success_url: `${origin}/seller/subscription/return?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin}/seller`,
      metadata: { shop_id: shop.id, plan: plan.key },
      // Only the first membership gets the free trial.
      subscription_data: { metadata: { shop_id: shop.id, plan: plan.key }, ...(shop.stripe_subscription_id ? {} : { trial_period_days: days }) },
      line_items: { 0: { quantity: 1, price_data: { currency: "gbp", unit_amount: plan.pence, recurring: { interval: "month" }, product_data: { name: `${c.env.SITE_NAME} shop membership`, description: `${plan.name} plan: ${limitText(plan).toLowerCase()}` } } } },
    });
    return c.redirect(session.url, 303);
  } catch (e) {
    console.error("subscription checkout failed", e);
    setFlash(c, "err", "We could not start the membership. Please try again.");
    return c.redirect("/seller");
  }
});

export async function applySubscription(env: Env, shopId: number, sub: any) {
  const status = ["trialing", "active", "past_due"].includes(sub.status) ? sub.status : "canceled";
  // The plan travels with the Stripe subscription, so the two cannot drift apart.
  await env.DB.prepare("UPDATE shops SET subscription_status = ?, plan = COALESCE(?, plan), stripe_subscription_id = ?, stripe_customer_id = ?, trial_ends_at = ? WHERE id = ?")
    .bind(status, planByKey(sub.metadata?.plan)?.key ?? null, sub.id, typeof sub.customer === "string" ? sub.customer : sub.customer?.id ?? null, sub.trial_end ? new Date(sub.trial_end * 1000).toISOString() : null, shopId)
    .run();
}

app.get("/seller/subscription/return", async (c) => {
  const shop = c.get("shop")!;
  const sessionId = c.req.query("session_id");
  if (sessionId && stripeReady(c.env)) {
    try {
      const s = await stripe(c.env, "GET", `/checkout/sessions/${encodeURIComponent(sessionId)}`, { expand: { 0: "subscription" } });
      if (s.client_reference_id === `shop_${shop.id}` && s.subscription) {
        await applySubscription(c.env, shop.id, s.subscription);
        setFlash(c, "ok", "Your membership has started.");
      }
    } catch (e) {
      console.error("subscription return failed", e);
    }
  }
  return c.redirect("/seller");
});

app.post("/seller/billing", async (c) => {
  const shop = c.get("shop")!;
  if (!shop.stripe_customer_id || !stripeReady(c.env)) return c.redirect("/seller");
  try {
    const portal = await stripe(c.env, "POST", "/billing_portal/sessions", { customer: shop.stripe_customer_id, return_url: `${new URL(c.req.url).origin}/seller` });
    return c.redirect(portal.url, 303);
  } catch (e) {
    console.error("billing portal failed", e);
    setFlash(c, "err", "We could not open billing. Please try again.");
    return c.redirect("/seller");
  }
});

/** Ask Stripe whether a seller's account can receive money from the site yet, and record the answer. */
export async function refreshPayouts(env: Env, shopId: number, accountId: string) {
  let ready = 0;
  try {
    const acct = await stripeV2(env, "GET", `/core/accounts/${encodeURIComponent(accountId)}?include[0]=configuration.recipient&include[1]=requirements`);
    const transfers = acct?.configuration?.recipient?.capabilities?.stripe_balance?.stripe_transfers;
    ready = transfers?.status === "active" ? 1 : 0;
    if (!ready) console.log("payouts not ready", accountId, JSON.stringify({ transfers, requirements: acct?.requirements?.summary ?? null }).slice(0, 600));
  } catch (e) {
    // Accounts created before the move to Stripe's v2 accounts API are read the old way.
    console.error("v2 account lookup failed, trying v1", e);
    const acct = await stripe(env, "GET", `/accounts/${accountId}`);
    ready = acct.capabilities?.transfers === "active" ? 1 : 0;
  }
  await env.DB.prepare("UPDATE shops SET payouts_ready = ? WHERE id = ? AND stripe_account_id = ?").bind(ready, shopId, accountId).run();
  return ready === 1;
}

app.post("/seller/payouts/connect", async (c) => {
  const shop = c.get("shop")!;
  const user = c.get("user")!;
  if (demoMode(c.env)) {
    await c.env.DB.prepare("UPDATE shops SET payouts_ready = 1 WHERE id = ?").bind(shop.id).run();
    setFlash(c, "ok", "Payouts set up (demo).");
    return c.redirect("/seller");
  }
  if (!stripeReady(c.env)) {
    setFlash(c, "err", "Payments are not set up on the site yet.");
    return c.redirect("/seller");
  }
  const origin = new URL(c.req.url).origin;
  try {
    let accountId = shop.stripe_account_id;
    if (!accountId) {
      // Stripe's v2 accounts API. The seller only receives transfers from the site ("recipient"),
      // uses Stripe's Express dashboard, and the site carries fees and losses, as with Express before.
      const acct = await stripeV2(
        c.env,
        "POST",
        "/core/accounts",
        {
          contact_email: user.email,
          display_name: shop.name,
          dashboard: "express",
          identity: { country: "gb" },
          configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } } },
          defaults: { responsibilities: { fees_collector: "application", losses_collector: "application" } },
          metadata: { shop_id: String(shop.id) },
        },
        `shop-account-${shop.id}`
      );
      accountId = acct.id as string;
      await c.env.DB.prepare("UPDATE shops SET stripe_account_id = ? WHERE id = ?").bind(accountId, shop.id).run();
    }
    const link = await stripeV2(c.env, "POST", "/core/account_links", {
      account: accountId,
      use_case: { type: "account_onboarding", account_onboarding: { refresh_url: `${origin}/seller`, return_url: `${origin}/seller/payouts/return` } },
    });
    return c.redirect(link.url, 303);
  } catch (e) {
    console.error("connect onboarding failed", e);
    setFlash(c, "err", "We could not start payout setup. Please try again.");
    return c.redirect("/seller");
  }
});

app.get("/seller/payouts/return", async (c) => {
  const shop = c.get("shop")!;
  if (shop.stripe_account_id && stripeReady(c.env)) {
    try {
      const ready = await refreshPayouts(c.env, shop.id, shop.stripe_account_id);
      setFlash(c, ready ? "ok" : "err", ready ? "Payouts are set up." : "Payout setup is not finished yet. Stripe may still be checking your details.");
    } catch (e) {
      console.error("payout refresh failed", e);
    }
  }
  return c.redirect("/seller");
});

// ---------- Listings ----------

app.get("/seller/listings", async (c) => {
  const shop = c.get("shop")!;
  const { results } = await c.env.DB.prepare(
    `SELECT l.id, l.title, l.sku, l.price_pence, l.sale_price_pence, l.stock, l.status, l.suspended,
       (SELECT r2_key FROM listing_images i WHERE i.listing_id = l.id ORDER BY position, id LIMIT 1) AS image_key
     FROM listings l WHERE l.shop_id = ? AND l.status != 'removed' ORDER BY l.id DESC`
  )
    .bind(shop.id)
    .all<any>();
  return shell(
    c,
    "Listings",
    "/seller/listings",
    <>
      {(() => { const p = planOf(c.get("shop")!); const n = results.filter((l: any) => l.status === "active").length; return <p class="muted">{n}{p.limit !== null && <> of {p.limit}</>} listing{n === 1 && p.limit === null ? "" : "s"} on sale on your {p.name} plan. <a href="/seller/membership">Change plan</a></p>; })()}
      <div class="page-head"><h1>Listings</h1><div class="inline"><a class="btn ghost" href="/seller/listings/import/etsy">Bring across from Etsy</a><a class="btn ghost" href="/seller/listings/import">Upload several at once</a><a class="btn" href="/seller/listings/new">Add a listing</a></div></div>
      {results.length === 0 && <p class="empty">You have no listings yet.</p>}
      {results.map((l) => (
        <a class="row-link" href={`/seller/listings/${l.id}`}>
          <Img k={l.image_key} alt="" cls="line-img" />
          <b class="grow">{l.title}{l.sku && <small class="muted sku"> SKU {l.sku}</small>}</b>
          <span>{l.stock} in stock</span>
          {l.suspended ? <span class="tag bad">suspended</span> : <StatusTag s={l.status} />}
          <b>{gbp(l.sale_price_pence ?? l.price_pence)}</b>
        </a>
      ))}
    </>
  );
});

const MAX_IMAGES = 6;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export function sniffImage(b: Uint8Array): { ext: string; type: string } | null {
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { ext: "jpg", type: "image/jpeg" };
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return { ext: "png", type: "image/png" };
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return { ext: "webp", type: "image/webp" };
  return null;
}

const MAX_VIDEO_BYTES = 50 * 1024 * 1024;

/** Recognise a video by its first bytes: MP4/MOV ("ftyp" box) or WebM (EBML header). */
export function sniffVideo(b: Uint8Array): { ext: string; type: string } | null {
  if (b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) {
    const brand = String.fromCharCode(b[8], b[9], b[10], b[11]);
    return brand === "qt  " ? { ext: "mov", type: "video/quicktime" } : { ext: "mp4", type: "video/mp4" };
  }
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return { ext: "webm", type: "video/webm" };
  return null;
}

async function ListingForm(c: Ctx, l: any | null, images: { id: number; r2_key: string }[], error?: string) {
  const { results: cats } = await c.env.DB.prepare("SELECT id, name FROM categories ORDER BY position").all<{ id: number; name: string }>();
  const pounds = (p: number | null | undefined) => (p ? (p / 100).toFixed(2) : "");
  const vars: any[] = l?.variations ?? [];
  const opts: ListingOption[] = l?.options ?? [];
  const varRows = [...vars, ...Array.from({ length: Math.max(0, MAX_VARIATIONS - vars.length) }, () => ({}))] as any[];
  const shownRows = Math.max(3, vars.length + 1);
  const optRows = [...opts, ...Array.from({ length: Math.max(0, MAX_OPTIONS - opts.length) }, () => ({}))] as any[];
  const VarRow = ({ st, i }: { st: any; i: number }) => (
    <div class="stall-row">
      {st.id && <input type="hidden" name={`var_id_${i}`} value={st.id} />}
      <Field label="Choice" name={`var_name_${i}`} value={st.name} maxlength={60} placeholder={i === 0 ? "Small" : i === 1 ? "Large" : ""} />
      <Field label="Price (£)" name={`var_price_${i}`} value={st.price_raw ?? pounds(st.price_pence)} maxlength={9} placeholder="Same as above" />
      <Field label="In stock" name={`var_stock_${i}`} type="number" min="0" value={st.stock} placeholder="0" />
      <Field label="SKU (optional)" name={`var_sku_${i}`} value={st.sku} maxlength={40} />
    </div>
  );
  return (
    <>
      <p><a href="/seller/listings">← All listings</a></p>
      <h1>{l?.id ? "Edit listing" : "Add a listing"}</h1>
      {!!l?.suspended && (
        <div class="flash err">
          <b>This listing has been suspended by {c.env.SITE_NAME} and is off sale.</b> Reason: {l.suspended_reason}{" "}
          You can still edit it and save it as a draft. It cannot go back on sale until we restore it, so {c.env.CONTACT_EMAIL ? <a href={"mailto:" + c.env.CONTACT_EMAIL}>email us</a> : "contact us"} once you have put things right.
        </div>
      )}
      {error && <div class="flash err">{error}</div>}
      <form method="post" action={l?.id ? `/seller/listings/${l.id}` : "/seller/listings"} enctype="multipart/form-data" class="form">
        <Field label="Title" name="title" value={l?.title} required maxlength={120} />
        <label class="field">
          <span>Category</span>
          <select name="category_id" required>
            <option value="">Choose a category</option>
            {cats.map((cat) => (
              <option value={cat.id} selected={l?.category_id === cat.id}>{cat.name}</option>
            ))}
          </select>
        </label>
        <Field label="Description" name="description" value={l?.description} rows={8} required maxlength={5000} hint="Materials, size, how it is made, care instructions." />
        <div class="cols">
          <Field label="Price (£)" name="price" value={pounds(l?.price_pence)} required placeholder="24.00" />
          <Field label="Sale price (£, optional)" name="sale_price" value={pounds(l?.sale_price_pence)} placeholder="" hint="Shown with the normal price crossed out." />
          <Field label="Number in stock" name="stock" type="number" min="0" value={l?.stock ?? 1} required />
        </div>
        <div class="cols">
          <Field label="Standard UK postage (£)" name="postage" value={l ? (l.postage_pence / 100).toFixed(2) : ""} required placeholder="3.50" hint="Enter 0 for free postage." />
          <Field label="Express UK postage (£, optional)" name="express_postage" value={l && l.express_postage_pence !== null ? (l.express_postage_pence / 100).toFixed(2) : ""} placeholder="7.50" hint="Leave empty if you do not offer it." />
        </div>
        <Field label="Postage for each extra item (£, optional)" name="postage_extra" value={l?.postage_extra_pence ? (l.postage_extra_pence / 100).toFixed(2) : ""} placeholder="0.00" hint="Added for every further item from your shop in the same order, including more of this one, by standard or express. Leave empty to charge nothing extra." />
        <Field label="Tags (optional)" name="tags" value={listTags(l?.tags).join(", ")} maxlength={400} placeholder="wool, hand-dyed, blue, gift for her" hint={`Up to ${MAX_TAGS} keywords, colours or materials, separated by commas. They help buyers find your item in search.`} />
        <Field label="Your SKU (optional)" name="sku" value={l?.sku} maxlength={40} placeholder="MUG-SPK-01" hint="Your own stock code, if you use one. Only you see it: on your listings and on each order." />
        <div class="panel">
          <h2>Variations (optional)</h2>
          <p class="muted">Use these when the item comes in different kinds that you price or stock separately, such as sizes or colours. Buyers must pick one. Leave empty if there is only one kind.</p>
          <Field label="What varies?" name="variation_label" value={l?.variation_label} maxlength={40} placeholder="Size" hint="For example Size, Colour or Scent." />
          {varRows.slice(0, shownRows).map((st, i) => <VarRow st={st} i={i} />)}
          {shownRows < MAX_VARIATIONS && (
            <details>
              <summary>Add more choices</summary>
              {varRows.slice(shownRows).map((st, i) => <VarRow st={st} i={shownRows + i} />)}
            </details>
          )}
          <small class="muted">Up to {MAX_VARIATIONS} choices. Leave a price empty to use the main price. With variations, the “Number in stock” above is worked out for you as the total, and the listing shows “From” the lowest price.</small>
        </div>
        <div class="panel">
          <h2>Custom options (optional)</h2>
          <p class="muted">Extra things to ask the buyer that do not change the price, such as a name to engrave or a ribbon colour. Their answers appear on the order.</p>
          {optRows.map((o, i) => (
            <div class="option-row">
              <Field label="Question" name={`opt_label_${i}`} value={o.label} maxlength={40} placeholder={i === 0 ? "Name to engrave" : ""} />
              <label class="field">
                <span>Buyer answers by</span>
                <select name={`opt_kind_${i}`}>
                  <option value="text" selected={o.kind !== "choice"}>Typing their own text</option>
                  <option value="choice" selected={o.kind === "choice"}>Picking from your list</option>
                </select>
              </label>
              <Field label="Your list (for picking)" name={`opt_choices_${i}`} value={(o.choices ?? []).join(", ")} maxlength={400} placeholder="Red, Green, Blue" hint="Separate with commas." />
              <label class="check"><input type="checkbox" name={`opt_required_${i}`} value="1" checked={!!o.required} /> Buyer must answer</label>
            </div>
          ))}
          <small class="muted">Up to {MAX_OPTIONS} questions. Leave a question empty to leave it out.</small>
        </div>
        {images.length > 0 && (
          <div class="field">
            <span>Current photos (tick to remove)</span>
            <div class="thumbs edit">
              {images.map((im) => (
                <label>
                  <img src={`/img/${im.r2_key}`} alt="" />
                  <input type="checkbox" name="remove_image" value={im.id} /> Remove
                </label>
              ))}
            </div>
          </div>
        )}
        <label class="field">
          <span>Add photos</span>
          <input type="file" name="images" accept="image/jpeg,image/png,image/webp" multiple />
          <small>Up to {MAX_IMAGES} photos per listing. JPEG, PNG or WebP, 5 MB each at most.</small>
        </label>
        {l?.video_key && (
          <div class="field">
            <span>Current video</span>
            <video class="video-edit" src={`/img/${l.video_key}`} controls preload="metadata" playsinline></video>
            <label class="check"><input type="checkbox" name="remove_video" value="1" /> Remove video</label>
          </div>
        )}
        <label class="field">
          <span>{l?.video_key ? "Replace video" : "Add a video (optional)"}</span>
          <input type="file" name="video" accept="video/mp4,video/webm,video/quicktime" />
          <small>One short video per listing, for example the item being made or turned in the hand. It is shown last, after your photos. MP4 works best; WebM and MOV are accepted. 50 MB at most.</small>
        </label>
        <label class="field">
          <span>Status</span>
          <select name="status">
            <option value="active" selected={!l || l.status === "active"}>Active: on sale</option>
            <option value="draft" selected={l?.status === "draft"}>Draft: hidden from buyers</option>
          </select>
        </label>
        <div class="actions">
          <button class="btn">{l?.id ? "Save changes" : "Create listing"}</button>
          {l?.id && <a class="btn ghost" href={`/item/${l.id}`}>View item page</a>}
        </div>
      </form>
      {l?.id && (
        <form method="post" action={`/seller/listings/${l.id}/delete`} class="danger-zone">
          <button class="link danger">Delete this listing</button>
        </form>
      )}
    </>
  );
}

async function saveListing(c: Ctx, id: number | null) {
  const shop = c.get("shop")!;
  const db = c.env.DB;
  const f = await c.req.parseBody({ all: true });
  const one = (v: unknown) => (Array.isArray(v) ? v[0] : v);
  const existing = id ? await db.prepare("SELECT * FROM listings WHERE id = ? AND shop_id = ? AND status != 'removed'").bind(id, shop.id).first<any>() : null;
  if (id && !existing) return c.notFound();
  const saleRaw = str(one(f.sale_price), 12);
  const expressRaw = str(one(f.express_postage), 12);
  const v = {
    id,
    title: str(one(f.title), 120),
    description: str(one(f.description), 5000),
    category_id: int(one(f.category_id)),
    price_pence: toPence(one(f.price)),
    sale_price_pence: saleRaw ? toPence(saleRaw) : null,
    postage_pence: toPence(one(f.postage)),
    express_postage_pence: expressRaw ? toPence(expressRaw) : null,
    stock: int(one(f.stock)),
    sku: str(one(f.sku), 40),
    postage_extra_pence: str(one(f.postage_extra), 12) ? toPence(one(f.postage_extra)) : 0,
    tags: str(one(f.tags), 400),
    status: one(f.status) === "draft" ? "draft" : "active",
  };
  const images = id ? (await db.prepare("SELECT id, r2_key FROM listing_images WHERE listing_id = ? ORDER BY position, id").bind(id).all<{ id: number; r2_key: string }>()).results : [];
  const curVars = id ? (await db.prepare("SELECT id FROM listing_variations WHERE listing_id = ?").bind(id).all<{ id: number }>()).results : [];
  const variationLabel = str(one(f.variation_label), 40);
  const vars: { id: number | null; name: string; price_pence: number | null; price_raw: string; stock: number; sku: string }[] = [];
  for (let i = 0; i < MAX_VARIATIONS; i++) {
    const name = str(one(f[`var_name_${i}`]), 60);
    if (!name) continue;
    const vid = int(one(f[`var_id_${i}`]));
    const priceRaw = str(one(f[`var_price_${i}`]), 12);
    vars.push({ id: curVars.some((x) => x.id === vid) ? vid : null, name, price_raw: priceRaw, price_pence: priceRaw ? toPence(priceRaw) : v.price_pence, stock: int(one(f[`var_stock_${i}`])), sku: str(one(f[`var_sku_${i}`]), 40) });
  }
  const opts: ListingOption[] = [];
  for (let i = 0; i < MAX_OPTIONS; i++) {
    const label = str(one(f[`opt_label_${i}`]), 40);
    if (!label) continue;
    const kind = one(f[`opt_kind_${i}`]) === "choice" ? "choice" : "text";
    const choices = kind === "choice" ? [...new Set(str(one(f[`opt_choices_${i}`]), 400).split(",").map((s) => s.trim().slice(0, 60)).filter(Boolean))].slice(0, 20) : [];
    opts.push({ label, kind, choices, required: one(f[`opt_required_${i}`]) === "1" });
  }
  const fail = async (error: string) => shell(c, "Listing", "/seller/listings", await ListingForm(c, { ...v, price_pence: v.price_pence ?? 0, postage_pence: v.postage_pence ?? 0, video_key: existing?.video_key ?? null, variation_label: variationLabel, variations: vars, options: opts }, images, error));

  if (!v.title || !v.description) return fail("Please give your listing a title and a description.");
  if (!Number.isFinite(v.category_id) || !(await db.prepare("SELECT 1 AS x FROM categories WHERE id = ?").bind(v.category_id).first())) return fail("Please choose a category.");
  if (!v.price_pence || v.price_pence < 50) return fail("Please enter a price of at least £0.50, for example 24.00.");
  if (saleRaw && (!v.sale_price_pence || v.sale_price_pence < 50 || v.sale_price_pence >= v.price_pence)) return fail("The sale price must be lower than the normal price.");
  if (v.postage_pence === null) return fail("Please enter the postage price, or 0 for free postage.");
  if (expressRaw && (v.express_postage_pence === null || v.express_postage_pence < v.postage_pence)) return fail("Express postage should be a price no lower than standard postage, or left empty if you do not offer it.");
  if (!(v.stock >= 0 && v.stock <= 9999)) return fail("Please enter how many you have in stock.");
  if (v.status === "active" && existing?.suspended) return fail(`This listing has been suspended by ${c.env.SITE_NAME}, so it cannot go on sale. You can save it as a draft. Please contact us once you have put things right.`);
  if (v.status === "active" && existing?.status !== "active") {
    const plan = planOf(shop);
    const onSale = await activeListings(db, shop.id);
    if (plan.limit !== null && onSale >= plan.limit)
      return fail(`Your ${plan.name} plan covers ${plan.limit} listings on sale and you already have ${onSale}. Save this one as a draft, take another listing off sale, or move up a plan on the Membership page.`);
  }
  if (v.postage_extra_pence === null || v.postage_extra_pence > (v.postage_pence ?? 0)) return fail("The postage for each extra item should be a price no higher than the standard postage, or left empty.");
  const tags = cleanTags(v.tags);
  if (tags.length > MAX_TAGS) return fail(`A listing can have up to ${MAX_TAGS} tags. You have entered ${tags.length}.`);
  if (vars.length) {
    if (vars.length < 2) return fail("Add at least two choices to use variations, or clear the variations section.");
    if (!variationLabel) return fail("Please say what varies between the choices, for example Size.");
    if (saleRaw) return fail("A sale price cannot be used together with variations. Clear the sale price, or lower the variation prices instead.");
    if (new Set(vars.map((x) => x.name.toLowerCase())).size !== vars.length) return fail("Each variation choice needs a different name.");
    for (const x of vars) {
      if (!x.price_pence || x.price_pence < 50) return fail(`Please enter a price of at least £0.50 for “${x.name}”, or leave it empty to use the main price.`);
      if (!(x.stock >= 0 && x.stock <= 9999)) return fail(`Please enter how many “${x.name}” you have in stock.`);
    }
  }
  for (const o of opts) {
    if (o.kind === "choice" && o.choices.length < 2) return fail(`Please list at least two things to pick from for “${o.label}”, separated by commas.`);
  }
  const labels = [...(vars.length ? [variationLabel] : []), ...opts.map((o) => o.label)].map((s) => s.toLowerCase());
  if (new Set(labels).size !== labels.length) return fail("Each variation and custom option needs a different name.");
  const priceVaries = vars.length > 0 && new Set(vars.map((x) => x.price_pence)).size > 1 ? 1 : 0;
  if (vars.length) {
    // The listing itself carries the lowest price and the total stock, for search results and cards.
    v.price_pence = Math.min(...vars.map((x) => x.price_pence!));
    v.stock = vars.reduce((n, x) => n + x.stock, 0);
  }

  const removeIds = new Set((Array.isArray(f.remove_image) ? f.remove_image : f.remove_image ? [f.remove_image] : []).map((x) => int(x)));
  const keep = images.filter((im) => !removeIds.has(im.id));
  const files = (Array.isArray(f.images) ? f.images : f.images ? [f.images] : []).filter((x): x is File => x instanceof File && x.size > 0);
  if (keep.length + files.length > MAX_IMAGES) return fail(`A listing can have up to ${MAX_IMAGES} photos.`);
  const uploads: { key: string; type: string; data: ArrayBuffer }[] = [];
  for (const file of files) {
    if (file.size > MAX_IMAGE_BYTES) return fail(`“${file.name}” is larger than 5 MB.`);
    const data = await file.arrayBuffer();
    const kind = sniffImage(new Uint8Array(data.slice(0, 12)));
    if (!kind) return fail(`“${file.name}” is not a JPEG, PNG or WebP image.`);
    uploads.push({ key: `listings/${shop.id}/${crypto.randomUUID()}.${kind.ext}`, type: kind.type, data });
  }

  const videoFile = one(f.video);
  let video: { key: string; type: string; file: File } | null = null;
  if (videoFile instanceof File && videoFile.size > 0) {
    if (videoFile.size > MAX_VIDEO_BYTES) return fail("Your video is larger than 50 MB. Try a shorter clip or a lower quality setting.");
    const kind = sniffVideo(new Uint8Array(await videoFile.slice(0, 12).arrayBuffer()));
    if (!kind) return fail("Your video is not an MP4, WebM or MOV file.");
    video = { key: `listings/${shop.id}/video-${crypto.randomUUID()}.${kind.ext}`, type: kind.type, file: videoFile };
  }

  let listingId = id;
  if (listingId) {
    await db.prepare("UPDATE listings SET title = ?, description = ?, category_id = ?, price_pence = ?, sale_price_pence = ?, postage_pence = ?, stock = ?, status = ? WHERE id = ?")
      .bind(v.title, v.description, v.category_id, v.price_pence, v.sale_price_pence, v.postage_pence, v.stock, v.status, listingId)
      .run();
  } else {
    const res = await db.prepare("INSERT INTO listings (shop_id, title, description, category_id, price_pence, sale_price_pence, postage_pence, stock, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(shop.id, v.title, v.description, v.category_id, v.price_pence, v.sale_price_pence, v.postage_pence, v.stock, v.status)
      .run();
    listingId = res.meta.last_row_id as number;
  }
  await db.prepare("UPDATE listings SET variation_label = ?, price_varies = ?, options_json = ?, sku = ?, tags = ?, postage_extra_pence = ?, express_postage_pence = ? WHERE id = ?").bind(vars.length ? variationLabel : "", priceVaries, opts.length ? JSON.stringify(opts) : "", v.sku, storeTags(tags), v.postage_extra_pence, v.express_postage_pence, listingId).run();
  const keptVarIds = vars.map((x) => x.id).filter((x): x is number => x !== null);
  for (const old of curVars) if (!keptVarIds.includes(old.id)) await db.prepare("DELETE FROM listing_variations WHERE id = ? AND listing_id = ?").bind(old.id, listingId).run();
  for (let i = 0; i < vars.length; i++) {
    const x = vars[i];
    if (x.id) await db.prepare("UPDATE listing_variations SET name = ?, price_pence = ?, stock = ?, sku = ?, position = ? WHERE id = ? AND listing_id = ?").bind(x.name, x.price_pence, x.stock, x.sku, i, x.id, listingId).run();
    else await db.prepare("INSERT INTO listing_variations (listing_id, name, price_pence, stock, sku, position) VALUES (?, ?, ?, ?, ?, ?)").bind(listingId, x.name, x.price_pence, x.stock, x.sku, i).run();
  }
  for (const im of images.filter((x) => removeIds.has(x.id))) {
    await db.prepare("DELETE FROM listing_images WHERE id = ? AND listing_id = ?").bind(im.id, listingId).run();
    await c.env.IMAGES.delete(im.r2_key);
  }
  let pos = keep.length;
  for (const u of uploads) {
    await c.env.IMAGES.put(u.key, u.data, { httpMetadata: { contentType: u.type } });
    await db.prepare("INSERT INTO listing_images (listing_id, r2_key, position) VALUES (?, ?, ?)").bind(listingId, u.key, pos++).run();
  }
  const oldVideo: string | null = existing?.video_key ?? null;
  if (video) {
    await c.env.IMAGES.put(video.key, video.file, { httpMetadata: { contentType: video.type } });
    await db.prepare("UPDATE listings SET video_key = ? WHERE id = ?").bind(video.key, listingId).run();
    if (oldVideo) await c.env.IMAGES.delete(oldVideo);
  } else if (one(f.remove_video) === "1" && oldVideo) {
    await db.prepare("UPDATE listings SET video_key = NULL WHERE id = ?").bind(listingId).run();
    await c.env.IMAGES.delete(oldVideo);
  }
  setFlash(c, "ok", id ? "Listing saved." : "Listing created.");
  return c.redirect(`/seller/listings/${listingId}`);
}

// ---------- Bulk upload from a spreadsheet ----------

const IMPORT_COLUMNS = ["title", "category", "description", "price", "sale_price", "postage", "stock", "status", "sku", "express_postage"] as const;
const IMPORT_MAX_ROWS = 200;
const EXAMPLE_PREFIX = "EXAMPLE:";

type ImportRow = { line: number; title: string; category_id: number; description: string; price_pence: number; sale_price_pence: number | null; postage_pence: number; stock: number; status: "draft" | "active"; sku: string; express_postage_pence: number | null };

app.get("/seller/listings/import/template.csv", async (c) => {
  const csv = toCsv([
    [...IMPORT_COLUMNS],
    [`${EXAMPLE_PREFIX} Speckled stoneware mug`, "Ceramics & Pottery", "A hand-thrown mug with a speckled oatmeal glaze. Holds 300ml. Dishwasher safe.", "24.00", "", "3.95", 5, "draft", "MUG-SPK-01", "7.50"],
    [`${EXAMPLE_PREFIX} Herdwick wool scarf`, "Textiles & Wool", "Hand-woven from undyed Herdwick wool. 180cm x 25cm.", "45.00", "38.00", "0", 2, "active", "", ""],
  ]);
  return c.body(csv, 200, { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="cumbria-handmade-listings-template.csv"' });
});

async function ImportPage(c: Ctx, result?: { errors: string[]; fileName?: string }) {
  const { results: cats } = await c.env.DB.prepare("SELECT name FROM categories ORDER BY position").all<{ name: string }>();
  return (
    <>
      <p><a href="/seller/listings">← All listings</a></p>
      <h1>Upload several listings at once</h1>
      <p class="muted">Moving from Etsy? <a href="/seller/listings/import/etsy">Bring your Etsy listings across</a> instead, photos included.</p>
      <ol class="ticks">
        <li><a href="/seller/listings/import/template.csv">Download the template</a> and open it in Excel, Numbers or Google Sheets.</li>
        <li>Fill in one row per item. Leave the heading row as it is. Rows starting “{EXAMPLE_PREFIX}” are ignored, so you can leave or delete them.</li>
        <li>Save it as a CSV file and upload it below.</li>
        <li>Add photos to each new listing afterwards from your Listings page.</li>
      </ol>
      {result && result.errors.length > 0 && (
        <div class="flash err">
          <b>Nothing was uploaded.</b> Please fix {result.errors.length === 1 ? "this problem" : `these ${result.errors.length} problems`}{result.fileName ? ` in ${result.fileName}` : ""} and upload the file again:
          <ul>{result.errors.slice(0, 30).map((e) => <li>{e}</li>)}</ul>
          {result.errors.length > 30 && <p>…and {result.errors.length - 30} more.</p>}
        </div>
      )}
      <form method="post" action="/seller/listings/import" enctype="multipart/form-data" class="form panel">
        <label class="field">
          <span>Your completed CSV file</span>
          <input type="file" name="file" accept=".csv,text/csv" required />
          <small>Up to {IMPORT_MAX_ROWS} listings per file.</small>
        </label>
        <button class="btn">Upload listings</button>
      </form>
      <h2>What goes in each column</h2>
      <div class="table-wrap">
        <table class="table">
          <thead><tr><th>Column</th><th>What to enter</th><th>Example</th></tr></thead>
          <tbody>
            <tr><td>title</td><td>Name of the item, up to 120 characters</td><td>Speckled stoneware mug</td></tr>
            <tr><td>category</td><td>One of: {cats.map((x) => x.name).join(", ")}</td><td>{cats[0]?.name}</td></tr>
            <tr><td>description</td><td>Materials, size, how it is made, care instructions</td><td>A hand-thrown mug…</td></tr>
            <tr><td>price</td><td>Price in pounds</td><td>24.00</td></tr>
            <tr><td>sale_price</td><td>Optional. A lower price to show as a sale</td><td>20.00</td></tr>
            <tr><td>postage</td><td>Standard UK postage in pounds. 0 for free postage</td><td>3.95</td></tr>
            <tr><td>stock</td><td>How many you have</td><td>5</td></tr>
            <tr><td>sku</td><td>Optional. Your own stock code</td><td>MUG-SPK-01</td></tr>
            <tr><td>express_postage</td><td>Optional. Express UK postage in pounds. Blank if you do not offer it</td><td>7.50</td></tr>
            <tr><td>status</td><td><b>draft</b> (hidden until you are ready) or <b>active</b> (on sale straight away). Blank means draft</td><td>draft</td></tr>
          </tbody>
        </table>
      </div>
    </>
  );
}

app.get("/seller/listings/import", async (c) => shell(c, "Upload listings", "/seller/listings", await ImportPage(c)));

app.post("/seller/listings/import", async (c) => {
  const shop = c.get("shop")!;
  const db = c.env.DB;
  const file = (await c.req.parseBody()).file;
  const fail = async (errors: string[], fileName?: string) => shell(c, "Upload listings", "/seller/listings", await ImportPage(c, { errors, fileName }));
  if (!(file instanceof File) || file.size === 0) return fail(["Please choose your completed CSV file."]);
  if (file.size > 1024 * 1024) return fail(["That file is larger than 1 MB. Split it into smaller files."], file.name);
  if (/\.(xlsx?|numbers|ods)$/i.test(file.name)) return fail(["That is a spreadsheet file, not a CSV. In your spreadsheet program choose “Save as” or “Download as” and pick CSV, then upload that file."], file.name);

  const rows = parseCsv(decodeCsv(await file.arrayBuffer()));
  if (rows.length === 0) return fail(["The file is empty."], file.name);
  const header = rows[0].map((h) => h.trim().toLowerCase().replace(/\s+/g, "_"));
  const col = Object.fromEntries(IMPORT_COLUMNS.map((name) => [name, header.indexOf(name)])) as Record<(typeof IMPORT_COLUMNS)[number], number>;
  const missing = IMPORT_COLUMNS.filter((name) => col[name] < 0 && !["sale_price", "status", "sku", "express_postage"].includes(name));
  if (missing.length) return fail([`The heading row is missing: ${missing.join(", ")}. Download the template again and copy your rows into it.`], file.name);

  const { results: cats } = await db.prepare("SELECT id, slug, name FROM categories").all<{ id: number; slug: string; name: string }>();
  const norm = (s: string) => s.toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]+/g, " ").trim();
  const catByKey = new Map<string, number>();
  for (const cat of cats) {
    catByKey.set(norm(cat.name), cat.id);
    catByKey.set(norm(cat.slug), cat.id);
    catByKey.set(norm(cat.name.split("&")[0]), cat.id);
  }

  const errors: string[] = [];
  const good: ImportRow[] = [];
  rows.slice(1).forEach((r, i) => {
    const line = i + 2; // spreadsheet row number, counting the heading as row 1
    const get = (name: (typeof IMPORT_COLUMNS)[number]) => (col[name] >= 0 ? (r[col[name]] ?? "").trim() : "");
    const title = get("title");
    if (title.toUpperCase().startsWith(EXAMPLE_PREFIX)) return;
    const err = (msg: string) => errors.push(`Row ${line}${title ? ` (${title.slice(0, 40)})` : ""}: ${msg}`);
    const before = errors.length;
    if (!title) err("the title is empty.");
    else if (title.length > 120) err("the title is longer than 120 characters.");
    const description = get("description");
    if (!description) err("the description is empty.");
    else if (description.length > 5000) err("the description is longer than 5,000 characters.");
    const category_id = catByKey.get(norm(get("category")));
    if (!category_id) err(`“${get("category")}” is not one of our categories.`);
    const price = toPence(get("price"));
    if (!price || price < 50) err(`the price “${get("price")}” should be an amount of at least 0.50, such as 24.00.`);
    const saleRaw = get("sale_price");
    const sale = saleRaw ? toPence(saleRaw) : null;
    if (saleRaw && (!sale || sale < 50 || (price !== null && sale >= price))) err(`the sale price “${saleRaw}” should be lower than the price.`);
    const postage = toPence(get("postage") || "0");
    if (postage === null) err(`the postage “${get("postage")}” should be an amount such as 3.95, or 0 for free postage.`);
    const expressRaw = get("express_postage");
    const express = expressRaw ? toPence(expressRaw) : null;
    if (expressRaw && (express === null || (postage !== null && express < postage))) err(`the express postage “${expressRaw}” should be an amount no lower than the postage, or blank if you do not offer it.`);
    const stockRaw = get("stock");
    const stock = /^\d{1,4}$/.test(stockRaw) ? parseInt(stockRaw, 10) : NaN;
    if (Number.isNaN(stock)) err(`the stock “${stockRaw}” should be a whole number.`);
    const statusRaw = get("status").toLowerCase();
    if (statusRaw && statusRaw !== "draft" && statusRaw !== "active") err(`the status “${get("status")}” should be draft or active.`);
    if (errors.length === before)
      good.push({ line, title, category_id: category_id!, description, price_pence: price!, sale_price_pence: sale, postage_pence: postage!, stock, status: statusRaw === "active" ? "active" : "draft", sku: get("sku").slice(0, 40), express_postage_pence: express });
  });

  if (good.length + errors.length === 0) return fail(["There are no listings in the file yet. Add a row for each item under the heading row."], file.name);
  if (good.length > IMPORT_MAX_ROWS) return fail([`The file has ${good.length} listings. Please upload at most ${IMPORT_MAX_ROWS} at a time.`], file.name);
  if (errors.length) return fail(errors, file.name);
  const importPlan = planOf(shop);
  const importActive = good.filter((g) => g.status === "active").length;
  if (importPlan.limit !== null && importActive > 0) {
    const onSale = await activeListings(db, shop.id);
    if (onSale + importActive > importPlan.limit)
      return fail([`Your ${importPlan.name} plan covers ${importPlan.limit} listings on sale. You have ${onSale} and this file would add ${importActive} more. Mark some rows as draft, or move up a plan on the Membership page.`], file.name);
  }

  // All rows are valid: create them together, so a failure part-way cannot leave half a file uploaded.
  await db.batch(
    good.map((g) =>
      db.prepare("INSERT INTO listings (shop_id, title, description, category_id, price_pence, sale_price_pence, postage_pence, stock, status, sku, express_postage_pence) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .bind(shop.id, g.title, g.description, g.category_id, g.price_pence, g.sale_price_pence, g.postage_pence, g.stock, g.status, g.sku, g.express_postage_pence)
    )
  );
  const drafts = good.filter((g) => g.status === "draft").length;
  setFlash(c, "ok", `${good.length} listing${good.length === 1 ? "" : "s"} uploaded${drafts ? ` (${drafts} as draft${drafts === 1 ? "" : "s"})` : ""}. Open each one to add photos.`);
  return c.redirect("/seller/listings");
});

// ---------- Bring listings across from Etsy ----------

const ETSY_MAX_ROWS = 300;
const ETSY_PHOTO_STEP = 5;

/** Etsy's file writes some characters as HTML entities. */
const decodeEntities = (s: string) =>
  s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Math.min(+n, 0x10ffff)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(Math.min(parseInt(n, 16), 0x10ffff)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

/** Only photos held on Etsy's own image servers are copied. */
function etsyPhotoUrl(raw: string): string | null {
  try {
    const u = new URL(raw.trim());
    return u.protocol === "https:" && !u.port && !u.username && (u.hostname === "etsystatic.com" || u.hostname.endsWith(".etsystatic.com")) ? u.toString() : null;
  } catch {
    return null;
  }
}

async function EtsyPage(c: Ctx, result?: { errors: string[]; fileName?: string }, v?: { category_id?: number; postage?: string; status?: string; photos?: boolean }) {
  const { results: cats } = await c.env.DB.prepare("SELECT id, name FROM categories ORDER BY position, id").all<{ id: number; name: string }>();
  return (
    <>
      <p><a href="/seller/listings">← All listings</a></p>
      <h1>Bring your listings across from Etsy</h1>
      <p>Etsy lets you download a file of everything you have for sale. Upload that file here and we will create a listing for each item, with its title, description, price, stock, tags, options and photos.</p>
      <h2>Get your file from Etsy</h2>
      <ol class="ticks">
        <li>Sign in to Etsy on a computer and open <b>Shop Manager</b>.</li>
        <li>Choose <b>Settings</b>, then <b>Options</b>, then the <b>Download Data</b> tab.</li>
        <li>Under <b>Currently for Sale Listings</b>, press <b>Download CSV</b>. The file is usually called EtsyListingsDownload.csv.</li>
        <li>Upload that file below, just as it is. There is no need to open or change it.</li>
      </ol>
      {result && result.errors.length > 0 && (
        <div class="flash err">
          <b>Nothing was brought across.</b>
          <ul>{result.errors.map((e) => <li>{e}</li>)}</ul>
        </div>
      )}
      <form method="post" action="/seller/listings/import/etsy" enctype="multipart/form-data" class="form panel">
        <label class="field">
          <span>Your Etsy listings file</span>
          <input type="file" name="file" accept=".csv,text/csv" required />
          <small>Up to {ETSY_MAX_ROWS} listings at a time. Items you already have here with the same title are left alone, so it is safe to upload the same file again.</small>
        </label>
        <label class="field">
          <span>Category for these items</span>
          <select name="category_id" required>
            <option value="">Choose a category</option>
            {cats.map((x) => <option value={x.id} selected={v?.category_id === x.id}>{x.name}</option>)}
          </select>
          <small>Etsy's file does not say which category each item is in. Pick the one that fits most of them; you can change any item afterwards.</small>
        </label>
        <label class="field">
          <span>UK postage for each item (£)</span>
          <input type="text" name="postage" inputmode="decimal" value={v?.postage ?? ""} placeholder="3.95" required />
          <small>Etsy's file does not include postage. Enter 0 for free postage. You can change any item afterwards.</small>
        </label>
        <fieldset class="field">
          <legend>When they arrive</legend>
          <label class="check"><input type="radio" name="status" value="draft" checked={v?.status !== "active"} /> Save them as drafts so I can check each one first (recommended)</label>
          <label class="check"><input type="radio" name="status" value="active" checked={v?.status === "active"} /> Put them on sale straight away</label>
        </fieldset>
        <label class="check"><input type="checkbox" name="photos" value="1" checked={v ? !!v.photos : true} /> Copy my photos across from Etsy</label>
        <label class="check"><input type="checkbox" name="mine" value="1" required /> These are my own listings, and the photos and wording are mine to use.</label>
        <button class="btn">Bring my listings across</button>
      </form>
      <h2>What comes across</h2>
      <ul>
        <li><b>Title, description, price, stock, tags and SKU.</b> Materials are added to the end of the description.</li>
        <li><b>Variations</b> such as size or colour arrive as options for the buyer to pick from. If your sizes have different prices or their own stock, open the listing and set them up under Variations.</li>
        <li><b>Photos</b> are copied a few at a time after the upload. Keep the page open until it says it has finished.</li>
        <li><b>Not included:</b> categories, postage, reviews, sales history and videos, because Etsy's file does not contain them.</li>
      </ul>
    </>
  );
}

app.get("/seller/listings/import/etsy", async (c) => shell(c, "Bring listings from Etsy", "/seller/listings", await EtsyPage(c)));

app.post("/seller/listings/import/etsy", async (c) => {
  const shop = c.get("shop")!;
  const db = c.env.DB;
  const f = await c.req.parseBody();
  const file = f.file;
  const wantPhotos = f.photos === "1";
  const wantActive = f.status === "active";
  const kept = { category_id: int(f.category_id), postage: str(f.postage, 12), status: wantActive ? "active" : "draft", photos: wantPhotos };
  const fail = async (errors: string[], fileName?: string) => shell(c, "Bring listings from Etsy", "/seller/listings", await EtsyPage(c, { errors, fileName }, kept));
  if (!(file instanceof File) || file.size === 0) return fail(["Please choose the file you downloaded from Etsy."]);
  if (file.size > 5 * 1024 * 1024) return fail(["That file is larger than 5 MB, which is bigger than an Etsy listings file should be."]);
  if (/\.(xlsx?|numbers|ods)$/i.test(file.name)) return fail(["That is a spreadsheet file. Please upload the CSV file exactly as Etsy gave it to you."]);
  if (f.mine !== "1") return fail(["Please tick the box to confirm these are your own listings."]);
  if (!Number.isFinite(kept.category_id) || !(await db.prepare("SELECT 1 AS x FROM categories WHERE id = ?").bind(kept.category_id).first())) return fail(["Please choose a category."]);
  const postage = toPence(kept.postage);
  if (postage === null) return fail(["Please enter the postage as an amount such as 3.95, or 0 for free postage."]);

  const rows = parseCsv(decodeCsv(await file.arrayBuffer()));
  const header = (rows[0] ?? []).map((h) => h.trim().toUpperCase().replace(/[\s_]+/g, " "));
  const at = (name: string) => header.indexOf(name);
  if (at("TITLE") < 0 || at("PRICE") < 0)
    return fail(["That does not look like Etsy's listings file. It should have headings such as TITLE, DESCRIPTION and PRICE. Follow the steps above to download it again from Etsy."]);

  const existing = new Set(
    (await db.prepare("SELECT lower(title) AS t FROM listings WHERE shop_id = ? AND status != 'removed'").bind(shop.id).all<{ t: string }>()).results.map((x) => x.t)
  );
  type EtsyRow = { title: string; description: string; price_pence: number; stock: number; sku: string; tags: string; options: ListingOption[]; photos: string[] };
  const good: EtsyRow[] = [];
  let already = 0, badPrice = 0, leftForLater = 0, foreign = "";
  for (const r of rows.slice(1)) {
    const get = (name: string) => (at(name) >= 0 ? decodeEntities(r[at(name)] ?? "").trim() : "");
    const title = get("TITLE").replace(/\s+/g, " ").slice(0, 120).trim();
    if (!title) continue;
    if (existing.has(title.toLowerCase())) { already++; continue; }
    const price = toPence(get("PRICE"));
    if (!price || price < 50) { badPrice++; continue; }
    if (good.length >= ETSY_MAX_ROWS) { leftForLater++; continue; }
    existing.add(title.toLowerCase());
    const currency = get("CURRENCY CODE").toUpperCase();
    if (currency && currency !== "GBP") foreign = currency;
    let description = get("DESCRIPTION").replace(/\r\n?/g, "\n") || title;
    const materials = get("MATERIALS").split(",").map((s) => s.replace(/_/g, " ").trim()).filter(Boolean).join(", ");
    if (materials && description.length + materials.length + 13 <= 5000) description += "\n\nMaterials: " + materials;
    const options: ListingOption[] = [];
    for (const n of [1, 2]) {
      const label = (get("VARIATION " + n + " NAME") || get("VARIATION " + n + " TYPE")).replace(/_/g, " ").slice(0, 40).trim();
      const choices = [...new Set(get("VARIATION " + n + " VALUES").split(",").map((s) => s.trim().slice(0, 60)).filter(Boolean))].slice(0, 20);
      if (label && choices.length >= 2 && !options.some((o) => o.label.toLowerCase() === label.toLowerCase())) options.push({ label, kind: "choice", choices, required: true });
    }
    const photos: string[] = [];
    if (wantPhotos)
      for (let i = 1; i <= 10 && photos.length < MAX_IMAGES; i++) {
        const u = etsyPhotoUrl(get("IMAGE" + i) || get("IMAGE " + i));
        if (u && !photos.includes(u)) photos.push(u);
      }
    const stockRaw = parseInt(get("QUANTITY"), 10);
    good.push({
      title,
      description: description.slice(0, 5000),
      price_pence: price,
      stock: Number.isFinite(stockRaw) ? Math.max(0, Math.min(9999, stockRaw)) : 1,
      sku: (get("SKU").split(",")[0] ?? "").trim().slice(0, 40),
      tags: storeTags(cleanTags(get("TAGS").replace(/_/g, " ")).slice(0, MAX_TAGS)),
      options,
      photos,
    });
  }
  if (good.length === 0) {
    if (already) return fail(["Every item in that file (" + already + ") is already in your shop here, so there was nothing new to bring across."]);
    return fail([badPrice ? "None of the items in that file has a price we could read." : "There are no listings in that file. Etsy only includes items that are currently for sale."]);
  }

  // Only as many go on sale as the membership plan has room for; the rest arrive as drafts.
  let room = 0;
  if (wantActive) {
    const plan = planOf(shop);
    room = plan.limit === null ? good.length : Math.max(0, plan.limit - (await activeListings(db, shop.id)));
  }
  const live = Math.min(room, good.length);
  const made = await db.batch(
    good.map((g, i) =>
      db.prepare("INSERT INTO listings (shop_id, title, description, category_id, price_pence, postage_pence, stock, status, sku, tags, options_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id")
        .bind(shop.id, g.title, g.description, kept.category_id, g.price_pence, postage, g.stock, i < live ? "active" : "draft", g.sku, g.tags, g.options.length ? JSON.stringify(g.options) : "")
    )
  );
  const waiting: [number, string, number][] = [];
  made.forEach((res, i) => {
    const id = (res.results[0] as { id: number } | undefined)?.id;
    if (id) good[i].photos.forEach((url, pos) => waiting.push([id, url, pos]));
  });
  for (let i = 0; i < waiting.length; i += 20) {
    const part = waiting.slice(i, i + 20);
    await db.prepare("INSERT INTO listing_import_images (shop_id, listing_id, url, position) VALUES " + part.map(() => "(?, ?, ?, ?)").join(", "))
      .bind(...part.flatMap(([id, url, pos]) => [shop.id, id, url, pos]))
      .run();
  }

  const n = (count: number, word: string) => count + " " + word + (count === 1 ? "" : "s");
  const notes = [n(good.length, "listing") + " brought across from Etsy" + (wantActive ? " (" + live + " on sale, " + (good.length - live) + " as drafts)" : " as drafts") + "."];
  if (wantActive && live < good.length) notes.push("Your " + planOf(shop).name + " plan had room for " + live + " more on sale; the rest are drafts.");
  if (already) notes.push(n(already, "item") + " already here " + (already === 1 ? "was" : "were") + " left alone.");
  if (badPrice) notes.push(n(badPrice, "item") + " had no readable price and " + (badPrice === 1 ? "was" : "were") + " skipped.");
  if (leftForLater) notes.push(n(leftForLater, "more item") + " did not fit this time. Upload the same file again to bring the next ones across.");
  if (foreign) notes.push("Your Etsy prices are in " + foreign + ". The numbers were copied as pounds, so please check each price.");
  setFlash(c, "ok", notes.join(" "));
  return c.redirect(waiting.length ? "/seller/listings/import/etsy/photos" : "/seller/listings");
});

/** Copies a few waiting photos each time the page loads, then reloads itself until none are left. */
app.get("/seller/listings/import/etsy/photos", async (c) => {
  const shop = c.get("shop")!;
  const db = c.env.DB;
  const { results: batch } = await db.prepare(
    "SELECT w.id, w.listing_id, w.url, (SELECT COUNT(*) FROM listing_images i WHERE i.listing_id = w.listing_id) AS have FROM listing_import_images w JOIN listings l ON l.id = w.listing_id WHERE w.shop_id = ? AND w.state = 'waiting' AND l.shop_id = ? AND l.status != 'removed' ORDER BY w.id LIMIT ?"
  ).bind(shop.id, shop.id, ETSY_PHOTO_STEP).all<{ id: number; listing_id: number; url: string; have: number }>();
  const added = new Map<number, number>();
  for (const w of batch) {
    let ok = false;
    const have = w.have + (added.get(w.listing_id) ?? 0);
    const url = etsyPhotoUrl(w.url);
    if (url && have < MAX_IMAGES) {
      try {
        const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(8000) });
        if (res.status === 200 && Number(res.headers.get("content-length") ?? 0) <= MAX_IMAGE_BYTES) {
          const data = await res.arrayBuffer();
          const kind = data.byteLength <= MAX_IMAGE_BYTES ? sniffImage(new Uint8Array(data.slice(0, 12))) : null;
          if (kind) {
            const key = "listings/" + shop.id + "/" + crypto.randomUUID() + "." + kind.ext;
            await c.env.IMAGES.put(key, data, { httpMetadata: { contentType: kind.type } });
            await db.prepare("INSERT INTO listing_images (listing_id, r2_key, position) VALUES (?, ?, ?)").bind(w.listing_id, key, have).run();
            added.set(w.listing_id, (added.get(w.listing_id) ?? 0) + 1);
            ok = true;
          }
        } else await res.body?.cancel();
      } catch {
        // counted as a photo that could not be copied
      }
    }
    await db.prepare("UPDATE listing_import_images SET state = ? WHERE id = ?").bind(ok ? "copied" : "failed", w.id).run();
  }
  const count = await db.prepare(
    "SELECT COALESCE(SUM(state = 'waiting'), 0) AS waiting, COALESCE(SUM(state = 'copied'), 0) AS copied, COALESCE(SUM(state = 'failed'), 0) AS failed FROM listing_import_images WHERE shop_id = ?"
  ).bind(shop.id).first<{ waiting: number; copied: number; failed: number }>();
  const waiting = batch.length ? count!.waiting : 0; // anything still "waiting" with no batch belongs to deleted listings
  const total = waiting + count!.copied + count!.failed;
  if (total === 0) return c.redirect("/seller/listings");
  if (waiting > 0) {
    c.header("Refresh", "1");
    return shell(c, "Copying photos", "/seller/listings",
      <>
        <h1>Copying your photos from Etsy</h1>
        <p><b>{count!.copied + count!.failed} of {total}</b> done. Please keep this page open; it moves on by itself.</p>
        <progress max={total} value={count!.copied + count!.failed}></progress>
        <p><a class="btn ghost" href="/seller/listings/import/etsy/photos">Continue</a></p>
        <form method="post" action="/seller/listings/import/etsy/photos/stop"><button class="btn ghost small">Stop copying photos</button></form>
      </>
    );
  }
  await db.prepare("DELETE FROM listing_import_images WHERE shop_id = ?").bind(shop.id).run();
  return shell(c, "Photos copied", "/seller/listings",
    <>
      <h1>Your photos are across</h1>
      <p><b>{count!.copied}</b> photo{count!.copied === 1 ? " was" : "s were"} copied from Etsy.</p>
      {count!.failed > 0 && <p class="flash err">{count!.failed} photo{count!.failed === 1 ? "" : "s"} could not be copied, for example because Etsy no longer has {count!.failed === 1 ? "it" : "them"} or the file is larger than 5 MB. Open those listings to add photos yourself.</p>}
      <p><a class="btn" href="/seller/listings">See my listings</a></p>
    </>
  );
});

app.post("/seller/listings/import/etsy/photos/stop", async (c) => {
  await c.env.DB.prepare("DELETE FROM listing_import_images WHERE shop_id = ?").bind(c.get("shop")!.id).run();
  setFlash(c, "ok", "Stopped copying photos. The photos already copied have been kept.");
  return c.redirect("/seller/listings");
});

app.get("/seller/listings/new", async (c) => shell(c, "Add a listing", "/seller/listings", await ListingForm(c, null, [])));
app.post("/seller/listings", (c) => saveListing(c, null));

app.get("/seller/listings/:id", async (c) => {
  const id = int(c.req.param("id"));
  const l = await c.env.DB.prepare("SELECT * FROM listings WHERE id = ? AND shop_id = ? AND status != 'removed'").bind(id, c.get("shop")!.id).first<any>();
  if (!l) return c.notFound();
  l.variations = (await c.env.DB.prepare("SELECT id, name, price_pence, stock, sku FROM listing_variations WHERE listing_id = ? ORDER BY position, id").bind(id).all<any>()).results;
  l.options = parseOptions(l.options_json);
  const images = await c.env.DB.prepare("SELECT id, r2_key FROM listing_images WHERE listing_id = ? ORDER BY position, id").bind(id).all<{ id: number; r2_key: string }>();
  return shell(c, "Edit listing", "/seller/listings", await ListingForm(c, l, images.results));
});
app.post("/seller/listings/:id", (c) => saveListing(c, int(c.req.param("id"))));

app.post("/seller/listings/:id/delete", async (c) => {
  const res = await c.env.DB.prepare("UPDATE listings SET status = 'removed' WHERE id = ? AND shop_id = ?").bind(int(c.req.param("id")), c.get("shop")!.id).run();
  if (res.meta.changes) setFlash(c, "ok", "Listing deleted.");
  return c.redirect("/seller/listings");
});

// ---------- Orders ----------

app.get("/seller/orders", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT so.id, so.status, so.total_pence, so.collection, so.express, o.created_at, o.ship_name,
       (SELECT GROUP_CONCAT(oi.quantity || ' × ' || oi.title, ', ') FROM order_items oi WHERE oi.shop_order_id = so.id) AS titles
     FROM shop_orders so JOIN orders o ON o.id = so.order_id
     WHERE so.shop_id = ? AND so.status IN ('paid','dispatched') ORDER BY (so.status = 'paid') DESC, so.id DESC LIMIT 100`
  )
    .bind(c.get("shop")!.id)
    .all<any>();
  return shell(
    c,
    "Orders",
    "/seller/orders",
    <>
      <h1>Orders</h1>
      {results.length === 0 && <p class="empty">No orders yet.</p>}
      {results.map((o) => (
        <a class="row-link" href={`/seller/orders/${o.id}`}>
          <span><b>{orderNo(o.id)}</b> · {fmtDate(o.created_at)}</span>
          <span class="grow muted">{o.titles} · {o.ship_name}</span>
          {o.status === "paid" ? <span class="tag warn">{o.collection ? "to be collected" : o.express ? "to post by express" : "to post"}</span> : o.collection ? <span class="tag good">collected</span> : <StatusTag s={o.status} />}
          <b>{gbp(o.total_pence)}</b>
        </a>
      ))}
    </>
  );
});

app.get("/seller/orders/:id", async (c) => {
  const id = int(c.req.param("id"));
  const so = await c.env.DB.prepare(
    `SELECT so.*, o.created_at, o.buyer_id, o.ship_name, o.ship_line1, o.ship_line2, o.ship_city, o.ship_postcode, u.name AS buyer_name
     FROM shop_orders so JOIN orders o ON o.id = so.order_id JOIN users u ON u.id = o.buyer_id
     WHERE so.id = ? AND so.shop_id = ? AND so.status IN ('paid','dispatched')`
  )
    .bind(id, c.get("shop")!.id)
    .first<any>();
  if (!so) return c.notFound();
  const { results: items } = await c.env.DB.prepare("SELECT title, options, sku, unit_pence, quantity FROM order_items WHERE shop_order_id = ?").bind(id).all<any>();
  return shell(
    c,
    `Order ${orderNo(id)}`,
    "/seller/orders",
    <>
      <p><a href="/seller/orders">← All orders</a></p>
      <h1>Order {orderNo(id)} {so.status === "paid" ? <span class="tag warn">{so.collection ? "to be collected" : so.express ? "to post by express" : "to post"}</span> : so.collection ? <span class="tag good">collected</span> : <StatusTag s={so.status} />}</h1>
      <div class="two-col">
        <div class="panel">
          <h2>Items</h2>
          {items.map((it) => (
            <div class="line"><div class="line-main"><span>{it.title}</span>{it.options && <span class="chosen">{it.options}</span>}{it.sku && <span class="chosen">SKU: {it.sku}</span>}<span class="muted">{it.quantity} × {gbp(it.unit_pence)}</span></div><b>{gbp(it.unit_pence * it.quantity)}</b></div>
          ))}
          <p class="muted">
            {so.collection ? "Collection in person, no postage" : <>{so.express ? "Express postage" : "Postage"} {gbp(so.postage_pence)}</>}{so.discount_pence > 0 && <> · Discount {so.discount_code} −{gbp(so.discount_pence)}</>}
          </p>
          <p><b>Total paid by buyer: {gbp(so.total_pence)}</b></p>
        </div>
        {so.collection ? (
        <div class="panel">
          <h2>To be collected</h2>
          <p><b>{so.ship_name}</b> will collect this order in person. Do not post it.</p>
          <p class="muted">Ordered {fmtDate(so.created_at)} by {so.buyer_name}</p>
          <form method="post" action={`/seller/orders/${id}/message`}><button class="btn ghost small">Message the buyer</button></form>
          {so.status === "paid" ? (
            <form method="post" action={`/seller/orders/${id}/dispatch`} class="form">
              <p class="muted">Arrange a time with the buyer by message. Once they have their items, mark the order as collected.</p>
              <button class="btn">Mark as collected</button>
            </form>
          ) : (
            <p>Collected {fmtDate(so.dispatched_at)}</p>
          )}
        </div>
        ) : (
        <div class="panel">
          <h2>Post to</h2>
          {!!so.express && <div class="collect-note"><b>Send this by express postage</b><span>The buyer chose express and paid {gbp(so.postage_pence)} for it.</span></div>}
          <address>
            {so.ship_name}<br />{so.ship_line1}<br />{so.ship_line2 && <>{so.ship_line2}<br /></>}{so.ship_city}<br />{so.ship_postcode}
          </address>
          <p class="muted">Ordered {fmtDate(so.created_at)} by {so.buyer_name}</p>
          {so.status === "paid" ? (
            <form method="post" action={`/seller/orders/${id}/dispatch`} class="form">
              <Field label="Tracking number (optional)" name="tracking" maxlength={60} />
              <button class="btn">Mark as posted</button>
            </form>
          ) : (
            <p>Posted {fmtDate(so.dispatched_at)}{so.tracking && <> · Tracking: <b>{so.tracking}</b></>}</p>
          )}
        </div>
        )}
      </div>
    </>
  );
});

app.post("/seller/orders/:id/dispatch", async (c) => {
  const id = int(c.req.param("id"));
  const tracking = str((await c.req.parseBody()).tracking, 60);
  // A collected order has no tracking number; it shares the "dispatched" state so reviews and returns work the same way.
  const res = await c.env.DB.prepare("UPDATE shop_orders SET status = 'dispatched', tracking = CASE WHEN collection = 1 THEN '' ELSE ? END, dispatched_at = datetime('now') WHERE id = ? AND shop_id = ? AND status = 'paid' RETURNING collection")
    .bind(tracking, id, c.get("shop")!.id)
    .first<{ collection: number }>();
  if (res) setFlash(c, "ok", res.collection ? "Order marked as collected." : "Order marked as posted.");
  return c.redirect(`/seller/orders/${id}`);
});

/** Open the conversation with the buyer of one of this shop's orders, for example to arrange a collection. */
app.post("/seller/orders/:id/message", async (c) => {
  const id = int(c.req.param("id"));
  const shop = c.get("shop")!;
  const so = await c.env.DB.prepare("SELECT o.buyer_id FROM shop_orders so JOIN orders o ON o.id = so.order_id WHERE so.id = ? AND so.shop_id = ? AND so.status IN ('paid','dispatched')").bind(id, shop.id).first<{ buyer_id: number }>();
  if (!so) return c.notFound();
  if (so.buyer_id === c.get("user")!.id) return c.redirect(`/seller/orders/${id}`);
  await c.env.DB.prepare("INSERT OR IGNORE INTO conversations (buyer_id, shop_id, listing_id) VALUES (?, ?, NULL)").bind(so.buyer_id, shop.id).run();
  const cv = await c.env.DB.prepare("SELECT id FROM conversations WHERE buyer_id = ? AND shop_id = ?").bind(so.buyer_id, shop.id).first<{ id: number }>();
  return c.redirect(`/messages/${cv!.id}`);
});

// ---------- Reviews ----------

app.get("/seller/reviews", async (c) => {
  const shop = c.get("shop")!;
  const only = c.req.query("show") === "unanswered";
  const [{ results }, summary] = await Promise.all([
    c.env.DB.prepare(
      `SELECT r.id, r.rating, r.body, r.created_at, r.reply, r.replied_at, r.listing_id, u.name, oi.title
       FROM reviews r JOIN users u ON u.id = r.user_id JOIN order_items oi ON oi.id = r.order_item_id
       WHERE r.shop_id = ? ${only ? "AND r.reply IS NULL" : ""} ORDER BY (r.reply IS NULL) DESC, r.id DESC LIMIT 200`
    )
      .bind(shop.id)
      .all<any>(),
    c.env.DB.prepare("SELECT AVG(rating) AS avg, COUNT(*) AS n, SUM(reply IS NULL) AS waiting FROM reviews WHERE shop_id = ?").bind(shop.id).first<{ avg: number | null; n: number; waiting: number | null }>(),
  ]);
  return shell(
    c,
    "Reviews",
    "/seller/reviews",
    <>
      <div class="page-head">
        <h1>Reviews</h1>
        <div class="inline">
          <a class={`btn small ${only ? "ghost" : ""}`} href="/seller/reviews">All</a>
          <a class={`btn small ${only ? "" : "ghost"}`} href="/seller/reviews?show=unanswered">Waiting for a reply</a>
        </div>
      </div>
      {summary && summary.n > 0 && (
        <div class="stats">
          <div><b>{(summary.avg ?? 0).toFixed(1)} <Stars rating={summary.avg} /></b><span>average rating</span></div>
          <div><b>{summary.n}</b><span>review{summary.n === 1 ? "" : "s"}</span></div>
          <div><b>{summary.waiting ?? 0}</b><span>waiting for a reply</span></div>
        </div>
      )}
      <p class="muted">Your reply is public: it appears under the review on your item and shop pages. You can reply once to each review and edit your reply later.</p>
      {results.length === 0 && <p class="empty">{only ? "You have replied to every review." : "No reviews yet. Buyers can review an item once you have marked the order as posted."}</p>}
      {results.map((r) => (
        <div class="panel" id={`review-${r.id}`}>
          <p>
            <Stars rating={r.rating} /> <b>{r.name.split(" ")[0]}</b> on{" "}
            {r.listing_id ? <a href={`/item/${r.listing_id}`}>{r.title}</a> : r.title} <small>{fmtDate(r.created_at)}</small>
          </p>
          {r.body ? <p class="pre">{r.body}</p> : <p class="muted">No written review.</p>}
          {r.reply ? (
            <>
              <div class="reply">
                <b>Your reply</b> <small>{fmtDate(r.replied_at)}</small>
                <p>{r.reply}</p>
              </div>
              <details class="review-form">
                <summary>Edit your reply</summary>
                <form method="post" action={`/seller/reviews/${r.id}/reply`} class="form">
                  <Field label="Your reply" name="reply" value={r.reply} rows={3} maxlength={1000} hint="Clear the box and save to remove your reply." />
                  <button class="btn small">Save reply</button>
                </form>
              </details>
            </>
          ) : (
            <form method="post" action={`/seller/reviews/${r.id}/reply`} class="form">
              <Field label="Reply publicly" name="reply" rows={3} required maxlength={1000} />
              <button class="btn small">Post reply</button>
            </form>
          )}
        </div>
      ))}
    </>
  );
});

app.post("/seller/reviews/:id/reply", async (c) => {
  const id = int(c.req.param("id"));
  const reply = str((await c.req.parseBody()).reply, 1000);
  const res = await c.env.DB.prepare("UPDATE reviews SET reply = ?, replied_at = CASE WHEN ? IS NULL THEN NULL ELSE datetime('now') END WHERE id = ? AND shop_id = ?")
    .bind(reply || null, reply || null, id, c.get("shop")!.id)
    .run();
  if (!res.meta.changes) return c.notFound();
  setFlash(c, "ok", reply ? "Your reply has been posted." : "Your reply has been removed.");
  return c.redirect("/seller/reviews");
});

// ---------- Discount codes ----------

app.get("/seller/discounts", async (c) => {
  const { results } = await c.env.DB.prepare("SELECT * FROM discount_codes WHERE shop_id = ? ORDER BY id DESC").bind(c.get("shop")!.id).all<any>();
  return shell(
    c,
    "Discount codes",
    "/seller/discounts",
    <>
      <h1>Discount codes</h1>
      <p class="muted">Buyers enter a code in their basket to get a percentage off items from your shop. For a sale on one item, set a sale price on the listing instead.</p>
      {results.map((d) => (
        <div class="row-link">
          <b>{d.code}</b>
          <span class="grow muted">
            {d.percent_off}% off{d.min_spend_pence > 0 && ` over ${gbp(d.min_spend_pence)}`}{d.expires_at && ` · until ${fmtDate(d.expires_at)}`} · used {d.uses} time{d.uses === 1 ? "" : "s"}
          </span>
          <span class={`tag ${d.active ? "good" : "bad"}`}>{d.active ? "active" : "off"}</span>
          <form method="post" action={`/seller/discounts/${d.id}/toggle`}><button class="btn small ghost">{d.active ? "Turn off" : "Turn on"}</button></form>
        </div>
      ))}
      <form method="post" action="/seller/discounts" class="form panel">
        <h2>New code</h2>
        <div class="cols">
          <Field label="Code" name="code" required maxlength={20} placeholder="WELCOME10" hint="Letters and numbers only." />
          <Field label="Percent off" name="percent_off" type="number" min="1" required placeholder="10" />
          <Field label="Minimum spend (£, optional)" name="min_spend" placeholder="20.00" />
          <Field label="Last day valid (optional)" name="expires" type="date" />
        </div>
        <button class="btn">Create code</button>
      </form>
    </>
  );
});

app.post("/seller/discounts", async (c) => {
  const f = await c.req.parseBody();
  const code = str(f.code, 20).toUpperCase();
  const pct = int(f.percent_off);
  const min = str(f.min_spend) ? toPence(f.min_spend) : 0;
  const exp = str(f.expires, 10);
  if (!/^[A-Z0-9]{3,20}$/.test(code)) setFlash(c, "err", "A code must be 3 to 20 letters and numbers.");
  else if (!(pct >= 1 && pct <= 90)) setFlash(c, "err", "Percent off must be between 1 and 90.");
  else if (min === null) setFlash(c, "err", "Please enter the minimum spend as an amount, for example 20.00.");
  else if (exp && !/^\d{4}-\d{2}-\d{2}$/.test(exp)) setFlash(c, "err", "Please enter a valid date.");
  else {
    const res = await c.env.DB.prepare("INSERT OR IGNORE INTO discount_codes (shop_id, code, percent_off, min_spend_pence, expires_at) VALUES (?, ?, ?, ?, ?)")
      .bind(c.get("shop")!.id, code, pct, min, exp ? `${exp}T23:59:59.000Z` : null)
      .run();
    setFlash(c, res.meta.changes ? "ok" : "err", res.meta.changes ? `Code ${code} created.` : "You already have a code with that name.");
  }
  return c.redirect("/seller/discounts");
});

app.post("/seller/discounts/:id/toggle", async (c) => {
  await c.env.DB.prepare("UPDATE discount_codes SET active = 1 - active WHERE id = ? AND shop_id = ?").bind(int(c.req.param("id")), c.get("shop")!.id).run();
  return c.redirect("/seller/discounts");
});

// ---------- Shop settings ----------

app.get("/seller/settings", (c) => {
  const shop = c.get("shop") as Shop;
  let social: Record<string, string> = {};
  try { social = JSON.parse(shop.social_json || "{}") ?? {}; } catch {}
  return shell(
    c,
    "Shop settings",
    "/seller/settings",
    <>
      <h1>Shop settings</h1>
      <form method="post" action="/seller/settings" class="form">
        <Field label="Shop name" name="name" value={shop.name} required maxlength={60} />
        <Field label="One-line description" name="tagline" value={shop.tagline} required maxlength={120} />
        <Field label="Location" name="location" value={shop.location} maxlength={60} />
        <Field label="About your shop" name="description" value={shop.description} rows={8} maxlength={3000} hint="Shown on your shop page: your story, your process, your workshop." />
        <div class="panel">
          <h2>Postage and delivery</h2>
          <Field label="How many working days do you take to post an order? (optional)" name="dispatch_days" type="number" min="1" value={shop.dispatch_days ?? ""} placeholder="3" hint="Shown on your shop page and on each item, for example “Usually posted within 3 working days”." />
          <Field label="Delivery information (optional)" name="delivery_info" value={shop.delivery_info} rows={4} maxlength={1500} hint="Shown on your shop page. For example which carrier you use, how long delivery usually takes, how items are packed, or whether buyers can collect." />
        </div>
        <div class="panel">
          <h2>Collection in person</h2>
          <label class="check"><input type="checkbox" name="collection_enabled" value="1" checked={!!shop.collection_enabled} /> Let buyers collect their order from me instead of having it posted</label>
          <Field label="Where and when can buyers collect?" name="collection_info" value={shop.collection_info} rows={3} maxlength={500} hint="Shown to buyers in their basket and on your shop page. Give the town or area and when you are usually available, for example “Collect from my workshop in Keswick, weekday afternoons by arrangement”. Buyers who choose collection pay no postage and message you to arrange a time. Do not put your full home address here: share it in a message once someone has ordered." />
        </div>
        <div class="panel">
          <h2>Contact email (optional)</h2>
          <Field label="Email address for customers" name="contact_email" type="email" value={shop.contact_email} maxlength={200} placeholder="hello@yourshop.co.uk" hint="Shown publicly on your shop page as an “Email the maker” link, so anyone can see it. Leave empty to be contacted only through messages on this site." />
        </div>
        <div class="panel">
          <h2>Social media links (optional)</h2>
          <p class="muted">Shown on your shop page. Paste the link to your page, or just type your @name.</p>
          {SOCIAL_PLATFORMS.map((p) => (
            <Field label={p.name} name={`social_${p.key}`} value={social[p.key]} maxlength={300} placeholder={p.placeholder} />
          ))}
        </div>
        <button class="btn">Save</button>
      </form>
    </>
  );
});

app.post("/seller/settings", async (c) => {
  const f = await c.req.parseBody();
  const name = str(f.name, 60);
  const tagline = str(f.tagline, 120);
  const contactEmail = str(f.contact_email, 200).toLowerCase();
  const daysRaw = str(f.dispatch_days, 4);
  const dispatchDays = daysRaw ? int(daysRaw) : null;
  const collectionOn = f.collection_enabled === "1";
  const collectionInfo = str(f.collection_info, 500);
  const social: Record<string, string> = {};
  let badLink = "";
  for (const p of SOCIAL_PLATFORMS) {
    const url = socialUrl(p, str(f[`social_${p.key}`], 300));
    if (url === null) badLink = badLink || p.name;
    else if (url) social[p.key] = url;
  }
  if (!name || !tagline) setFlash(c, "err", "Your shop needs a name and a one-line description.");
  else if (contactEmail && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(contactEmail)) setFlash(c, "err", "The contact email does not look like an email address. Nothing was saved.");
  else if (dispatchDays !== null && !(dispatchDays >= 1 && dispatchDays <= 60)) setFlash(c, "err", "The number of days to post an order should be between 1 and 60. Nothing was saved.");
  else if (collectionOn && !collectionInfo) setFlash(c, "err", "To offer collection, please say where and when buyers can collect. Nothing was saved.");
  else if (badLink) setFlash(c, "err", `The ${badLink} link does not look right. Paste the link to your page, or type your @name. Nothing was saved.`);
  else {
    await c.env.DB.prepare("UPDATE shops SET name = ?, tagline = ?, location = ?, description = ?, contact_email = ?, social_json = ?, dispatch_days = ?, delivery_info = ?, collection_enabled = ?, collection_info = ? WHERE id = ?")
      .bind(name, tagline, str(f.location, 60), str(f.description, 3000), contactEmail, Object.keys(social).length ? JSON.stringify(social) : "", dispatchDays, str(f.delivery_info, 1500), collectionOn ? 1 : 0, collectionInfo, c.get("shop")!.id)
      .run();
    setFlash(c, "ok", "Shop settings saved.");
  }
  return c.redirect("/seller/settings");
});

export default app;
