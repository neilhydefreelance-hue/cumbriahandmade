import { Hono } from "hono";
import type { Env, Vars } from "../lib/util";
import { SHOP_LIVE_SQL, demoMode, gbp, int, orderNo, setFlash, str, stripeReady } from "../lib/util";
import { ensureCart, requireUser } from "../lib/auth";
import { loadCart, markOrderPaid, transferToSellers, type Cart, type CartGroup } from "../lib/orders";
import { stripe, StripeError } from "../lib/stripe";
import { MAX_OPTION_TEXT, parseOptions } from "../lib/options";
import { Field, Img, page } from "../views/layout";

const app = new Hono<{ Bindings: Env; Variables: Vars }>();

app.post("/basket/add", async (c) => {
  const f = await c.req.parseBody();
  const listingId = int(f.listing_id);
  const qty = Math.max(1, Math.min(10, int(f.quantity) || 1));
  const l = await c.env.DB.prepare(
    `SELECT l.id, l.stock, l.shop_id, l.variation_label, l.options_json FROM listings l JOIN shops s ON s.id = l.shop_id WHERE l.id = ? AND l.status = 'active' AND ${SHOP_LIVE_SQL}`
  )
    .bind(listingId)
    .first<{ id: number; stock: number; shop_id: number; variation_label: string; options_json: string }>();
  if (!l || l.stock < 1) {
    setFlash(c, "err", "Sorry, that item is not available.");
    return c.redirect("/basket");
  }
  if (c.get("shop")?.id === l.shop_id) {
    setFlash(c, "err", "You cannot buy from your own shop.");
    return c.redirect(`/item/${l.id}`);
  }
  const back = (msg: string) => { setFlash(c, "err", msg); return c.redirect(`/item/${l.id}`); };
  // A listing with variations is bought as one of them, with that variation's own stock.
  const { results: vars } = await c.env.DB.prepare("SELECT id, stock FROM listing_variations WHERE listing_id = ?").bind(l.id).all<{ id: number; stock: number }>();
  let variationId = 0;
  let stock = l.stock;
  if (vars.length) {
    const v = vars.find((x) => x.id === int(f.variation));
    if (!v) return back(`Please choose ${(l.variation_label || "an option").toLowerCase()}.`);
    if (v.stock < 1) return back("Sorry, that choice is sold out.");
    variationId = v.id;
    stock = v.stock;
  }
  // Custom options: a pick from the seller's list, or the buyer's own words.
  const pairs: [string, string][] = [];
  const opts = parseOptions(l.options_json);
  for (let i = 0; i < opts.length; i++) {
    const o = opts[i];
    let val = str(f[`opt_${i}`], MAX_OPTION_TEXT);
    if (o.kind === "choice" && !o.choices.includes(val)) val = "";
    if (!val) {
      if (o.required) return back(o.kind === "choice" ? `Please choose: ${o.label}.` : `Please fill in: ${o.label}.`);
      continue;
    }
    pairs.push([o.label, val]);
  }
  const cartId = ensureCart(c);
  await c.env.DB.prepare(
    `INSERT INTO cart_items (cart_id, listing_id, variation_id, choices, quantity) VALUES (?1, ?2, ?5, ?6, MIN(?3, ?4))
     ON CONFLICT (cart_id, listing_id, variation_id, choices) DO UPDATE SET quantity = MIN(quantity + ?3, ?4), updated_at = datetime('now')`
  )
    .bind(cartId, l.id, qty, stock, variationId, pairs.length ? JSON.stringify(pairs) : "")
    .run();
  setFlash(c, "ok", "Added to your basket.");
  return c.redirect("/basket");
});

