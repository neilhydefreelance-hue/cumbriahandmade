import { Hono } from "hono";
import type { Ctx, Env, Vars, Shop } from "../lib/util";
import { parseOptions } from "../lib/options";
import { SHOP_LIVE_SQL, fmtDate, gbp, int, setFlash, shopIsLive, str } from "../lib/util";
import { CARD_SELECT, CATEGORIES_NAV, Card, Grid, Img, Price, Review, ShopMark, Stars, page, type CardListing } from "../views/layout";
import { shopTheme } from "../lib/design";
import { shopDeleted } from "../lib/shops";
import { PLANS } from "../lib/plans";
import { appearanceDates, upcomingAppearances } from "./appearances";
import { cleanTags, listTags, shopSocials } from "../lib/social";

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

const NEWEST = "l.created_at DESC, l.id DESC";
const SORTS: Record<string, string> = {
  best: NEWEST, // replaced by a title-match ranking when there are search words
  new: NEWEST,
  low: `COALESCE(l.sale_price_pence, l.price_pence) ASC, ${NEWEST}`,
  high: `COALESCE(l.sale_price_pence, l.price_pence) DESC, ${NEWEST}`,
  rated: `(SELECT AVG(rating) FROM reviews r WHERE r.listing_id = l.id) IS NULL, (SELECT AVG(rating) FROM reviews r WHERE r.listing_id = l.id) DESC, (SELECT COUNT(*) FROM reviews r WHERE r.listing_id = l.id) DESC, ${NEWEST}`,
  popular: `(SELECT COALESCE(SUM(oi.quantity), 0) FROM order_items oi JOIN shop_orders so ON so.id = oi.shop_order_id WHERE oi.listing_id = l.id AND so.status IN ('paid', 'dispatched')) DESC, ${NEWEST}`,
};
const SORT_LABELS: [string, string][] = [
  ["best", "Best match"],
  ["new", "Newest"],
  ["low", "Price: low to high"],
  ["high", "Price: high to low"],
  ["rated", "Top rated"],
  ["popular", "Best selling"],
];

/** Split what was typed into words; every word must be found somewhere for a result to match. */
const searchWords = (q: string) => [...new Set(q.toLowerCase().split(/\s+/).filter(Boolean))].slice(0, 6);
const likeArg = (word: string) => "%" + word.replace(/[\\%_]/g, "\\$&") + "%";

/** Everything a buyer can read about an item: title, description, tags, SKU, category, variations, custom options, and its shop. */
const ITEM_WORD_SQL = `(l.title LIKE ?1 ESCAPE '\\' OR l.description LIKE ?1 ESCAPE '\\' OR l.tags LIKE ?1 ESCAPE '\\' OR l.sku LIKE ?1 ESCAPE '\\' OR l.variation_label LIKE ?1 ESCAPE '\\'
  OR s.name LIKE ?1 ESCAPE '\\' OR s.location LIKE ?1 ESCAPE '\\'
  OR EXISTS (SELECT 1 FROM categories cg WHERE cg.id = l.category_id AND cg.name LIKE ?1 ESCAPE '\\')
  OR EXISTS (SELECT 1 FROM listing_variations lv WHERE lv.listing_id = l.id AND (lv.name LIKE ?1 ESCAPE '\\' OR lv.sku LIKE ?1 ESCAPE '\\'))
  OR EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(l.options_json) THEN l.options_json ELSE '[]' END) jo
             WHERE json_extract(jo.value, '$.label') LIKE ?1 ESCAPE '\\' OR json_extract(jo.value, '$.choices') LIKE ?1 ESCAPE '\\'))`;
/** Everything on a shop front. */
const SHOP_WORD_SQL = `(s.name LIKE ?1 ESCAPE '\\' OR s.tagline LIKE ?1 ESCAPE '\\' OR s.description LIKE ?1 ESCAPE '\\' OR s.location LIKE ?1 ESCAPE '\\'
  OR s.maker_name LIKE ?1 ESCAPE '\\' OR s.maker_bio LIKE ?1 ESCAPE '\\')`;
/** Give each word's condition its own numbered placeholder, starting after `offset` earlier ones. */
const perWord = (sql: string, count: number, offset: number) => Array.from({ length: count }, (_, i) => sql.replaceAll("?1", `?${offset + i + 1}`));

