import { Hono } from "hono";
import type { Env, Vars, Shop } from "../lib/util";
import { SHOP_LIVE_SQL, fmtDate, gbp, int, setFlash, shopIsLive, str } from "../lib/util";
import { CARD_SELECT, CATEGORIES_NAV, Grid, Img, Price, Review, ShopMark, Stars, page, type CardListing } from "../views/layout";
import { shopTheme } from "../lib/design";

const app = new Hono<{ Bindings: Env; Variables: Vars }>();
const LIVE = `l.status = 'active' AND ${SHOP_LIVE_SQL}`;

app.get("/", async (c) => {
  const db = c.env.DB;
  const [latest, shops] = await Promise.all([
    db.prepare(`SELECT ${CARD_SELECT} FROM listings l JOIN shops s ON s.id = l.shop_id WHERE ${LIVE} ORDER BY l.created_at DESC, l.id DESC LIMIT 12`).all<CardListing>(),
    db.prepare(`SELECT s.name, s.slug, s.tagline, s.location, s.logo_key FROM shops s WHERE ${SHOP_LIVE_SQL} ORDER BY s.created_at DESC LIMIT 4`).all<any>(),
  ]);
  return page(
    c,
    "",
    <>
      <section class="hero">
        <div>
          <h1>Made by hand in Cumbria</h1>
          <p>Pottery, wool, woodwork, jewellery and more, bought direct from independent makers across the Lake District and beyond.</p>
          <div class="actions">
            <a class="btn" href="/search">Browse everything</a>
            <a class="btn ghost" href="/sell">Sell your craft</a>
          </div>
        </div>
      </section>
      <section>
        <h2>Shop by category</h2>
        <div class="cats">
          {CATEGORIES_NAV.map(([slug, name]) => (
            <a href={`/c/${slug}`} class="cat-tile">
              {name}
            </a>
          ))}
        </div>
      </section>
      <section>
        <h2>Newly listed</h2>
        <Grid items={latest.results} empty="The first makers are setting up their shops. Check back soon." />
      </section>
      {shops.results.length > 0 && (
        <section>
          <h2>Meet the makers</h2>
          <div class="shop-row">
            {shops.results.map((s) => (
              <a class="shop-tile" href={`/shop/${s.slug}`}>
                <ShopMark name={s.name} logo={s.logo_key} />
                <b>{s.name}</b>
                <span>{s.tagline}</span>
                {s.location && <small>{s.location}</small>}
              </a>
            ))}
          </div>
        </section>
      )}
    </>
  );
});

const SORTS: Record<string, string> = {
  new: "l.created_at DESC, l.id DESC",
  low: "COALESCE(l.sale_price_pence, l.price_pence) ASC",
  high: "COALESCE(l.sale_price_pence, l.price_pence) DESC",
};