app.post("/basket/update", async (c) => {
  const f = await c.req.parseBody();
  const cartId = c.get("cartId");
  // A basket line is named by its own id; listing_id still works and covers every line of that listing.
  const itemId = int(f.item_id);
  const listingId = int(f.listing_id);
  const qty = int(f.quantity);
  const [col, key] = Number.isFinite(itemId) ? ["id", itemId] : ["listing_id", listingId];
  if (cartId && Number.isFinite(key)) {
    if (!qty || qty < 1) await c.env.DB.prepare(`DELETE FROM cart_items WHERE cart_id = ? AND ${col} = ?`).bind(cartId, key).run();
    else
      await c.env.DB.prepare(
        `UPDATE cart_items SET quantity = MIN(?1, COALESCE((SELECT stock FROM listing_variations WHERE id = cart_items.variation_id), (SELECT stock FROM listings WHERE id = cart_items.listing_id))),
           updated_at = datetime('now') WHERE cart_id = ?2 AND ${col} = ?3`
      )
        .bind(Math.min(qty, 10), cartId, key)
        .run();
  }
  return c.redirect("/basket");
});

app.post("/basket/discount", async (c) => {
  const f = await c.req.parseBody();
  const cartId = c.get("cartId");
  const shopId = int(f.shop_id);
  const code = str(f.code, 30).toUpperCase();
  if (cartId && Number.isFinite(shopId)) {
    if (!code) await c.env.DB.prepare("DELETE FROM cart_discounts WHERE cart_id = ? AND shop_id = ?").bind(cartId, shopId).run();
    else await c.env.DB.prepare("INSERT OR REPLACE INTO cart_discounts (cart_id, shop_id, code) VALUES (?, ?, ?)").bind(cartId, shopId, code).run();
  }
  return c.redirect("/basket");
});

/** How a shop's items reach the buyer: standard post, express post or collection in person. */
app.post("/basket/delivery", async (c) => {
  const f = await c.req.parseBody();
  const cartId = c.get("cartId");
  const shopId = int(f.shop_id);
  if (cartId && Number.isFinite(shopId)) {
    const db = c.env.DB;
    const batch = [
      db.prepare("DELETE FROM cart_collect WHERE cart_id = ? AND shop_id = ?").bind(cartId, shopId),
      db.prepare("DELETE FROM cart_express WHERE cart_id = ? AND shop_id = ?").bind(cartId, shopId),
    ];
    // Nothing is saved for a shop that does not exist or does not collect; loadCart checks that express is really on offer.
    if (f.delivery === "collect") batch.push(db.prepare("INSERT INTO cart_collect (cart_id, shop_id) SELECT ?, id FROM shops WHERE id = ? AND collection_enabled = 1").bind(cartId, shopId));
    if (f.delivery === "express") batch.push(db.prepare("INSERT INTO cart_express (cart_id, shop_id) SELECT ?, id FROM shops WHERE id = ?").bind(cartId, shopId));
    await db.batch(batch);
  }
  return c.redirect("/basket");
});

const priceOrFree = (pence: number) => (pence ? gbp(pence) : "Free");

/** Shown when a shop's items can reach the buyer in more than one way. */
const DeliveryChoice = ({ g }: { g: CartGroup }) => {
  const standardOnly = g.express_pence === null && g.lines.some((l) => l.express_postage_pence !== null) ? g.lines.filter((l) => l.express_postage_pence === null).map((l) => l.title) : [];
  if (!g.collection_available && g.express_pence === null && !standardOnly.length) return null;
  const way = g.collect ? "collect" : g.express ? "express" : "standard";
  const Choice = ({ value, label }: { value: string; label: string }) => (
    <label class="check"><input type="radio" name="delivery" value={value} checked={way === value} onchange="this.form.submit()" /> {label}</label>
  );
  return (
    <form method="post" action="/basket/delivery" class="collect-choice">
      <input type="hidden" name="shop_id" value={g.shop_id} />
      <b>How would you like to get these?</b>
      <Choice value="standard" label={`Standard postage: ${priceOrFree(g.standard_pence)}`} />
      {g.express_pence !== null && <Choice value="express" label={`Express postage: ${priceOrFree(g.express_pence)}`} />}
      {g.collection_available && <Choice value="collect" label="Collect in person (no postage)" />}
      {g.collection_available && <small class="muted">{g.collection_info}</small>}
      {standardOnly.length > 0 && <small class="muted">Express postage is not available for this parcel, because {standardOnly.join(" and ")} can only be sent by standard post.</small>}
      <noscript><button class="btn small ghost">Update</button></noscript>
    </form>
  );
};

