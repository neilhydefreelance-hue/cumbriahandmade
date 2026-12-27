import type { Ctx, Env } from "./util";
import { SHOP_LIVE_SQL } from "./util";
import { stripe } from "./stripe";
import { optionsText, parseChoices } from "./options";

export type CartLine = {
  /** The basket line's own id: one listing can be in the basket several times with different choices. */
  item_id: number;
  variation_id: number;
  /** What the buyer chose, variation first: [label, value] pairs. */
  options: [string, string][];
  options_text: string;
  /** The seller's own stock code: the variation's if it has one, otherwise the listing's. */
  sku: string;
  listing_id: number;
  title: string;
  quantity: number;
  stock: number;
  unit_pence: number;
  line_pence: number;
  postage_pence: number;
  /** Postage for this item when it is not the first item in the parcel. */
  postage_extra_pence: number;
  /** Express postage, or null when the listing does not offer it. */
  express_postage_pence: number | null;
  image_key: string | null;
};

export type CartGroup = {
  shop_id: number;
  shop_name: string;
  shop_slug: string;
  lines: CartLine[];
  items_pence: number;
  postage_pence: number;
  discount_pence: number;
  discount_code: string | null;
  discount_note: string | null;
  total_pence: number;
  /** The shop offers collection in person. */
  collection_available: boolean;
  collection_info: string;
  /** The buyer has chosen to collect this shop's items, so there is no postage. */
  collect: boolean;
  /** What each kind of postage would cost for this parcel. Express is null unless every item offers it. */
  standard_pence: number;
  express_pence: number | null;
  /** The buyer has chosen express postage. */
  express: boolean;
};

export type Cart = { groups: CartGroup[]; total_pence: number; count: number; /** Nothing in the basket is being posted. */ all_collect: boolean };

/**
 * Build the basket from the database, priced at current prices.
 * Only buyable items are included (active listing, live shop, in stock); quantities are capped at stock.
 * Postage: sellers post one parcel per order. The item with the highest postage is charged in full;
 * every other item in that shop's parcel (including further copies of the same item) is charged its
 * "each extra item" postage, which is nothing unless the seller has set one.
 * Express works the same way from the express prices. It is one parcel, so it needs every item to offer express.
 */
