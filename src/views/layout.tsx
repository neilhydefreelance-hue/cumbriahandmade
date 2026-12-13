import type { Child } from "hono/jsx";
import type { Ctx } from "../lib/util";
import { gbp } from "../lib/util";

export const CATEGORIES_NAV = [
  ["ceramics", "Ceramics"],
  ["textiles", "Textiles & Wool"],
  ["jewellery", "Jewellery"],
  ["woodwork", "Woodwork"],
  ["art-prints", "Art & Prints"],
  ["home", "Home & Candles"],
  ["food-drink", "Food & Drink"],
  ["gifts", "Cards & Gifts"],
] as const;

export function page(c: Ctx, title: string, body: Child, opts: { status?: number; wide?: boolean } = {}) {
  const user = c.get("user");
  const shop = c.get("shop");
  const flash = c.get("flash");
  const site = c.env.SITE_NAME;
  const demo = c.env.DEMO_PAYMENTS === "true" && !c.env.STRIPE_SECRET_KEY;
  return c.html(
    <html lang="en-GB">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{title ? `${title} | ${site}` : `${site} – crafts made by hand in Cumbria`}</title>
        <meta name="description" content="Buy handmade crafts direct from independent makers across Cumbria and the Lake District." />
        <link rel="stylesheet" href="/styles.css" />
        <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
      </head>
      <body>
        {demo && <div class="demo-bar">Demo mode: payments are simulated. No money is taken.</div>}
        <header class="site-header">
          <div class="wrap header-row">
            <a href="/" class="brand" aria-label={site}>
              <img class="brand-mark" src="/logo-icon.svg" alt="" width="44" height="44" />
              <span class="brand-name">Cumbria <b>Handmade</b></span>
            </a>
            <form action="/search" method="get" class="search" role="search">
              <input type="search" name="q" placeholder="Search for handmade things…" aria-label="Search" />
              <button type="submit">Search</button>
            </form>
            <nav class="user-nav" aria-label="Account">
              <a href="/events">Events</a>
              {user ? (
                <>
                  {user.role === "admin" && <a href="/admin">Admin</a>}
                  {shop ? <a href={shop.status === "approved" ? "/seller" : "/sell/status"}>My shop</a> : <a href="/sell">Sell</a>}
                  <a href="/account/favourites">Favourites</a>
                  <a href="/account">Account</a>
                </>
              ) : (
                <>
                  <a href="/sell">Sell</a>
                  <a href="/login">Sign in</a>
                </>
              )}
              <a href="/basket" class="basket-link">
                Basket{c.get("cartCount") > 0 && <span class="badge">{c.get("cartCount")}</span>}
              </a>
            </nav>
          </div>
          <nav class="cat-nav" aria-label="Categories">
            <div class="wrap">
              {CATEGORIES_NAV.map(([slug, name]) => (
                <a href={`/c/${slug}`}>{name}</a>
              ))}
            </div>
          </nav>
        </header>
        <main class={opts.wide ? "wrap wide" : "wrap"}>
          {flash && (
            <div class={`flash ${flash.kind}`} role="status">
              {flash.text}
            </div>
          )}
          {body}
        </main>
        <footer class="site-footer">
          <div class="wrap footer-row">
            <div>
              <b>{site}</b>
              <p>Handmade by independent makers across Cumbria and the Lake District.</p>
            </div>
            <div>
              <b>Buy</b>
              <a href="/search">All items</a>
              <a href="/shops">Our makers</a>
              <a href="/events">Events</a>
              <a href="/help/buying">Delivery &amp; returns</a>
            </div>
            <div>
              <b>Sell</b>
              <a href="/sell">Open a shop</a>
              <a href="/help/selling">Seller guide &amp; fees</a>
            </div>
            <div>
              <b>About</b>
              <a href="/help/about">About us</a>
              <a href="/help/terms">Terms</a>
              <a href="/help/privacy">Privacy</a>
            </div>
          </div>
        </footer>
      </body>
    </html>,
    (opts.status ?? 200) as any
  );
}

export type CardListing = {
  id: number;
  title: string;
  price_pence: number;
  sale_price_pence: number | null;
  price_varies?: number;
  stock: number;
  shop_name: string;
  shop_slug: string;
  image_key: string | null;
  rating?: number | null;
  review_count?: number;
};

/** SQL fragment selecting the fields a listing card needs. Alias: l = listings, s = shops. */
export const CARD_SELECT = `l.id, l.title, l.price_pence, l.sale_price_pence, l.price_varies, l.stock, s.name AS shop_name, s.slug AS shop_slug,
  (SELECT r2_key FROM listing_images i WHERE i.listing_id = l.id ORDER BY position, id LIMIT 1) AS image_key,
  (SELECT AVG(rating) FROM reviews r WHERE r.listing_id = l.id) AS rating,
  (SELECT COUNT(*) FROM reviews r WHERE r.listing_id = l.id) AS review_count`;

