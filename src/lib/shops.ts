import type { Env, Shop } from "./util";
import { demoMode } from "./util";
import { StripeError, stripe } from "./stripe";

/**
 * Deleting a shop clears everything about it except its row and name, because orders, reviews and refunds
 * point to them. The web address is swapped for one starting "~", which slugify() can never produce, so that
 * marks the shop as deleted and frees the old address.
 */
export const SHOP_NOT_DELETED_SQL = "s.slug NOT LIKE '~%'";
export const shopDeleted = (s: { slug: string }) => s.slug.startsWith("~");
export const isDeletedSlug = (slug: string) => slug.startsWith("~");

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Anything still owed to a buyer. A shop cannot be deleted until these are dealt with. */
export async function deletionBlockers(db: D1Database, shopId: number): Promise<string[]> {
  const n = (await db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM shop_orders so WHERE so.shop_id = ?1 AND so.status = 'paid'
           AND NOT EXISTS (SELECT 1 FROM cases k WHERE k.shop_order_id = so.id AND k.refund_status = 'sent')) AS unsent,
         (SELECT COUNT(*) FROM cases k WHERE k.shop_id = ?1 AND (k.status != 'closed' OR k.refund_status IN ('awaiting_return', 'due'))) AS cases,
         (SELECT COUNT(*) FROM shop_orders so JOIN orders o ON o.id = so.order_id
           WHERE so.shop_id = ?1 AND o.status = 'pending' AND o.created_at > datetime('now', '-1 day')) AS paying`
    )
    .bind(shopId)
    .first<{ unsent: number; cases: number; paying: number }>())!;
  const out: string[] = [];
  if (n.unsent) out.push(`${plural(n.unsent, "paid order has", "paid orders have")} not been sent or collected`);
  if (n.cases) out.push(`${plural(n.cases, "return, dispute or refund is", "returns, disputes or refunds are")} not finished`);
  // Stripe payment pages stay open for 24 hours, so a buyer could still pay.
  if (n.paying) out.push(`${plural(n.paying, "checkout was", "checkouts were")} started in the last 24 hours and could still be paid`);
  return out;
}

/** Stop the maker being billed. Throws if Stripe could not confirm it, so the shop is left alone. */
async function cancelMembership(env: Env, shop: Shop) {
  const id = shop.stripe_subscription_id;
  if (!id || demoMode(env)) return;
  const path = `/subscriptions/${encodeURIComponent(id)}`;
  let sub: any;
  try {
    sub = await stripe(env, "GET", path);
  } catch (e) {
    if (e instanceof StripeError && /no such subscription/i.test(e.message)) return;
    throw e;
  }
  if (!["canceled", "incomplete_expired"].includes(sub.status)) await stripe(env, "DELETE", path);
}

/** Delete a shop for good. Check deletionBlockers() first. Returns the stored photos and videos to remove. */
export async function deleteShop(env: Env, shop: Shop): Promise<string[]> {
  await cancelMembership(env, shop);
  const db = env.DB;
  const files = await db
    .prepare(
      `SELECT i.r2_key AS k FROM listing_images i JOIN listings l ON l.id = i.listing_id WHERE l.shop_id = ?1
       UNION SELECT video_key FROM listings WHERE shop_id = ?1 AND video_key IS NOT NULL
       UNION SELECT logo_key FROM shops WHERE id = ?1 AND logo_key IS NOT NULL
       UNION SELECT banner_key FROM shops WHERE id = ?1 AND banner_key IS NOT NULL
       UNION SELECT maker_photo_key FROM shops WHERE id = ?1 AND maker_photo_key IS NOT NULL`
    )
    .bind(shop.id)
    .all<{ k: string }>();
  const byShop = (sql: string) => db.prepare(sql).bind(shop.id);
  await db.batch([
    // Baskets, favourites, photos and variations go with the listings; order lines and reviews keep their own copy of the title.
    byShop("DELETE FROM listings WHERE shop_id = ?"),
    byShop("DELETE FROM discount_codes WHERE shop_id = ?"),
    byShop("DELETE FROM cart_discounts WHERE shop_id = ?"),
    byShop("DELETE FROM cart_collect WHERE shop_id = ?"),
    byShop("DELETE FROM cart_express WHERE shop_id = ?"),
    byShop("DELETE FROM shop_favourites WHERE shop_id = ?"),
    byShop("DELETE FROM shop_appearances WHERE shop_id = ?"),
    // The Stripe ids stay: they tie past sales to their payouts, and stop a second free trial.
    byShop(
      `UPDATE shops SET slug = '~deleted-' || id, status = 'suspended', payouts_ready = 0,
         subscription_status = CASE subscription_status WHEN 'none' THEN 'none' ELSE 'canceled' END,
         tagline = '', description = '', location = '', application = '', admin_note = '', contact_email = '', social_json = '',
         maker_name = '', maker_bio = '', delivery_info = '', dispatch_days = NULL, collection_enabled = 0, collection_info = '',
         logo_key = NULL, banner_key = NULL, maker_photo_key = NULL, design_style = 'classic', accent_color = NULL, bg_color = NULL, text_color = NULL
       WHERE id = ?`
    ),
  ]);
  return files.results.map((f) => f.k);
}