async function browse(c: any, opts: { title: string; categorySlug?: string }) {
  const q = str(c.req.query("q"), 80);
  const tag = cleanTags(str(c.req.query("tag"), 40))[0] ?? "";
  // A search starts with the best matches first; browsing starts with the newest.
  const sortDefault = searchWords(q).length ? "best" : "new";
  const sortAsked = c.req.query("sort") ?? "";
  const sort = SORTS[sortAsked] && (sortAsked !== "best" || sortDefault === "best") ? sortAsked : sortDefault;
  const pageNo = Math.max(1, int(c.req.query("page")) || 1);
  const per = 24;
  const where = [LIVE];
  const args: unknown[] = [];
  if (opts.categorySlug) {
    where.push("l.category_id = (SELECT id FROM categories WHERE slug = ?)");
    args.push(opts.categorySlug);
  }
  const words = searchWords(q);
  let wordsAt = 0;
  if (words.length) {
    wordsAt = args.length;
    where.push(...perWord(ITEM_WORD_SQL, words.length, args.length));
    args.push(...words.map(likeArg));
  }
  // Best match: items with more of the words in their title come first, then the newest.
  const orderBy = sort === "best" && words.length
    ? `(${perWord("(l.title LIKE ?1 ESCAPE '\\')", words.length, wordsAt).join(" + ")}) DESC, ${NEWEST}`
    : SORTS[sort];
  if (tag) {
    // Tags are stored with a comma either side, so this matches the whole tag only.
    args.push(`%,${tag},%`);
    where.push(`l.tags LIKE ?${args.length}`);
  }
  const { results } = await c.env.DB.prepare(
    `SELECT ${CARD_SELECT} FROM listings l JOIN shops s ON s.id = l.shop_id WHERE ${where.join(" AND ")} ORDER BY ${orderBy} LIMIT ?${args.length + 1} OFFSET ?${args.length + 2}`
  )
    .bind(...args, per + 1, (pageNo - 1) * per)
    .all();
  // Shop fronts that match the search are shown above the items, on the first page of a search across the whole site.
  const shops: any[] = words.length && !opts.categorySlug && !tag && pageNo === 1
    ? (await c.env.DB.prepare(
        `SELECT s.name, s.slug, s.tagline, s.location, s.logo_key, (SELECT COUNT(*) FROM listings l WHERE l.shop_id = s.id AND l.status = 'active') AS n
         FROM shops s WHERE ${SHOP_LIVE_SQL} AND ${perWord(SHOP_WORD_SQL, words.length, 0).join(" AND ")} ORDER BY s.name LIMIT 8`
      ).bind(...words.map(likeArg)).all()).results as any[]
    : [];
  const items = results as CardListing[];
  const hasMore = items.length > per;
  const base = new URLSearchParams();
  if (q) base.set("q", q);
  if (tag) base.set("tag", tag);
  if (sort !== sortDefault) base.set("sort", sort);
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
        <h1>{q ? `Results for “${q}”` : tag ? `Items tagged “${tag}”` : opts.title}</h1>
        <form method="get" class="inline">
          {q && <input type="hidden" name="q" value={q} />}
          {tag && <input type="hidden" name="tag" value={tag} />}
          <label>
            Sort by{" "}
            <select name="sort" onchange="this.form.submit()">
              {SORT_LABELS.filter(([k]) => k !== "best" || sortDefault === "best").map(([k, label]) => (
                <option value={k} selected={sort === k}>{label}</option>
              ))}
            </select>
          </label>
          <noscript><button class="btn small">Sort</button></noscript>
        </form>
      </div>
      {shops.length > 0 && (
        <section class="search-shops">
          <h2>Makers</h2>
          <div class="shop-row">
            {shops.map((s) => (
              <a class="shop-tile" href={`/shop/${s.slug}`}>
                <ShopMark name={s.name} logo={s.logo_key} />
                <b>{s.name}</b>
                <span>{s.tagline}</span>
                <small>{s.location && `${s.location} · `}{s.n} item{s.n === 1 ? "" : "s"}</small>
              </a>
            ))}
          </div>
          <h2>Items</h2>
        </section>
      )}
      <Grid items={items.slice(0, per)} empty={shops.length ? "No items match your search, but the makers above do." : q || tag ? "No items match your search." : "No items in this category yet."} />
      <div class="pager">
        {pageNo > 1 && <a class="btn ghost" href={link(pageNo - 1)}>Previous</a>}
        {hasMore && <a class="btn ghost" href={link(pageNo + 1)}>Next</a>}
      </div>
    </>
  );
}