async function browse(c: any, opts: { title: string; categorySlug?: string }) {
  const q = str(c.req.query("q"), 80);
  const sort = SORTS[c.req.query("sort") ?? ""] ? c.req.query("sort")! : "new";
  const pageNo = Math.max(1, int(c.req.query("page")) || 1);
  const per = 24;
  const where = [LIVE];
  const args: unknown[] = [];
  if (opts.categorySlug) {
    where.push("l.category_id = (SELECT id FROM categories WHERE slug = ?)");
    args.push(opts.categorySlug);
  }
  if (q) {
    where.push("(l.title LIKE ? ESCAPE '\\' OR l.description LIKE ? ESCAPE '\\' OR s.name LIKE ? ESCAPE '\\')");
    const like = "%" + q.replace(/[\\%_]/g, "\\$&") + "%";
    args.push(like, like, like);
  }
  const { results } = await c.env.DB.prepare(
    `SELECT ${CARD_SELECT} FROM listings l JOIN shops s ON s.id = l.shop_id WHERE ${where.join(" AND ")} ORDER BY ${SORTS[sort]} LIMIT ? OFFSET ?`
  )
    .bind(...args, per + 1, (pageNo - 1) * per)
    .all();
  const items = results as CardListing[];
  const hasMore = items.length > per;
  const base = new URLSearchParams();
  if (q) base.set("q", q);
  if (sort !== "new") base.set("sort", sort);
  const link = (p: number) => {
    const u = new URLSearchParams(base);
    if (p > 1) u.set("page", String(p));
    const s = u.toString();
    return s ? `?${s}` : "?";
  };
  return page(
    c,
    opts.title,
    <>
      <div class="page-head">
        <h1>{q ? `Results for “${q}”` : opts.title}</h1>
        <form method="get" class="inline">
          {q && <input type="hidden" name="q" value={q} />}
          <label>
            Sort by{" "}
            <select name="sort" onchange="this.form.submit()">
              <option value="new" selected={sort === "new"}>Newest</option>
              <option value="low" selected={sort === "low"}>Price: low to high</option>
              <option value="high" selected={sort === "high"}>Price: high to low</option>
            </select>
          </label>
          <noscript><button class="btn small">Sort</button></noscript>
        </form>
      </div>
      <Grid items={items.slice(0, per)} empty={q ? "No items match your search." : "No items in this category yet."} />
      <div class="pager">
        {pageNo > 1 && <a class="btn ghost" href={link(pageNo - 1)}>Previous</a>}
        {hasMore && <a class="btn ghost" href={link(pageNo + 1)}>Next</a>}
      </div>
    </>
  );
}

app.get("/search", (c) => browse(c, { title: "All items" }));

app.get("/c/:slug", async (c) => {
  const cat = await c.env.DB.prepare("SELECT name, slug FROM categories WHERE slug = ?").bind(c.req.param("slug")).first<{ name: string; slug: string }>();
  if (!cat) return c.notFound();
  return browse(c, { title: cat.name, categorySlug: cat.slug });
});