const Summary = ({ cart }: { cart: Cart }) => (
  <aside class="summary">
    <h2>Order summary</h2>
    {cart.groups.map((g) => (
      <div class="sum-group">
        <b>{g.shop_name}</b>
        <div><span>Items</span><span>{gbp(g.items_pence)}</span></div>
        {g.discount_pence > 0 && <div><span>Discount ({g.discount_code})</span><span>−{gbp(g.discount_pence)}</span></div>}
        {g.collect ? <div><span>Collection in person</span><span>Free</span></div> : <div><span>{g.express ? "Express postage" : "Postage"}</span><span>{priceOrFree(g.postage_pence)}</span></div>}
      </div>
    ))}
    <div class="sum-total"><span>Total</span><span>{gbp(cart.total_pence)}</span></div>
  </aside>
);

app.get("/basket", async (c) => {
  const cart = await loadCart(c.env.DB, c.get("cartId"));
  if (cart.groups.length === 0)
    return page(c, "Basket", <div class="narrow"><h1>Your basket</h1><p class="empty">Your basket is empty.</p><a class="btn" href="/search">Browse items</a></div>);
  return page(
    c,
    "Basket",
    <>
      <h1>Your basket</h1>
      <div class="two-col">
        <div>
          {cart.groups.map((g) => (
            <div class="panel">
              <h2><a href={`/shop/${g.shop_slug}`}>{g.shop_name}</a></h2>
              {g.lines.map((l) => (
                <div class="line">
                  <Img k={l.image_key} alt={l.title} cls="line-img" />
                  <div class="line-main">
                    <a href={`/item/${l.listing_id}`}>{l.title}</a>
                    {l.options_text && <span class="chosen">{l.options_text}</span>}
                    <span class="muted">{gbp(l.unit_pence)} each</span>
                  </div>
                  <form method="post" action="/basket/update" class="inline">
                    <input type="hidden" name="item_id" value={l.item_id} />
                    <select name="quantity" aria-label="Quantity" onchange="this.form.submit()">
                      {Array.from({ length: Math.min(l.stock, 10) }, (_, i) => (
                        <option value={i + 1} selected={i + 1 === l.quantity}>{i + 1}</option>
                      ))}
                    </select>
                    <noscript><button class="btn small ghost">Update</button></noscript>
                  </form>
                  <b>{gbp(l.line_pence)}</b>
                  <form method="post" action="/basket/update">
                    <input type="hidden" name="item_id" value={l.item_id} />
                    <input type="hidden" name="quantity" value="0" />
                    <button class="link" aria-label={`Remove ${l.title}`}>Remove</button>
                  </form>
                </div>
              ))}
              <form method="post" action="/basket/discount" class="inline discount">
                <input type="hidden" name="shop_id" value={g.shop_id} />
                <input name="code" placeholder="Shop discount code" value={g.discount_code ?? ""} maxlength={30} aria-label={`Discount code for ${g.shop_name}`} />
                <button class="btn small ghost">Apply</button>
                {g.discount_code && <span class="tag good">{g.discount_code} applied</span>}
                {g.discount_note && <span class="tag bad">{g.discount_note}</span>}
              </form>
              <DeliveryChoice g={g} />
            </div>
          ))}
        </div>
        <div>
          <Summary cart={cart} />
          <a class="btn block" href="/checkout">Go to checkout</a>
        </div>
      </div>
    </>
  );
});