app.get("/search", (c) => browse(c, { title: "All items" }));

// The Shop tab: a row of items from every category, each row scrolling sideways, with a link to the whole category.
app.get("/shop", async (c) => {
  const db = c.env.DB;
  const [cats, items] = await Promise.all([
    db.prepare("SELECT id, slug, name FROM categories ORDER BY position, id").all<{ id: number; slug: string; name: string }>(),
    db.prepare(
      `WITH ranked AS (
         SELECT l.id, ROW_NUMBER() OVER (PARTITION BY l.category_id ORDER BY (l.stock > 0) DESC, l.created_at DESC, l.id DESC) AS rn
         FROM listings l JOIN shops s ON s.id = l.shop_id WHERE ${LIVE} AND l.category_id IS NOT NULL
       )
       SELECT ${CARD_SELECT}, l.category_id FROM ranked r JOIN listings l ON l.id = r.id JOIN shops s ON s.id = l.shop_id
       WHERE r.rn <= 10 ORDER BY r.rn`
    ).all<CardListing & { category_id: number }>(),
  ]);
  const rows = cats.results
    .map((cat) => ({ cat, items: items.results.filter((l) => l.category_id === cat.id) }))
    .filter((r) => r.items.length > 0);
  return page(
    c,
    "Shop",
    <>
      <h1 class="page-title">Shop</h1>
      <nav class="chips" aria-label="Categories">
        <a href="/search">Everything</a>
        {cats.results.map((cat) => <a href={`/c/${cat.slug}`}>{cat.name}</a>)}
        <a href="/shops">Makers</a>
      </nav>
      {rows.length === 0 && <p class="empty">The first makers are setting up their shops. Check back soon.</p>}
      {rows.map(({ cat, items }) => (
        <section class="shelf">
          <div class="shelf-head">
            <h2>{cat.name}</h2>
            <a href={`/c/${cat.slug}`}>See all</a>
          </div>
          <div class="shelf-row">
            {items.map((l) => <Card l={l} />)}
            <a class="card shelf-more" href={`/c/${cat.slug}`}>
              <span>See all<br />{cat.name}</span>
            </a>
          </div>
        </section>
      ))}
    </>
  );
});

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

  const { results: variations } = await c.env.DB.prepare("SELECT id, name, price_pence, stock FROM listing_variations WHERE listing_id = ? ORDER BY position, id").bind(id).all<{ id: number; name: string; price_pence: number; stock: number }>();
  const options = parseOptions(l.options_json);
  const hasVars = variations.length > 0;
  const inStock = hasVars ? variations.some((v) => v.stock > 0) : l.stock > 0;
  const maxQty = Math.min(10, hasVars ? Math.max(0, ...variations.map((v) => v.stock)) : l.stock);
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
          {/* Tapping a small picture shows it in the main space (app.js). The video, if there is one, comes last. */}
          {images.results.length > 0 ? (
            <a class="main-photo" href={`/img/${images.results[0].r2_key}`} target="_blank" rel="noopener" title="Open full size">
              <Img k={images.results[0].r2_key} alt={l.title} cls="main-img" />
            </a>
          ) : (
            !l.video_key && <Img k={null} alt={l.title} cls="main-img" />
          )}
          {l.video_key && (
            <video class="item-video" src={`/img/${l.video_key}`} controls preload={images.results.length ? "none" : "metadata"} playsinline hidden={images.results.length > 0} aria-label={`Video of ${l.title}`}></video>
          )}
          {images.results.length > 0 && images.results.length + (l.video_key ? 1 : 0) > 1 && (
            <div class="thumbs">
              {images.results.map((im, i) => (
                <a href={`/img/${im.r2_key}`} target="_blank" rel="noopener" data-show="photo" aria-label={`Photo ${i + 1}`} aria-current={i === 0 ? "true" : undefined}>
                  <img src={`/img/${im.r2_key}`} alt="" loading="lazy" />
                </a>
              ))}
              {l.video_key && (
                <a class="video-thumb" href={`/img/${l.video_key}`} target="_blank" rel="noopener" data-show="video" aria-label="Play video">
                  <video src={`/img/${l.video_key}#t=0.1`} preload="metadata" muted playsinline tabindex={-1} aria-hidden="true"></video>
                </a>
              )}
            </div>
          )}
        </div>
        <div class="item-info">
          {l.category_name && <a class="crumb" href={`/c/${l.category_slug}`}>{l.category_name}</a>}
          <h1>{l.title}</h1>
          <p class="by">
            by <a href={`/shop/${shop.slug}`}>{shop.name}</a>
            {shop.location && <> · {shop.location}</>} <Stars rating={avg} count={reviews.results.length} />
          </p>
          <div class="big-price" id="item-price">
            <Price price={l.price_pence} sale={l.sale_price_pence} from={!!l.price_varies} />
          </div>
          <p class="muted">
            {l.postage_pence ? `+ ${gbp(l.postage_pence)} UK postage` : "Free UK postage"}
            {l.express_postage_pence !== null && `, or ${l.express_postage_pence ? gbp(l.express_postage_pence) : "free"} express`}
            {l.postage_extra_pence > 0 && `, then ${gbp(l.postage_extra_pence)} for each extra item`}
            {shop.dispatch_days && <><br />Usually posted within {shop.dispatch_days === 1 ? "1 working day" : `${shop.dispatch_days} working days`}</>}
            {!!shop.collection_enabled && <><br />Or collect in person, with no postage to pay</>}
          </p>
          {inStock ? (
            <form method="post" action="/basket/add" class="buy-form">
              <input type="hidden" name="listing_id" value={l.id} />
              {(hasVars || options.length > 0) && (
                <div class="item-options">
                  {hasVars && (
                    <label class="field">
                      <span>{l.variation_label || "Option"}</span>
                      <select name="variation" required onchange={l.price_varies ? "var o=this.selectedOptions[0],b=document.querySelector('#item-price b');if(b&&o&&o.dataset.price)b.textContent=o.dataset.price" : undefined}>
                        <option value="">Choose…</option>
                        {variations.map((v) => (
                          <option value={v.id} disabled={v.stock < 1} data-price={gbp(v.price_pence)}>
                            {v.name}{l.price_varies ? ` · ${gbp(v.price_pence)}` : ""}{v.stock < 1 ? " (sold out)" : v.stock <= 3 ? ` (only ${v.stock} left)` : ""}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  {options.map((o, i) => (
                    <label class="field">
                      <span>{o.label}{!o.required && " (optional)"}</span>
                      {o.kind === "choice" ? (
                        <select name={`opt_${i}`} required={o.required}>
                          <option value="">{o.required ? "Choose…" : "No thanks"}</option>
                          {o.choices.map((ch) => <option value={ch}>{ch}</option>)}
                        </select>
                      ) : (
                        <input type="text" name={`opt_${i}`} required={o.required} maxlength={200} />
                      )}
                    </label>
                  ))}
                </div>
              )}
              <div class="buy">
                <label>
                  Quantity{" "}
                  <select name="quantity">
                    {Array.from({ length: maxQty }, (_, i) => (
                      <option value={i + 1}>{i + 1}</option>
                    ))}
                  </select>
                </label>
                <button class="btn" disabled={!visible}>Add to basket</button>
                {!hasVars && l.stock <= 3 && <span class="tag warn">Only {l.stock} left</span>}
              </div>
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
          {listTags(l.tags).length > 0 && (
            <p class="tag-list" aria-label="Tags">
              {listTags(l.tags).map((t) => <a href={`/search?tag=${encodeURIComponent(t)}`}>{t}</a>)}
            </p>
          )}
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
  if (!shop || shopDeleted(shop) || (!shopIsLive(shop) && !isOwner && c.get("user")?.role !== "admin")) return c.notFound();
  const [items, rating, reviews] = await Promise.all([
    c.env.DB.prepare(`SELECT ${CARD_SELECT} FROM listings l JOIN shops s ON s.id = l.shop_id WHERE l.status = 'active' AND l.shop_id = ? ORDER BY l.id DESC LIMIT 60`).bind(shop.id).all<CardListing>(),
    c.env.DB.prepare("SELECT AVG(rating) AS avg, COUNT(*) AS n FROM reviews WHERE shop_id = ?").bind(shop.id).first<{ avg: number | null; n: number }>(),
    c.env.DB.prepare(
      `SELECT r.rating, r.body, r.created_at, r.reply, r.replied_at, u.name, oi.title FROM reviews r JOIN users u ON u.id = r.user_id JOIN order_items oi ON oi.id = r.order_item_id
       WHERE r.shop_id = ? ORDER BY r.id DESC LIMIT 6`
    ).bind(shop.id).all<any>(),
  ]);
  const theme = shopTheme(shop);
  const appearances = await upcomingAppearances(c.env.DB, shop.id, 8);
  const me = c.get("user");
  const favShop = me ? await c.env.DB.prepare("SELECT 1 AS x FROM shop_favourites WHERE user_id = ? AND shop_id = ?").bind(me.id, shop.id).first() : null;
  const socials = shopSocials(shop.social_json);
  return page(
    c,
    shop.name,
    <>
      {!shopIsLive(shop) && <div class="flash err">Preview only: this shop is not visible to buyers yet.</div>}
      {isOwner && <p class="owner-bar">This is your shop page. <a href="/seller/design">Change its design</a></p>}
      <div class={`shop-theme shop-style-${theme.style}`} style={theme.cssVars}>
      {shop.banner_key && <img class="shop-banner" src={`/img/${shop.banner_key}`} alt="" width="1600" height="400" />}
      <div class="shop-head">
        <ShopMark name={shop.name} logo={shop.logo_key} big />
        <div>
          <h1>{shop.name}</h1>
          <p>{shop.tagline}</p>
          <p class="muted">
            {shop.location && <>{shop.location} · </>}Selling since {fmtDate(shop.created_at)} <Stars rating={rating?.avg} count={rating?.n} />
          </p>
        </div>
        {!isOwner && (
          <div class="shop-actions">
            <form method="post" action={`/favourites/shop/${shop.id}`}>
              <button class="btn ghost">{favShop ? "♥ Favourite maker" : "♡ Add to favourite makers"}</button>
            </form>
            <a class="btn ghost" href={`/messages/new?shop=${shop.id}`}>Message the maker</a>
          </div>
        )}
      </div>
      {(shop.contact_email || socials.length > 0) && (
        <p class="shop-links">
          {shop.contact_email && <a href={`mailto:${shop.contact_email}`}>✉ Email the maker</a>}
          {socials.map((s) => <a href={s.url} target="_blank" rel="noopener noreferrer nofollow">{s.name}</a>)}
        </p>
      )}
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
      {appearances.length > 0 && (
        <section class="find-us">
          <h2>Find us at</h2>
          <p class="muted">Come and see {shop.name}'s work in person.</p>
          <ul class="appearances">
            {appearances.map((a) => (
              <li>
                <b>{a.name}</b>
                <span>{appearanceDates(a)}{a.times && <> · {a.times}</>}</span>
                <span class="muted">{a.venue}</span>
                {a.note && <span>{a.note}</span>}
                {a.url && <a href={a.url} rel="nofollow noopener" target="_blank">Event details</a>}
              </li>
            ))}
          </ul>
        </section>
      )}
      <section class="delivery-info">
        <h2>Postage and delivery</h2>
        {shop.dispatch_days && <p><b>Usually posted within {shop.dispatch_days === 1 ? "1 working day" : `${shop.dispatch_days} working days`}</b> of your order.</p>}
        {shop.delivery_info && <div class="prose">{shop.delivery_info.split(/\n{2,}/).map((p) => <p>{p}</p>)}</div>}
        {!!shop.collection_enabled && <p><b>Collection in person is available</b>, with no postage to pay. {shop.collection_info} Choose collection in your basket, then message the maker to arrange a time.</p>}
        <p class="muted">Postage to UK addresses is shown on each item. If you buy several items from this shop they are sent together: you pay full postage on one item, and only the “each extra item” rate, if there is one, on the rest. Where express postage is offered, you can choose it in your basket.</p>
      </section>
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

app.post("/favourites/shop/:id", async (c) => {
  const user = c.get("user");
  const id = int(c.req.param("id"));
  const shop = Number.isFinite(id) ? await c.env.DB.prepare("SELECT id, slug FROM shops WHERE id = ?").bind(id).first<{ id: number; slug: string }>() : null;
  if (!shop) return c.notFound();
  if (!user) return c.redirect("/login?next=" + encodeURIComponent(`/shop/${shop.slug}`));
  const removed = await c.env.DB.prepare("DELETE FROM shop_favourites WHERE user_id = ? AND shop_id = ?").bind(user.id, id).run();
  if (!removed.meta.changes) {
    await c.env.DB.prepare("INSERT OR IGNORE INTO shop_favourites (user_id, shop_id) VALUES (?, ?)").bind(user.id, id).run();
    setFlash(c, "ok", "Added to your favourite makers.");
  } else setFlash(c, "ok", "Removed from your favourite makers.");
  const back = c.req.header("referer");
  return c.redirect(back && new URL(back).origin === new URL(c.req.url).origin ? new URL(back).pathname : `/shop/${shop.slug}`);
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
        <p>Items are posted by the maker to UK addresses. Postage is shown on each item. If you buy several items from one shop they are sent together: you pay the highest single postage charge once, plus that shop's “each extra item” rate, if it has one, for every other item. If all the items from a shop offer express postage, you can choose it in your basket.</p>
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
        <p>Your first 3 months are free. After that you choose a monthly plan by how many listings you want on sale at once: {PLANS.map((p) => `${p.name}, ${gbp(p.pence)} for ${p.limit === null ? "unlimited" : `up to ${p.limit}`} listings`).join("; ")}. Drafts do not count, and you can move between plans at any time. We take no commission and charge no fee per listing. Card-processing fees charged by the payment provider are deducted from each sale.</p>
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
  privacy: {
    title: "Privacy and GDPR statement",
    body: (c: Ctx) => {
      const email = c.env.CONTACT_EMAIL?.trim();
      const business = c.env.BUSINESS_NAME?.trim();
      const address = c.env.BUSINESS_ADDRESS?.trim();
      const contact = email ? <a href={`mailto:${email}`}>{email}</a> : <b>[contact email to be added]</b>;
      return (
        <>
          <p class="muted">Last updated: 12 December 2026</p>
          <p>This statement explains what personal information Cumbria Handmade collects, why we collect it, who we share it with and the rights you have over it under the UK General Data Protection Regulation (UK GDPR) and the Data Protection Act 2018.</p>
          <h2>1. Who we are</h2>
          <p>Cumbria Handmade is an online marketplace at cumbriahandmade.co.uk where independent makers in Cumbria sell their work, and where makers can book stalls at our events. {!business ? <b>[business name and address to be added] </b> : business !== c.env.SITE_NAME || address ? <>It is run by {business}{address && <>, {address}</>}. </> : null}We are the “data controller” for the personal information described here.</p>
          <p>For any question about your information, or to use your rights, contact us at {contact}.</p>
          <p>Each maker runs their own shop. When you buy from a shop, the maker receives the details they need to send your order and becomes responsible for how they use those details themselves.</p>
          <h2>2. The information we collect</h2>
          <p><b>When you create an account:</b> your name, email address and password. Your password is stored in a scrambled (hashed) form that we cannot read. If you choose to sign in with Google, Facebook or Apple instead, that company tells us your name and email address and gives us an identifier for your account with them; we never see your password for that service, and it learns that you have signed in to Cumbria Handmade.</p>
          <p><b>When you buy:</b> your delivery address, what you ordered, what you paid and the payment reference. Card details are entered on our payment provider's pages and are never seen or stored by us.</p>
          <p><b>When you use the site:</b> the items in your basket, your favourites, messages you exchange with makers, reviews you write, and anything you tell us when you report a problem or ask for a return.</p>
          <p><b>When you open a shop:</b> your shop name, description and location, any contact email and social media links you choose to add, any logo, photos and videos, and your “meet the maker” name, story and photo, which are shown publicly. To be paid you set up an account with our payment provider, Stripe, which collects your identity and bank details directly; we do not see or store them.</p>
          <p><b>When you book a stall at an event:</b> your business name, email address, phone number, what you will sell and any notes you add.</p>
          <p><b>Technical information:</b> like most websites, our hosting provider records the internet (IP) address, browser type and pages requested, to keep the site running and secure.</p>
          <p>We do not ask for, and ask you not to send us, sensitive information such as details of your health, beliefs or ethnicity.</p>
          <h2>3. Why we use it, and our lawful basis</h2>
          <p><b>To provide the service you asked for (performance of a contract):</b> running your account, taking payment, passing your order to the maker, sending order, booking and password emails, handling returns and disputes, paying makers, and running events you have booked.</p>
          <p><b>To meet our legal obligations:</b> keeping records of sales and payments for tax and accounting, and responding to lawful requests from authorities.</p>
          <p><b>For our legitimate interests:</b> keeping the site secure, preventing fraud and misuse, approving and moderating shops, resolving complaints, and improving how the site works. We make sure these interests are not outweighed by your rights.</p>
          <p>We do not sell your information, we do not use it for advertising, and we do not make decisions about you by automated means alone. We send only emails needed for the service, such as order confirmations; we do not send marketing emails.</p>
          <h2>4. Who we share it with</h2>
          <p><b>Makers:</b> when you order, the maker receives your name, delivery address, what you ordered and any messages you send them, so they can make and post your items.</p>
          <p><b>Stripe:</b> our payment provider, which processes card payments, shop memberships and payouts to makers. Stripe is responsible for the payment information it collects; see stripe.com/gb/privacy.</p>
          <p><b>Cloudflare:</b> which hosts the website, stores its data and delivers our emails on our behalf.</p>
          <p><b>Event venues:</b> for events, we may give the venue a list of stall holders and what they sell, and use business names in publicity.</p>
          <p><b>Others where the law requires it:</b> such as HMRC, the police, courts or regulators, or professional advisers where needed to protect our legal rights.</p>
          <p>Information you choose to publish, such as your shop page, your maker profile and reviews you write, can be seen by anyone. Reviews show your first name.</p>
          <h2>5. Transfers outside the UK</h2>
          <p>Stripe and Cloudflare operate internationally, so your information may be processed outside the UK. Where it is, it is protected by safeguards recognised under UK law, such as adequacy regulations or approved standard contractual clauses.</p>
          <h2>6. How long we keep it</h2>
          <p><b>Your account:</b> for as long as it is open. You can ask us to close it at any time.</p>
          <p><b>Orders, payments, returns and stall bookings:</b> for six years after the end of the tax year they fall in, as tax law requires, even if your account is closed.</p>
          <p><b>Messages and reviews:</b> for as long as the account or shop they relate to is open, or as long as needed to deal with a dispute.</p>
          <p><b>Sign-in sessions:</b> up to 30 days. Password reset links expire shortly after they are sent.</p>
          <p>When information is no longer needed we delete it or remove anything that identifies you.</p>
          <h2>7. Cookies</h2>
          <p>We use only cookies that are essential for the site to work, so we do not show a cookie banner. We use no advertising or tracking cookies.</p>
          <ul>
            <li><b>sid</b>: keeps you signed in. Lasts up to 30 days or until you sign out.</li>
            <li><b>cart</b>: remembers your basket. Lasts up to 60 days.</li>
            <li><b>flash</b>: shows a one-off message, such as “Saved”. Lasts up to one minute.</li>
          </ul>
          <p>When you pay or set up payouts you are taken to Stripe's own pages, where Stripe sets cookies it needs to process payments securely and prevent fraud.</p>
          <h2>8. Keeping your information safe</h2>
          <p>The site is served only over an encrypted connection, passwords are hashed, and access to personal information is limited to those who need it to run the service. No system can be guaranteed completely secure; if a breach is likely to put you at risk we will tell you and the Information Commissioner's Office as the law requires.</p>
          <h2>9. Your rights</h2>
          <p>Under data protection law you have the right to:</p>
          <ul>
            <li>ask for a copy of the information we hold about you;</li>
            <li>ask us to correct information that is wrong or incomplete;</li>
            <li>ask us to delete your information, where we have no legal reason to keep it;</li>
            <li>ask us to restrict how we use it, or object to our using it for our legitimate interests;</li>
            <li>ask for your information in a format you can take to another service.</li>
          </ul>
          <p>You can change your name and password yourself in your account, and your delivery address each time you check out. For anything else, contact us at {contact}. We will reply within one month and there is normally no charge. We may need to check your identity first.</p>
          <h2>10. Complaints</h2>
          <p>If you are unhappy with how we have handled your information, please tell us first so we can try to put it right. You also have the right to complain to the Information Commissioner's Office (ICO): ico.org.uk/make-a-complaint, or telephone 0303 123 1113.</p>
          <h2>11. Children</h2>
          <p>The site is intended for adults. We do not knowingly collect information from anyone under 18.</p>
          <h2>12. Changes to this statement</h2>
          <p>We may update this statement from time to time. The date at the top shows when it was last changed, and we will tell account holders by email about any significant change.</p>
        </>
      );
    },
  },
};

app.get("/help/:slug", (c) => {
  const h = HELP[c.req.param("slug")];
  if (!h) return c.notFound();
  return page(c, h.title, <div class="prose narrow"><h1>{h.title}</h1>{typeof h.body === "function" ? h.body(c) : h.body}</div>);
});

export default app;