app.get("/item/:id", async (c) => {
  const id = int(c.req.param("id"));
  const user = c.get("user");
  const myShop = c.get("shop");
  const l = await c.env.DB.prepare(
    `SELECT l.*, c.name AS category_name, c.slug AS category_slug FROM listings l LEFT JOIN categories c ON c.id = l.category_id WHERE l.id = ?`
  )
    .bind(id)
    .first<any>();
  if (!l || l.status === "removed") return c.notFound();
  const shop = (await c.env.DB.prepare("SELECT * FROM shops WHERE id = ?").bind(l.shop_id).first<Shop>())!;
  const isOwner = myShop?.id === shop.id;
  const visible = l.status === "active" && shopIsLive(shop);
  if (!visible && !isOwner && user?.role !== "admin") return c.notFound();

  const [images, reviews, fav, more] = await Promise.all([
    c.env.DB.prepare("SELECT r2_key FROM listing_images WHERE listing_id = ? ORDER BY position, id").bind(id).all<{ r2_key: string }>(),
    c.env.DB.prepare("SELECT r.rating, r.body, r.created_at, r.reply, r.replied_at, u.name FROM reviews r JOIN users u ON u.id = r.user_id WHERE r.listing_id = ? ORDER BY r.id DESC LIMIT 20").bind(id).all<any>(),
    user ? c.env.DB.prepare("SELECT 1 AS x FROM favourites WHERE user_id = ? AND listing_id = ?").bind(user.id, id).first() : null,
    c.env.DB.prepare(`SELECT ${CARD_SELECT} FROM listings l JOIN shops s ON s.id = l.shop_id WHERE ${LIVE} AND l.shop_id = ? AND l.id != ? ORDER BY l.id DESC LIMIT 4`).bind(shop.id, id).all<CardListing>(),
  ]);
  const avg = reviews.results.length ? reviews.results.reduce((n, r) => n + r.rating, 0) / reviews.results.length : null;

  return page(
    c,
    l.title,
    <>
      {!visible && <div class="flash err">Preview only: buyers cannot see this item yet ({l.status === "draft" ? "it is a draft" : "your shop is not live"}).</div>}
      <div class="item">
        <div class="gallery">
          <Img k={images.results[0]?.r2_key ?? null} alt={l.title} cls="main-img" />
          {images.results.length > 1 && (
            <div class="thumbs">
              {images.results.map((im) => (
                <a href={`/img/${im.r2_key}`} target="_blank" rel="noopener">
                  <img src={`/img/${im.r2_key}`} alt="" loading="lazy" />
                </a>
              ))}
            </div>
          )}
          {l.video_key && (
            <video class="item-video" src={`/img/${l.video_key}`} controls preload="metadata" playsinline aria-label={`Video of ${l.title}`}></video>
          )}
        </div>
        <div class="item-info">
          {l.category_name && <a class="crumb" href={`/c/${l.category_slug}`}>{l.category_name}</a>}
          <h1>{l.title}</h1>
          <p class="by">
            by <a href={`/shop/${shop.slug}`}>{shop.name}</a>
            {shop.location && <> · {shop.location}</>} <Stars rating={avg} count={reviews.results.length} />
          </p>
          <div class="big-price">
            <Price price={l.price_pence} sale={l.sale_price_pence} />
          </div>
          <p class="muted">{l.postage_pence ? `+ ${gbp(l.postage_pence)} UK postage` : "Free UK postage"}</p>
          {l.stock > 0 ? (
            <form method="post" action="/basket/add" class="buy">
              <input type="hidden" name="listing_id" value={l.id} />
              <label>
                Quantity{" "}
                <select name="quantity">
                  {Array.from({ length: Math.min(l.stock, 10) }, (_, i) => (
                    <option value={i + 1}>{i + 1}</option>
                  ))}
                </select>
              </label>
              <button class="btn" disabled={!visible}>Add to basket</button>
              {l.stock <= 3 && <span class="tag warn">Only {l.stock} left</span>}
            </form>
          ) : (
            <p class="tag muted">Sold out</p>
          )}
          <div class="actions">
            <form method="post" action={`/favourites/${l.id}`}>
              <button class="btn ghost small">{fav ? "♥ Saved to favourites" : "♡ Add to favourites"}</button>
            </form>
            {!isOwner && <a class="btn ghost small" href={`/messages/new?shop=${shop.id}&listing=${l.id}`}>Message the maker</a>}
          </div>
          <h2>About this item</h2>
          <div class="prose">{l.description.split(/\n{2,}/).map((p: string) => <p>{p}</p>)}</div>
        </div>
      </div>
      <section>
        <h2>Reviews {reviews.results.length > 0 && <Stars rating={avg} count={reviews.results.length} />}</h2>
        {reviews.results.length === 0 && <p class="empty">No reviews yet.</p>}
        {reviews.results.map((r) => (
          <Review r={r} shopName={shop.name} date={fmtDate} />
        ))}
      </section>
      {more.results.length > 0 && (
        <section>
          <h2>More from {shop.name}</h2>
          <Grid items={more.results} />
        </section>
      )}
    </>
  );
});