export async function loadCart(db: D1Database, cartId: string | null): Promise<Cart> {
  if (!cartId) return { groups: [], total_pence: 0, count: 0, all_collect: false };
  const { results } = await db
    .prepare(
      `SELECT ci.id AS item_id, ci.listing_id, ci.variation_id, ci.choices, ci.quantity, l.title, l.variation_label,
              COALESCE(v.stock, l.stock) AS stock, l.price_pence, l.sale_price_pence, v.price_pence AS v_price, v.name AS v_name, COALESCE(NULLIF(v.sku, ''), l.sku) AS sku, l.postage_pence, l.postage_extra_pence, l.express_postage_pence,
              s.id AS shop_id, s.name AS shop_name, s.slug AS shop_slug, s.collection_enabled, s.collection_info,
              (SELECT r2_key FROM listing_images i WHERE i.listing_id = l.id ORDER BY position, id LIMIT 1) AS image_key
       FROM cart_items ci JOIN listings l ON l.id = ci.listing_id JOIN shops s ON s.id = l.shop_id
       LEFT JOIN listing_variations v ON v.id = ci.variation_id AND v.listing_id = l.id
       WHERE ci.cart_id = ? AND l.status = 'active' AND COALESCE(v.stock, l.stock) > 0 AND ${SHOP_LIVE_SQL}
         AND (v.id IS NOT NULL OR (ci.variation_id = 0 AND NOT EXISTS (SELECT 1 FROM listing_variations x WHERE x.listing_id = l.id)))
       ORDER BY s.name, ci.updated_at, ci.id`
    )
    .bind(cartId)
    .all<any>();

  const codes = await db
    .prepare(
      `SELECT cd.shop_id, d.code, d.percent_off, d.min_spend_pence, d.active, d.expires_at
       FROM cart_discounts cd LEFT JOIN discount_codes d ON d.shop_id = cd.shop_id AND d.code = cd.code
       WHERE cd.cart_id = ?`
    )
    .bind(cartId)
    .all<any>();
  const codeByShop = new Map<number, any>(codes.results.map((r) => [r.shop_id, r]));
  const collecting = new Set((await db.prepare("SELECT shop_id FROM cart_collect WHERE cart_id = ?").bind(cartId).all<{ shop_id: number }>()).results.map((r) => r.shop_id));

  const wantsExpress = new Set((await db.prepare("SELECT shop_id FROM cart_express WHERE cart_id = ?").bind(cartId).all<{ shop_id: number }>()).results.map((r) => r.shop_id));

  const groups = new Map<number, CartGroup>();
  for (const r of results) {
    const quantity = Math.min(r.quantity, r.stock);
    const unit = r.v_price ?? (r.sale_price_pence && r.sale_price_pence < r.price_pence ? r.sale_price_pence : r.price_pence);
    const options: [string, string][] = [...(r.v_name ? [[r.variation_label || "Option", r.v_name] as [string, string]] : []), ...parseChoices(r.choices)];
    let g = groups.get(r.shop_id);
    if (!g) {
      g = { shop_id: r.shop_id, shop_name: r.shop_name, shop_slug: r.shop_slug, lines: [], items_pence: 0, postage_pence: 0, discount_pence: 0, discount_code: null, discount_note: null, total_pence: 0, collection_available: !!r.collection_enabled, collection_info: r.collection_info ?? "", collect: !!r.collection_enabled && collecting.has(r.shop_id), standard_pence: 0, express_pence: null, express: false };
      groups.set(r.shop_id, g);
    }
    g.lines.push({ item_id: r.item_id, variation_id: r.variation_id, options, options_text: optionsText(options), sku: r.sku ?? "", listing_id: r.listing_id, title: r.title, quantity, stock: r.stock, unit_pence: unit, line_pence: unit * quantity, postage_pence: r.postage_pence, postage_extra_pence: r.postage_extra_pence ?? 0, express_postage_pence: r.express_postage_pence ?? null, image_key: r.image_key });
    g.items_pence += unit * quantity;
  }

  const now = new Date().toISOString();
  let total = 0;
  let count = 0;
  for (const g of groups.values()) {
    g.standard_pence = parcelPostage(g.lines);
    g.express_pence = g.lines.every((l) => l.express_postage_pence !== null) ? parcelPostage(g.lines.map((l) => ({ ...l, postage_pence: l.express_postage_pence! }))) : null;
    g.express = !g.collect && g.express_pence !== null && wantsExpress.has(g.shop_id);
    g.postage_pence = g.collect ? 0 : g.express ? g.express_pence! : g.standard_pence;
    const d = codeByShop.get(g.shop_id);
    if (d) {
      if (!d.code || !d.active) g.discount_note = "That code is not valid for this shop.";
      else if (d.expires_at && d.expires_at < now) g.discount_note = "That code has expired.";
      else if (g.items_pence < d.min_spend_pence) g.discount_note = `Spend £${(d.min_spend_pence / 100).toFixed(2)} in this shop to use code ${d.code}.`;
      else {
        g.discount_code = d.code;
        g.discount_pence = Math.floor((g.items_pence * d.percent_off) / 100);
      }
    }
    g.total_pence = g.items_pence - g.discount_pence + g.postage_pence;
    total += g.total_pence;
    count += g.lines.reduce((n, l) => n + l.quantity, 0);
  }
  return { groups: [...groups.values()], total_pence: total, count, all_collect: groups.size > 0 && [...groups.values()].every((g) => g.collect) };
}

/** Postage for one shop's parcel: the dearest item in full, plus the extra-item rate for everything else. */
export function parcelPostage(lines: { postage_pence: number; postage_extra_pence: number; quantity: number }[]): number {
  if (!lines.length) return 0;
  // Where two items share the highest postage, the one with the higher extra rate is the "first" item, which is cheaper for the buyer.
  const first = lines.reduce((a, b) => (b.postage_pence > a.postage_pence || (b.postage_pence === a.postage_pence && b.postage_extra_pence > a.postage_extra_pence) ? b : a));
  return first.postage_pence - first.postage_extra_pence + lines.reduce((n, l) => n + l.postage_extra_pence * l.quantity, 0);
}

/**
 * Mark an order as paid: reserve stock, flag the seller orders, empty the basket.
 * Safe to call more than once (the status guard makes repeat calls no-ops).
 */
