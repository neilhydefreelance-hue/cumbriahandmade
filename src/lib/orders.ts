import type { Ctx, Env } from "./util";
import { SHOP_LIVE_SQL } from "./util";
import { stripe } from "./stripe";

export type CartLine = {
  listing_id: number;
  title: string;
  quantity: number;
  stock: number;
  unit_pence: number;
  line_pence: number;
  postage_pence: number;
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
};

export type Cart = { groups: CartGroup[]; total_pence: number; count: number };

/**
 * Build the basket from the database, priced at current prices.
 * Only buyable items are included (active listing, live shop, in stock); quantities are capped at stock.
 * Postage: the highest single postage charge among a shop's items (sellers post one parcel per order).
 */
export async function loadCart(db: D1Database, cartId: string | null): Promise<Cart> {
  if (!cartId) return { groups: [], total_pence: 0, count: 0 };
  const { results } = await db
    .prepare(
      `SELECT ci.listing_id, ci.quantity, l.title, l.stock, l.price_pence, l.sale_price_pence, l.postage_pence,
              s.id AS shop_id, s.name AS shop_name, s.slug AS shop_slug,
              (SELECT r2_key FROM listing_images i WHERE i.listing_id = l.id ORDER BY position, id LIMIT 1) AS image_key
       FROM cart_items ci JOIN listings l ON l.id = ci.listing_id JOIN shops s ON s.id = l.shop_id
       WHERE ci.cart_id = ? AND l.status = 'active' AND l.stock > 0 AND ${SHOP_LIVE_SQL}
       ORDER BY s.name, ci.updated_at`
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

  const groups = new Map<number, CartGroup>();
  for (const r of results) {
    const quantity = Math.min(r.quantity, r.stock);
    const unit = r.sale_price_pence && r.sale_price_pence < r.price_pence ? r.sale_price_pence : r.price_pence;
    let g = groups.get(r.shop_id);
    if (!g) {
      g = { shop_id: r.shop_id, shop_name: r.shop_name, shop_slug: r.shop_slug, lines: [], items_pence: 0, postage_pence: 0, discount_pence: 0, discount_code: null, discount_note: null, total_pence: 0 };
      groups.set(r.shop_id, g);
    }
    g.lines.push({ listing_id: r.listing_id, title: r.title, quantity, stock: r.stock, unit_pence: unit, line_pence: unit * quantity, postage_pence: r.postage_pence, image_key: r.image_key });
    g.items_pence += unit * quantity;
    g.postage_pence = Math.max(g.postage_pence, r.postage_pence);
  }

  const now = new Date().toISOString();
  let total = 0;
  let count = 0;
  for (const g of groups.values()) {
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
  return { groups: [...groups.values()], total_pence: total, count };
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
    .prepare("SELECT oi.listing_id, oi.quantity FROM order_items oi JOIN shop_orders so ON so.id = oi.shop_order_id WHERE so.order_id = ?")
    .bind(orderId)
    .all<{ listing_id: number | null; quantity: number }>();
  const shopOrders = await db.prepare("SELECT shop_id, discount_code FROM shop_orders WHERE order_id = ?").bind(orderId).all<{ shop_id: number; discount_code: string | null }>();

  const batch: D1PreparedStatement[] = [db.prepare("UPDATE shop_orders SET status = 'paid' WHERE order_id = ? AND status = 'pending'").bind(orderId)];
  for (const it of items.results) {
    if (it.listing_id) batch.push(db.prepare("UPDATE listings SET stock = MAX(stock - ?, 0) WHERE id = ?").bind(it.quantity, it.listing_id));
  }
  for (const so of shopOrders.results) {
    if (so.discount_code) batch.push(db.prepare("UPDATE discount_codes SET uses = uses + 1 WHERE shop_id = ? AND code = ?").bind(so.shop_id, so.discount_code));
  }
  if (order?.cart_id) {
    batch.push(db.prepare("DELETE FROM cart_items WHERE cart_id = ?").bind(order.cart_id));
    batch.push(db.prepare("DELETE FROM cart_discounts WHERE cart_id = ?").bind(order.cart_id));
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