app.get("/shops", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT s.name, s.slug, s.tagline, s.location, s.logo_key, (SELECT COUNT(*) FROM listings l WHERE l.shop_id = s.id AND l.status = 'active') AS n
     FROM shops s WHERE ${SHOP_LIVE_SQL} ORDER BY s.name`
  ).all<any>();
  return page(
    c,
    "Our makers",
    <>
      <h1>Our makers</h1>
      {results.length === 0 && <p class="empty">The first makers are setting up their shops.</p>}
      <div class="shop-row">
        {results.map((s) => (
          <a class="shop-tile" href={`/shop/${s.slug}`}>
            <ShopMark name={s.name} logo={s.logo_key} />
            <b>{s.name}</b>
            <span>{s.tagline}</span>
            <small>
              {s.location && `${s.location} · `}
              {s.n} item{s.n === 1 ? "" : "s"}
            </small>
          </a>
        ))}
      </div>
    </>
  );
});

app.get("/shop/:slug", async (c) => {
  const shop = await c.env.DB.prepare("SELECT * FROM shops WHERE slug = ?").bind(c.req.param("slug")).first<Shop>();
  const isOwner = shop && c.get("shop")?.id === shop.id;
  if (!shop || (!shopIsLive(shop) && !isOwner && c.get("user")?.role !== "admin")) return c.notFound();
  const [items, rating, reviews] = await Promise.all([
    c.env.DB.prepare(`SELECT ${CARD_SELECT} FROM listings l JOIN shops s ON s.id = l.shop_id WHERE l.status = 'active' AND l.shop_id = ? ORDER BY l.id DESC LIMIT 60`).bind(shop.id).all<CardListing>(),
    c.env.DB.prepare("SELECT AVG(rating) AS avg, COUNT(*) AS n FROM reviews WHERE shop_id = ?").bind(shop.id).first<{ avg: number | null; n: number }>(),
    c.env.DB.prepare(
      `SELECT r.rating, r.body, r.created_at, r.reply, r.replied_at, u.name, oi.title FROM reviews r JOIN users u ON u.id = r.user_id JOIN order_items oi ON oi.id = r.order_item_id
       WHERE r.shop_id = ? ORDER BY r.id DESC LIMIT 6`
    ).bind(shop.id).all<any>(),
  ]);
  const theme = shopTheme(shop);
  return page(
    c,
    shop.name,
    <>
      {!shopIsLive(shop) && <div class="flash err">Preview only: this shop is not visible to buyers yet.</div>}
      {isOwner && <p class="owner-bar">This is your shop page. <a href="/seller/design">Change its design</a></p>}
      <div class={`shop-theme shop-style-${theme.style}`} style={theme.cssVars}>
      <div class="shop-head">
        <ShopMark name={shop.name} logo={shop.logo_key} big />
        <div>
          <h1>{shop.name}</h1>
          <p>{shop.tagline}</p>
          <p class="muted">
            {shop.location && <>{shop.location} · </>}Selling since {fmtDate(shop.created_at)} <Stars rating={rating?.avg} count={rating?.n} />
          </p>
        </div>
        {!isOwner && <a class="btn ghost" href={`/messages/new?shop=${shop.id}`}>Message the maker</a>}
      </div>
      {shop.description && <div class="prose">{shop.description.split(/\n{2,}/).map((p) => <p>{p}</p>)}</div>}
      {shop.maker_bio && (
        <section class="maker">
          {shop.maker_photo_key && <img class="maker-photo" src={`/img/${shop.maker_photo_key}`} alt={shop.maker_name || shop.name} loading="lazy" />}
          <div>
            <h2>Meet the maker</h2>
            {shop.maker_name && <p class="maker-name">{shop.maker_name}</p>}
            <div class="prose">{shop.maker_bio.split(/\n{2,}/).map((p) => <p>{p}</p>)}</div>
          </div>
        </section>
      )}
      <h2>Items</h2>
      <Grid items={items.results} empty="This shop has no items listed yet." />
      {reviews.results.length > 0 && (
        <section>
          <h2>Recent reviews</h2>
          {reviews.results.map((r) => (
            <Review r={r} shopName={shop.name} date={fmtDate} />
          ))}
        </section>
      )}
      </div>
    </>
  );
});

app.post("/favourites/:id", async (c) => {
  const user = c.get("user");
  const id = int(c.req.param("id"));
  if (!user) return c.redirect("/login?next=" + encodeURIComponent(`/item/${id}`));
  const removed = await c.env.DB.prepare("DELETE FROM favourites WHERE user_id = ? AND listing_id = ?").bind(user.id, id).run();
  if (!removed.meta.changes) {
    const exists = await c.env.DB.prepare("SELECT 1 AS x FROM listings WHERE id = ?").bind(id).first();
    if (!exists) return c.notFound();
    await c.env.DB.prepare("INSERT OR IGNORE INTO favourites (user_id, listing_id) VALUES (?, ?)").bind(user.id, id).run();
    setFlash(c, "ok", "Saved to your favourites.");
  } else setFlash(c, "ok", "Removed from your favourites.");
  const back = c.req.header("referer");
  const path = back && new URL(back).origin === new URL(c.req.url).origin ? new URL(back).pathname : `/item/${id}`;
  return c.redirect(path);
});

// Uploaded photos are stored in R2 and served from here.
app.get("/img/*", async (c) => {
  const key = c.req.path.slice("/img/".length);
  if (!/^[a-z0-9/_.-]+$/i.test(key) || key.includes("..")) return c.notFound();
  // Videos are fetched in pieces (Range requests); phones will not play them otherwise.
  const wantsRange = /^bytes=\d*-\d*$/.test(c.req.header("range") ?? "");
  let obj: R2ObjectBody | null;
  try {
    obj = await c.env.IMAGES.get(key, wantsRange ? { range: c.req.raw.headers } : undefined);
  } catch {
    return new Response("Range not satisfiable", { status: 416 });
  }
  if (!obj) return c.notFound();
  const headers: Record<string, string> = {
    "Content-Type": obj.httpMetadata?.contentType ?? "application/octet-stream",
    "Cache-Control": "public, max-age=31536000, immutable",
    "X-Content-Type-Options": "nosniff",
    "Accept-Ranges": "bytes",
  };
  const range = obj.range as { offset?: number; length?: number } | undefined;
  if (wantsRange && range && typeof range.offset === "number" && typeof range.length === "number" && range.length < obj.size) {
    headers["Content-Range"] = `bytes ${range.offset}-${range.offset + range.length - 1}/${obj.size}`;
    headers["Content-Length"] = String(range.length);
    return new Response(obj.body, { status: 206, headers });
  }
  return new Response(obj.body, { headers });
});

const HELP: Record<string, { title: string; body: any }> = {
  about: {
    title: "About Cumbria Handmade",
    body: (
      <>
        <p>Cumbria Handmade is an online marketplace for crafts made by hand in Cumbria. Every shop is run by an independent maker, and every maker is approved by us before they can sell.</p>
        <p>When you buy here, your money goes to the person who made your item.</p>
      </>
    ),
  },
  buying: {
    title: "Delivery & returns",
    body: (
      <>
        <h2>Delivery</h2>
        <p>Items are posted by the maker to UK addresses. Postage is shown on each item; if you buy several items from one shop you pay that shop's highest single postage charge once.</p>
        <h2>Returns</h2>
        <p>Under UK consumer law you can usually cancel an online order within 14 days of receiving it, except for personalised or perishable goods. Message the maker from your order page to arrange a return.</p>
        <p class="muted">Placeholder text: have this reviewed before launch.</p>
      </>
    ),
  },
  selling: {
    title: "Seller guide & fees",
    body: (
      <>
        <h2>Who can sell</h2>
        <p>Makers based in Cumbria selling items they make themselves. Apply for a shop and we will review your application.</p>
        <h2>What it costs</h2>
        <p>Your first 3 months are free. After that a shop is £5 a month. We take no commission and charge no listing fees. Card-processing fees charged by the payment provider are deducted from each sale.</p>
        <h2>Getting paid</h2>
        <p>Payments from buyers are paid out to your bank account by our payment provider, Stripe, which will ask you to verify your identity when you set up payouts.</p>
        <p><a class="btn" href="/sell">Apply to open a shop</a></p>
      </>
    ),
  },
  "stall-terms": {
    title: "Stall booking terms and conditions",
    body: (
      <>
        <p>These terms apply when you book a stall at an event listed on Cumbria Handmade. By booking a stall you agree to them. “We” and “us” means Cumbria Handmade, the organiser of the event; “you” means the person or business booking the stall.</p>
        <h2>1. Booking and payment</h2>
        <p>You need a Cumbria Handmade account to book. Each account can book one stall at each event.</p>
        <p>The stall fee shown on the event page is payable in full by card when you book. A stall is held for 30 minutes while you pay; if payment is not completed in that time the stall is released and may be booked by someone else.</p>
        <p>Your booking is confirmed only when you receive our confirmation email with a booking reference. The contact details you give must be correct, as we use them to send you information about the event.</p>
        <h2>2. What you may sell</h2>
        <p>Everything on your stall must be made by you. Bought-in or mass-produced goods may not be sold. You must tell us accurately what you will sell when you book, and sell only those kinds of goods on the day.</p>
        <p>Your goods must be safe, lawful and correctly labelled. If you sell food, drink, cosmetics, candles, toys or other regulated goods, you are responsible for meeting the rules that apply to them, including registration with your local council where it is required.</p>
        <p>We may refuse or cancel a booking if the goods do not fit the event or do not meet these terms.</p>
        <h2>3. Insurance</h2>
        <p>You must hold your own public liability insurance, and product liability insurance where it is relevant to what you sell, for the day of the event. We may ask to see proof before or at the event.</p>
        <h2>4. If you cancel</h2>
        <p>To cancel, contact us and quote your booking reference.</p>
        <p>If you cancel 14 days or more before the event, we will refund your stall fee in full. If you cancel less than 14 days before the event, or do not attend, the stall fee is not refundable.</p>
        <p>A booking is for you and cannot be passed to, or shared with, someone else without our agreement.</p>
        <h2>5. If we cancel or change the event</h2>
        <p>If we cancel the event, we will tell you by email and refund your stall fee in full. This refund is the limit of what we owe you; we are not responsible for travel, accommodation, stock or other costs you have paid.</p>
        <p>We may need to change the times, layout or venue of an event. If a change is significant and you can no longer attend, you may cancel for a full refund.</p>
        <p>If we cancel your booking because you have broken these terms, the stall fee is not refundable.</p>
        <h2>6. Refunds</h2>
        <p>Refunds are made to the card you paid with and usually take 5 to 10 days to appear.</p>
        <h2>7. On the day</h2>
        <p>Set up and pack away within the times we give you, and keep your stall staffed while the event is open. Stalls are allocated by us.</p>
        <p>You are given the space, and any table or equipment, described for your stall on the event page. Anything else you need, you bring yourself. Keep within your space, keep walkways clear, and leave your pitch clean and tidy.</p>
        <p>Any gazebo, display or electrical equipment you bring must be safe and suitable; gazebos must be weighted outdoors. Follow the instructions of the organiser and the venue, including those on health and safety.</p>
        <p>We may ask a stall holder to leave, without a refund, for unsafe, unlawful or abusive behaviour.</p>
        <h2>8. Your responsibility and ours</h2>
        <p>You are responsible for your stall, your stock, your equipment and the people helping you, and for any loss, damage or injury they cause. Your goods and belongings are at the event at your own risk.</p>
        <p>We do not promise any number of visitors or level of sales. Our total liability to you in connection with a booking is limited to the stall fee you paid. Nothing in these terms limits liability for death or personal injury caused by negligence, for fraud, or for anything else that cannot be limited by law.</p>
        <h2>9. Your details</h2>
        <p>We use the details you give when booking to run the event and to contact you about it. We may share your business name and what you sell in publicity for the event and with the venue. See our <a href="/help/privacy">privacy policy</a>.</p>
        <h2>10. General</h2>
        <p>Photographs may be taken at events and used to promote Cumbria Handmade. These terms are governed by the law of England and Wales.</p>
        <p class="muted">Questions about a booking? <a href="/help/about">Contact us</a> and quote your booking reference.</p>
      </>
    ),
  },
  terms: { title: "Terms of use", body: <p class="muted">Placeholder: terms of use to be supplied before launch.</p> },
  privacy: { title: "Privacy policy", body: <p class="muted">Placeholder: privacy policy to be supplied before launch.</p> },
};

app.get("/help/:slug", (c) => {
  const h = HELP[c.req.param("slug")];
  if (!h) return c.notFound();
  return page(c, h.title, <div class="prose narrow"><h1>{h.title}</h1>{h.body}</div>);
});

export default app;