export const Img = ({ k, alt, cls }: { k: string | null; alt: string; cls?: string }) =>
  k ? <img src={`/img/${k}`} alt={alt} class={cls} loading="lazy" /> : <div class={`noimg ${cls ?? ""}`} role="img" aria-label={alt}><span>No photo yet</span></div>;

/** A shop's logo, or the first letter of its name when it has none. */
export const ShopMark = ({ name, logo, big }: { name: string; logo?: string | null; big?: boolean }) =>
  logo ? <img class={`avatar logo ${big ? "big" : ""}`} src={`/img/${logo}`} alt="" loading="lazy" /> : <span class={`avatar ${big ? "big" : ""}`}>{name.slice(0, 1).toUpperCase()}</span>;

export const Price = ({ price, sale, from }: { price: number; sale: number | null; from?: boolean }) =>
  from ? (
    <span class="price">
      <b>From {gbp(price)}</b>
    </span>
  ) : sale && sale < price ? (
    <span class="price">
      <b class="sale">{gbp(sale)}</b> <s>{gbp(price)}</s>
    </span>
  ) : (
    <span class="price">
      <b>{gbp(price)}</b>
    </span>
  );

export const Stars = ({ rating, count }: { rating: number | null | undefined; count?: number }) => {
  if (!rating) return <></>;
  const full = Math.round(rating);
  return (
    <span class="stars" aria-label={`${rating.toFixed(1)} out of 5`}>
      <span aria-hidden="true">{"★".repeat(full)}<i>{"★".repeat(5 - full)}</i></span>
      {count !== undefined && <small> ({count})</small>}
    </span>
  );
};

export type ReviewRow = { rating: number; body: string; created_at: string; name: string; title?: string | null; reply?: string | null; replied_at?: string | null };

/** A public review, with the maker's reply underneath when there is one. */
export const Review = ({ r, shopName, date }: { r: ReviewRow; shopName: string; date: (iso: string | null) => string }) => (
  <div class="review">
    <Stars rating={r.rating} /> <b>{r.name.split(" ")[0]}</b>
    {r.title && <> on {r.title}</>} <small>{date(r.created_at)}</small>
    {r.body && <p>{r.body}</p>}
    {r.reply && (
      <div class="reply">
        <b>Reply from {shopName}</b> <small>{date(r.replied_at ?? null)}</small>
        <p>{r.reply}</p>
      </div>
    )}
  </div>
);

export const Card = ({ l }: { l: CardListing }) => (
  <a class="card" href={`/item/${l.id}`}>
    <Img k={l.image_key} alt={l.title} cls="card-img" />
    <div class="card-body">
      <span class="card-title">{l.title}</span>
      <span class="card-shop">{l.shop_name}</span>
      <Stars rating={l.rating} count={l.review_count} />
      <Price price={l.price_pence} sale={l.sale_price_pence} from={!!l.price_varies} />
      {l.stock === 0 && <span class="tag muted">Sold out</span>}
    </div>
  </a>
);

export const Grid = ({ items, empty }: { items: CardListing[]; empty?: string }) =>
  items.length ? (
    <div class="grid">
      {items.map((l) => (
        <Card l={l} />
      ))}
    </div>
  ) : (
    <p class="empty">{empty ?? "Nothing here yet."}</p>
  );

export const Field = (p: {
  label: string;
  name: string;
  type?: string;
  value?: string | number | null;
  required?: boolean;
  hint?: string;
  rows?: number;
  autocomplete?: string;
  maxlength?: number;
  placeholder?: string;
  step?: string;
  min?: string;
}) => (
  <label class="field">
    <span>{p.label}</span>
    {p.rows ? (
      <textarea name={p.name} rows={p.rows} required={p.required} maxlength={p.maxlength} placeholder={p.placeholder}>
        {p.value ?? ""}
      </textarea>
    ) : (
      <input
        type={p.type ?? "text"}
        name={p.name}
        value={p.value ?? ""}
        required={p.required}
        autocomplete={p.autocomplete}
        maxlength={p.maxlength}
        placeholder={p.placeholder}
        step={p.step}
        min={p.min}
      />
    )}
    {p.hint && <small>{p.hint}</small>}
  </label>
);

export const StatusTag = ({ s }: { s: string }) => {
  const cls = ["paid", "approved", "active", "trialing", "dispatched"].includes(s) ? "good" : ["pending", "draft", "none"].includes(s) ? "warn" : "bad";
  const label: Record<string, string> = { trialing: "free trial", none: "not started", past_due: "payment overdue" };
  return <span class={`tag ${cls}`}>{label[s] ?? s}</span>;
};