export async function markOrderPaid(env: Env, orderId: number, paymentRef: string | null): Promise<boolean> {
  const db = env.DB;
  const claimed = await db
    .prepare("UPDATE orders SET status = 'paid', paid_at = datetime('now'), payment_ref = COALESCE(?, payment_ref) WHERE id = ? AND status = 'pending'")
    .bind(paymentRef, orderId)
    .run();
  if (!claimed.meta.changes) return false;

  const order = await db.prepare("SELECT cart_id FROM orders WHERE id = ?").bind(orderId).first<{ cart_id: string | null }>();
  const items = await db
    .prepare("SELECT oi.listing_id, oi.variation_id, oi.quantity FROM order_items oi JOIN shop_orders so ON so.id = oi.shop_order_id WHERE so.order_id = ?")
    .bind(orderId)
    .all<{ listing_id: number | null; variation_id: number | null; quantity: number }>();
  const shopOrders = await db.prepare("SELECT shop_id, discount_code FROM shop_orders WHERE order_id = ?").bind(orderId).all<{ shop_id: number; discount_code: string | null }>();

  const batch: D1PreparedStatement[] = [db.prepare("UPDATE shop_orders SET status = 'paid' WHERE order_id = ? AND status = 'pending'").bind(orderId)];
  for (const it of items.results) {
    if (it.listing_id) batch.push(db.prepare("UPDATE listings SET stock = MAX(stock - ?, 0) WHERE id = ?").bind(it.quantity, it.listing_id));
    if (it.variation_id) batch.push(db.prepare("UPDATE listing_variations SET stock = MAX(stock - ?, 0) WHERE id = ?").bind(it.quantity, it.variation_id));
  }
  for (const so of shopOrders.results) {
    if (so.discount_code) batch.push(db.prepare("UPDATE discount_codes SET uses = uses + 1 WHERE shop_id = ? AND code = ?").bind(so.shop_id, so.discount_code));
  }
  if (order?.cart_id) {
    batch.push(db.prepare("DELETE FROM cart_items WHERE cart_id = ?").bind(order.cart_id));
    batch.push(db.prepare("DELETE FROM cart_discounts WHERE cart_id = ?").bind(order.cart_id));
    batch.push(db.prepare("DELETE FROM cart_collect WHERE cart_id = ?").bind(order.cart_id));
    batch.push(db.prepare("DELETE FROM cart_express WHERE cart_id = ?").bind(order.cart_id));
  }
  await db.batch(batch);
  return true;
}

/**
 * Pay each seller their share of a paid order via Stripe Connect transfers.
 * The card-processing fee is split between sellers in proportion to their part of the order.
 */
export async function transferToSellers(env: Env, orderId: number, paymentIntentId: string) {
  const pi = await stripe(env, "GET", `/payment_intents/${paymentIntentId}`, { expand: { 0: "latest_charge.balance_transaction" } });
  const charge = pi.latest_charge;
  if (!charge?.id) return;
  const fee: number = charge.balance_transaction?.fee ?? 0;
  const order = await env.DB.prepare("SELECT total_pence FROM orders WHERE id = ?").bind(orderId).first<{ total_pence: number }>();
  if (!order) return;
  const { results } = await env.DB
    .prepare(
      `SELECT so.id, so.total_pence, s.stripe_account_id FROM shop_orders so JOIN shops s ON s.id = so.shop_id
       WHERE so.order_id = ? AND so.transfer_ref IS NULL`
    )
    .bind(orderId)
    .all<{ id: number; total_pence: number; stripe_account_id: string | null }>();
  for (const so of results) {
    if (!so.stripe_account_id) continue;
    const feeShare = Math.ceil((fee * so.total_pence) / order.total_pence);
    const amount = so.total_pence - feeShare;
    if (amount <= 0) continue;
    const tr = await stripe(
      env,
      "POST",
      "/transfers",
      { amount, currency: "gbp", destination: so.stripe_account_id, source_transaction: charge.id, transfer_group: `order_${orderId}`, metadata: { shop_order_id: so.id } },
      `transfer_so_${so.id}`
    );
    await env.DB.prepare("UPDATE shop_orders SET transfer_ref = ? WHERE id = ?").bind(tr.id, so.id).run();
  }
}

export async function unreadCount(c: Ctx): Promise<number> {
  const user = c.get("user");
  if (!user) return 0;
  const shop = c.get("shop");
  const row = await c.env.DB
    .prepare(
      `SELECT COUNT(*) AS n FROM messages m JOIN conversations cv ON cv.id = m.conversation_id
       WHERE m.read_at IS NULL AND m.sender_id != ?1 AND (cv.buyer_id = ?1 OR cv.shop_id = ?2)`
    )
    .bind(user.id, shop?.id ?? -1)
    .first<{ n: number }>();
  return row?.n ?? 0;
}
