/** Shop membership plans: a monthly price and how many listings can be on sale at once. */

export type Plan = { key: string; name: string; pence: number; limit: number | null };

export const PLANS: Plan[] = [
  { key: "starter", name: "Starter", pence: 500, limit: 50 },
  { key: "maker", name: "Maker", pence: 1000, limit: 100 },
  { key: "studio", name: "Studio", pence: 2000, limit: 250 },
  { key: "unlimited", name: "Unlimited", pence: 4000, limit: null },
];

export const planByKey = (key: unknown): Plan | null => PLANS.find((p) => p.key === key) ?? null;
/** A shop's plan; shops from before plans existed are on the first one. */
export const planOf = (shop: { plan?: string | null }): Plan => planByKey(shop.plan) ?? PLANS[0];
export const limitText = (p: Plan) => (p.limit === null ? "Unlimited listings" : `Up to ${p.limit} listings`);

/** Listings that count towards the plan: those on sale. Drafts are free. */
export async function activeListings(db: D1Database, shopId: number): Promise<number> {
  return (await db.prepare("SELECT COUNT(*) AS n FROM listings WHERE shop_id = ? AND status = 'active'").bind(shopId).first<{ n: number }>())?.n ?? 0;
}