app.get("/checkout", requireUser, async (c) => {
  const cart = await loadCart(c.env.DB, c.get("cartId"));
  if (cart.groups.length === 0) return c.redirect("/basket");
  const user = c.get("user")!;
  let a: any = {};
  try { a = JSON.parse(user.address_json ?? "{}"); } catch {}
  const canPay = stripeReady(c.env) || demoMode(c.env);
  return page(
    c,
    "Checkout",
    <>
      <h1>Checkout</h1>
      <div class="two-col">
        <form method="post" action="/checkout" class="form panel">
          {cart.all_collect ? (
            <>
              <h2>Your name</h2>
              <p class="muted">You are collecting this order in person, so we do not need a delivery address. The maker is given your name so they know who is collecting.</p>
              <Field label="Full name" name="ship_name" value={a.name ?? user.name} required autocomplete="name" maxlength={100} />
            </>
          ) : (
            <>
              <h2>Delivery address (UK only)</h2>
              {cart.groups.some((g) => g.collect) && <p class="muted">Items from {cart.groups.filter((g) => g.collect).map((g) => g.shop_name).join(" and ")} are for collection. Your address is only given to the makers who are posting to you.</p>}
              <Field label="Full name" name="ship_name" value={a.name ?? user.name} required autocomplete="name" maxlength={100} />
              <Field label="Address line 1" name="ship_line1" value={a.line1} required autocomplete="address-line1" maxlength={120} />
              <Field label="Address line 2 (optional)" name="ship_line2" value={a.line2} autocomplete="address-line2" maxlength={120} />
              <Field label="Town or city" name="ship_city" value={a.city} required autocomplete="address-level2" maxlength={80} />
              <Field label="Postcode" name="ship_postcode" value={a.postcode} required autocomplete="postal-code" maxlength={10} />
            </>
          )}
          {cart.groups.filter((g) => g.collect).map((g) => (
            <div class="collect-note"><b>Collecting from {g.shop_name}</b><span>{g.collection_info}</span><small class="muted">After you pay, message the maker from your order page to arrange a time.</small></div>
          ))}
          {canPay ? (
            <button class="btn block">{demoMode(c.env) ? `Pay ${gbp(cart.total_pence)} (demo payment)` : `Continue to payment · ${gbp(cart.total_pence)}`}</button>
          ) : (
            <div class="flash err">Payments are not set up yet, so orders cannot be placed.</div>
          )}
          {!demoMode(c.env) && canPay && <small class="muted">You will pay securely by card, Apple Pay or Google Pay on Stripe.</small>}
        </form>
        <Summary cart={cart} />
      </div>
    </>
  );
});

const UK_POSTCODE = /^[A-Z]{1,2}\d[A-Z\d]? ?\d[A-Z]{2}$/;

