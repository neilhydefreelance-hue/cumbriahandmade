import { Hono } from "hono";
import type { Child } from "hono/jsx";
import type { Ctx, Env, Shop, Vars } from "../lib/util";
import { demoMode, fmtDate, gbp, int, orderNo, setFlash, shopIsLive, slugify, str, stripeReady, toPence } from "../lib/util";
import { requireShop, requireUser } from "../lib/auth";
import { unreadCount } from "../lib/orders";
import { stripe } from "../lib/stripe";
import { Field, Img, StatusTag, page } from "../views/layout";

const app = new Hono<{ Bindings: Env; Variables: Vars }>();

// ---------- Becoming a seller ----------

app.get("/sell", (c) => {
  const shop = c.get("shop");
  if (shop) return c.redirect(shop.status === "approved" ? "/seller" : "/sell/status");
  const fee = gbp(int(c.env.SHOP_FEE_PENCE));
  return page(
    c,
    "Sell on Cumbria Handmade",
    <div class="prose narrow">
      <h1>Sell your craft on Cumbria Handmade</h1>
      <p>A marketplace only for makers in Cumbria. No commission, no listing fees.</p>
      <ul class="ticks">
        <li><b>Free for your first 3 months</b>, then {fee} a month. Cancel any time.</li>
        <li>Your own shop page, unlimited listings, discount codes and customer messages.</li>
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
  await c.env.DB.prepare("INSERT INTO shops (user_id, name, slug, tagline, location, application) VALUES (?, ?, ?, ?, ?, ?)")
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

async function shell(c: Ctx, title: string, active: string, body: Child) {
  const shop = c.get("shop")!;
  const unread = await unreadCount(c);
  const links = [
    ["/seller", "Dashboard"],
    ["/seller/listings", "Listings"],
    ["/seller/orders", "Orders"],
    ["/seller/discounts", "Discount codes"],
    ["/messages", unread ? `Messages (${unread})` : "Messages"],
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
  const subOk = ["trialing", "active"].includes(shop.subscription_status);
  const [stats, toPost, live] = await Promise.all([
    c.env.DB.prepare("SELECT COUNT(*) AS orders, COALESCE(SUM(total_pence), 0) AS revenue FROM shop_orders WHERE shop_id = ? AND status IN ('paid','dispatched')").bind(shop.id).first<{ orders: number; revenue: number }>(),
    c.env.DB.prepare("SELECT COUNT(*) AS n FROM shop_orders WHERE shop_id = ? AND status = 'paid'").bind(shop.id).first<{ n: number }>(),
    c.env.DB.prepare("SELECT COUNT(*) AS n FROM listings WHERE shop_id = ? AND status = 'active'").bind(shop.id).first<{ n: number }>(),
  ]);
  const fee = gbp(int(c.env.SHOP_FEE_PENCE));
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
              {!demo && <form method="post" action="/seller/billing"><button class="btn small ghost">Manage billing</button></form>}
            </>
          ) : (
            <>
              <span>3 months free, then {fee} a month. Cancel any time.</span>
              <form method="post" action="/seller/subscription/start"><button class="btn small">{demo ? "Start free trial (demo)" : "Start free trial"}</button></form>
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
  if (demoMode(c.env)) {
    await c.env.DB.prepare("UPDATE shops SET subscription_status = 'trialing', trial_ends_at = ? WHERE id = ?").bind(new Date(Date.now() + days * 86400_000).toISOString(), shop.id).run();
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
      metadata: { shop_id: shop.id },
      // Only the first membership gets the free trial.
      subscription_data: { metadata: { shop_id: shop.id }, ...(shop.stripe_subscription_id ? {} : { trial_period_days: days }) },
      line_items: { 0: { quantity: 1, price_data: { currency: "gbp", unit_amount: int(c.env.SHOP_FEE_PENCE), recurring: { interval: "month" }, product_data: { name: `${c.env.SITE_NAME} shop membership` } } } },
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
  await env.DB.prepare("UPDATE shops SET subscription_status = ?, stripe_subscription_id = ?, stripe_customer_id = ?, trial_ends_at = ? WHERE id = ?")
    .bind(status, sub.id, typeof sub.customer === "string" ? sub.customer : sub.customer?.id ?? null, sub.trial_end ? new Date(sub.trial_end * 1000).toISOString() : null, shopId)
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

export async function refreshPayouts(env: Env, shopId: number, accountId: string) {
  const acct = await stripe(env, "GET", `/accounts/${accountId}`);
  const ready = acct.payouts_enabled && acct.capabilities?.transfers === "active" ? 1 : 0;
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
      const acct = await stripe(c.env, "POST", "/accounts", {
        type: "express",
        country: "GB",
        email: user.email,
        capabilities: { transfers: { requested: true } },
        business_profile: { name: shop.name, url: `${origin}/shop/${shop.slug}` },
        metadata: { shop_id: shop.id },
      });
      accountId = acct.id as string;
      await c.env.DB.prepare("UPDATE shops SET stripe_account_id = ? WHERE id = ?").bind(accountId, shop.id).run();
    }
    const link = await stripe(c.env, "POST", "/account_links", { account: accountId, type: "account_onboarding", refresh_url: `${origin}/seller`, return_url: `${origin}/seller/payouts/return` });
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
    `SELECT l.id, l.title, l.price_pence, l.sale_price_pence, l.stock, l.status,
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
      <div class="page-head"><h1>Listings</h1><a class="btn" href="/seller/listings/new">Add a listing</a></div>
      {results.length === 0 && <p class="empty">You have no listings yet.</p>}
      {results.map((l) => (
        <a class="row-link" href={`/seller/listings/${l.id}`}>
          <Img k={l.image_key} alt="" cls="line-img" />
          <b class="grow">{l.title}</b>
          <span>{l.stock} in stock</span>
          <StatusTag s={l.status} />
          <b>{gbp(l.sale_price_pence ?? l.price_pence)}</b>
        </a>
      ))}
    </>
  );
});

const MAX_IMAGES = 6;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

function sniffImage(b: Uint8Array): { ext: string; type: string } | null {
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { ext: "jpg", type: "image/jpeg" };
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return { ext: "png", type: "image/png" };
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return { ext: "webp", type: "image/webp" };
  return null;
}

async function ListingForm(c: Ctx, l: any | null, images: { id: number; r2_key: string }[], error?: string) {
  const { results: cats } = await c.env.DB.prepare("SELECT id, name FROM categories ORDER BY position").all<{ id: number; name: string }>();
  const pounds = (p: number | null | undefined) => (p ? (p / 100).toFixed(2) : "");
  return (
    <>
      <p><a href="/seller/listings">← All listings</a></p>
      <h1>{l?.id ? "Edit listing" : "Add a listing"}</h1>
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
          <Field label="UK postage (£)" name="postage" value={l ? (l.postage_pence / 100).toFixed(2) : ""} required placeholder="3.50" hint="Enter 0 for free postage." />
          <Field label="Number in stock" name="stock" type="number" min="0" value={l?.stock ?? 1} required />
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
  const v = {
    id,
    title: str(one(f.title), 120),
    description: str(one(f.description), 5000),
    category_id: int(one(f.category_id)),
    price_pence: toPence(one(f.price)),
    sale_price_pence: saleRaw ? toPence(saleRaw) : null,
    postage_pence: toPence(one(f.postage)),
    stock: int(one(f.stock)),
    status: one(f.status) === "draft" ? "draft" : "active",
  };
  const images = id ? (await db.prepare("SELECT id, r2_key FROM listing_images WHERE listing_id = ? ORDER BY position, id").bind(id).all<{ id: number; r2_key: string }>()).results : [];
  const fail = async (error: string) => shell(c, "Listing", "/seller/listings", await ListingForm(c, { ...v, price_pence: v.price_pence ?? 0, postage_pence: v.postage_pence ?? 0 }, images, error));

  if (!v.title || !v.description) return fail("Please give your listing a title and a description.");
  if (!Number.isFinite(v.category_id) || !(await db.prepare("SELECT 1 AS x FROM categories WHERE id = ?").bind(v.category_id).first())) return fail("Please choose a category.");
  if (!v.price_pence || v.price_pence < 50) return fail("Please enter a price of at least £0.50, for example 24.00.");
  if (saleRaw && (!v.sale_price_pence || v.sale_price_pence < 50 || v.sale_price_pence >= v.price_pence)) return fail("The sale price must be lower than the normal price.");
  if (v.postage_pence === null) return fail("Please enter the postage price, or 0 for free postage.");
  if (!(v.stock >= 0 && v.stock <= 9999)) return fail("Please enter how many you have in stock.");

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
  for (const im of images.filter((x) => removeIds.has(x.id))) {
    await db.prepare("DELETE FROM listing_images WHERE id = ? AND listing_id = ?").bind(im.id, listingId).run();
    await c.env.IMAGES.delete(im.r2_key);
  }
  let pos = keep.length;
  for (const u of uploads) {
    await c.env.IMAGES.put(u.key, u.data, { httpMetadata: { contentType: u.type } });
    await db.prepare("INSERT INTO listing_images (listing_id, r2_key, position) VALUES (?, ?, ?)").bind(listingId, u.key, pos++).run();
  }
  setFlash(c, "ok", id ? "Listing saved." : "Listing created.");
  return c.redirect(`/seller/listings/${listingId}`);
}

app.get("/seller/listings/new", async (c) => shell(c, "Add a listing", "/seller/listings", await ListingForm(c, null, [])));
app.post("/seller/listings", (c) => saveListing(c, null));

app.get("/seller/listings/:id", async (c) => {
  const id = int(c.req.param("id"));
  const l = await c.env.DB.prepare("SELECT * FROM listings WHERE id = ? AND shop_id = ? AND status != 'removed'").bind(id, c.get("shop")!.id).first<any>();
  if (!l) return c.notFound();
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
    `SELECT so.id, so.status, so.total_pence, o.created_at, o.ship_name,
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
          {o.status === "paid" ? <span class="tag warn">to post</span> : <StatusTag s={o.status} />}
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
  const { results: items } = await c.env.DB.prepare("SELECT title, unit_pence, quantity FROM order_items WHERE shop_order_id = ?").bind(id).all<any>();
  return shell(
    c,
    `Order ${orderNo(id)}`,
    "/seller/orders",
    <>
      <p><a href="/seller/orders">← All orders</a></p>
      <h1>Order {orderNo(id)} {so.status === "paid" ? <span class="tag warn">to post</span> : <StatusTag s={so.status} />}</h1>
      <div class="two-col">
        <div class="panel">
          <h2>Items</h2>
          {items.map((it) => (
            <div class="line"><div class="line-main"><span>{it.title}</span><span class="muted">{it.quantity} × {gbp(it.unit_pence)}</span></div><b>{gbp(it.unit_pence * it.quantity)}</b></div>
          ))}
          <p class="muted">
            Postage {gbp(so.postage_pence)}{so.discount_pence > 0 && <> · Discount {so.discount_code} −{gbp(so.discount_pence)}</>}
          </p>
          <p><b>Total paid by buyer: {gbp(so.total_pence)}</b></p>
        </div>
        <div class="panel">
          <h2>Post to</h2>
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
      </div>
    </>
  );
});

app.post("/seller/orders/:id/dispatch", async (c) => {
  const id = int(c.req.param("id"));
  const tracking = str((await c.req.parseBody()).tracking, 60);
  const res = await c.env.DB.prepare("UPDATE shop_orders SET status = 'dispatched', tracking = ?, dispatched_at = datetime('now') WHERE id = ? AND shop_id = ? AND status = 'paid'")
    .bind(tracking, id, c.get("shop")!.id)
    .run();
  if (res.meta.changes) setFlash(c, "ok", "Order marked as posted.");
  return c.redirect(`/seller/orders/${id}`);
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
        <button class="btn">Save</button>
      </form>
    </>
  );
});

app.post("/seller/settings", async (c) => {
  const f = await c.req.parseBody();
  const name = str(f.name, 60);
  const tagline = str(f.tagline, 120);
  if (!name || !tagline) setFlash(c, "err", "Your shop needs a name and a one-line description.");
  else {
    await c.env.DB.prepare("UPDATE shops SET name = ?, tagline = ?, location = ?, description = ? WHERE id = ?")
      .bind(name, tagline, str(f.location, 60), str(f.description, 3000), c.get("shop")!.id)
      .run();
    setFlash(c, "ok", "Shop settings saved.");
  }
  return c.redirect("/seller/settings");
});

export default app;