app.post("/checkout", requireUser, async (c) => {
  const user = c.get("user")!;
  const cartId = c.get("cartId");
  const cart = await loadCart(c.env.DB, cartId);
  if (cart.groups.length === 0) return c.redirect("/basket");
  if (!stripeReady(c.env) && !demoMode(c.env)) {
    setFlash(c, "err", "Payments are not set up yet.");
    return c.redirect("/checkout");
  }
  const f = await c.req.parseBody();
  // An order that is all for collection needs only a name; no address is asked for or kept.
  const ship = cart.all_collect
    ? { name: str(f.ship_name, 100), line1: "", line2: "", city: "", postcode: "" }
    : { name: str(f.ship_name, 100), line1: str(f.ship_line1, 120), line2: str(f.ship_line2, 120), city: str(f.ship_city, 80), postcode: str(f.ship_postcode, 10).toUpperCase() };
  if (cart.all_collect ? !ship.name : !ship.name || !ship.line1 || !ship.city || !UK_POSTCODE.test(ship.postcode)) {
    setFlash(c, "err", cart.all_collect ? "Please give your name." : "Please fill in your full UK delivery address with a valid postcode.");
    return c.redirect("/checkout");
  }
  const db = c.env.DB;
  if (!cart.all_collect) await db.prepare("UPDATE users SET address_json = ? WHERE id = ?").bind(JSON.stringify(ship), user.id).run();

  const order = await db
    .prepare("INSERT INTO orders (buyer_id, cart_id, total_pence, payment_provider, ship_name, ship_line1, ship_line2, ship_city, ship_postcode) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(user.id, cartId, cart.total_pence, demoMode(c.env) ? "demo" : "stripe", ship.name, ship.line1, ship.line2, ship.city, ship.postcode)
    .run();
  const orderId = order.meta.last_row_id as number;
  for (const g of cart.groups) {
    const so = await db
      .prepare("INSERT INTO shop_orders (order_id, shop_id, items_pence, discount_pence, discount_code, postage_pence, total_pence, collection, express) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(orderId, g.shop_id, g.items_pence, g.discount_pence, g.discount_code, g.postage_pence, g.total_pence, g.collect ? 1 : 0, g.express ? 1 : 0)
      .run();
    await db.batch(
      g.lines.map((l) =>
        db.prepare("INSERT INTO order_items (shop_order_id, listing_id, title, unit_pence, quantity, variation_id, options, sku) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").bind(so.meta.last_row_id, l.listing_id, l.title, l.unit_pence, l.quantity, l.variation_id || null, l.options_text, l.sku)
      )
    );
  }

  if (demoMode(c.env)) {
    await markOrderPaid(c.env, orderId, "demo");
    return c.redirect(`/checkout/done/${orderId}`);
  }

  const origin = new URL(c.req.url).origin;
  try {
    const session = await stripe(
      c.env,
      "POST",
      "/checkout/sessions",
      {
        mode: "payment",
        customer_email: user.email,
        client_reference_id: String(orderId),
        success_url: `${origin}/checkout/done/${orderId}?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${origin}/basket`,
        metadata: { order_id: orderId },
        payment_intent_data: { transfer_group: `order_${orderId}`, metadata: { order_id: orderId } },
        line_items: Object.fromEntries(
          cart.groups.map((g, i) => [
            i,
            {
              quantity: 1,
              price_data: {
                currency: "gbp",
                unit_amount: g.total_pence,
                product_data: { name: `${g.shop_name}: ${g.lines.map((l) => `${l.quantity} × ${l.title}`).join(", ").slice(0, 200)}`, description: g.collect ? "Collection in person" : g.express ? "Includes express postage" : "Includes postage" },
              },
            },
          ])
        ),
      },
      `checkout_order_${orderId}`
    );
    return c.redirect(session.url, 303);
  } catch (e) {
    await db.prepare("UPDATE orders SET status = 'cancelled' WHERE id = ? AND status = 'pending'").bind(orderId).run();
    console.error("checkout session failed", e);
    setFlash(c, "err", e instanceof StripeError ? "We could not start the payment. Please try again." : "Something went wrong. Please try again.");
    return c.redirect("/checkout");
  }
});

app.get("/checkout/done/:id", requireUser, async (c) => {
  const id = int(c.req.param("id"));
  const user = c.get("user")!;
  let order = await c.env.DB.prepare("SELECT id, status, total_pence FROM orders WHERE id = ? AND buyer_id = ?").bind(id, user.id).first<{ id: number; status: string; total_pence: number }>();
  if (!order) return c.notFound();
  // The webhook normally confirms payment; this covers the buyer arriving back before it lands.
  const sessionId = c.req.query("session_id");
  if (order.status === "pending" && sessionId && stripeReady(c.env)) {
    try {
      const s = await stripe(c.env, "GET", `/checkout/sessions/${encodeURIComponent(sessionId)}`);
      if (s.payment_status === "paid" && String(s.client_reference_id) === String(id)) {
        if (await markOrderPaid(c.env, id, s.payment_intent)) c.executionCtx.waitUntil(transferToSellers(c.env, id, s.payment_intent).catch((e) => console.error("transfer failed", e)));
        order = { ...order, status: "paid" };
      }
    } catch (e) {
      console.error("session lookup failed", e);
    }
  }
  return page(
    c,
    "Order confirmed",
    <div class="narrow center">
      {order.status === "paid" ? (
        <>
          <h1>Thank you for your order</h1>
          <p>Order <b>{orderNo(order.id)}</b> for {gbp(order.total_pence)} is confirmed. Your makers have been told and will get your items ready. If you chose to collect any of them, message the maker from your order page to arrange a time.</p>
        </>
      ) : (
        <>
          <h1>We are confirming your payment</h1>
          <p>Order <b>{orderNo(order.id)}</b> will show as paid in your account as soon as the payment is confirmed.</p>
        </>
      )}
      <div class="actions center">
        <a class="btn" href={`/account/orders/${order.id}`}>View your order</a>
        <a class="btn ghost" href="/search">Keep browsing</a>
      </div>
    </div>
  );
});

export default app;
