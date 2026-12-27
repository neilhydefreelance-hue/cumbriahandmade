import { Hono } from "hono";
import type { Child } from "hono/jsx";
import type { Ctx, Env, Vars } from "../lib/util";
import { SHOP_LIVE_SQL, fmtDate, gbp, int, orderNo, setFlash, str } from "../lib/util";
import { hashPassword, requireUser, verifyPassword } from "../lib/auth";
import { unreadCount } from "../lib/orders";
import { isDeletedSlug } from "../lib/shops";
import { CARD_SELECT, Field, Grid, ShopMark, Stars, StatusTag, page, type CardListing } from "../views/layout";

const app = new Hono<{ Bindings: Env; Variables: Vars }>();
app.use("/account/*", requireUser);
app.use("/account", requireUser);
app.use("/messages/*", requireUser);
app.use("/messages", requireUser);

const shell = (c: Ctx, title: string, active: string, body: Child) => accountShell(c, title, active, body);

export async function accountShell(c: Ctx, title: string, active: string, body: Child) {
  const unread = await unreadCount(c);
  const cases = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM cases WHERE buyer_id = ? AND status != 'closed' AND waiting_on = 'buyer'").bind(c.get("user")!.id).first<{ n: number }>();
  const links = [
    ["/account", "Orders"],
    ["/account/cases", cases?.n ? `Returns & problems (${cases.n})` : "Returns & problems"],
    ["/account/stalls", "Stall bookings"],
    ["/account/favourites", "Favourites"],
    ["/messages", unread ? `Messages (${unread})` : "Messages"],
    ["/account/profile", "Profile"],
  ];
  return page(
    c,
    title,
    <div class="dash">
      <nav class="side" aria-label="Your account">
        <b>Your account</b>
        {links.map(([href, label]) => (
          <a href={href} class={href === active ? "on" : ""}>{label}</a>
        ))}
        <form method="post" action="/logout"><button class="link">Sign out</button></form>
      </nav>
      <div class="dash-main">{body}</div>
    </div>
  );
}

app.get("/account", async (c) => {
  const user = c.get("user")!;
  const { results } = await c.env.DB.prepare(
    `SELECT o.id, o.total_pence, o.status, o.created_at,
       (SELECT GROUP_CONCAT(oi.title, ', ') FROM order_items oi JOIN shop_orders so ON so.id = oi.shop_order_id WHERE so.order_id = o.id) AS titles
     FROM orders o WHERE o.buyer_id = ? AND o.status != 'cancelled' ORDER BY o.id DESC LIMIT 50`
  )
    .bind(user.id)
    .all<any>();
  return shell(
    c,
    "Your orders",
    "/account",
    <>
      <h1>Your orders</h1>
      {results.length === 0 && <p class="empty">You have not ordered anything yet.</p>}
      {results.map((o) => (
        <a class="row-link" href={`/account/orders/${o.id}`}>
          <span><b>{orderNo(o.id)}</b> · {fmtDate(o.created_at)}</span>
          <span class="grow muted">{o.titles}</span>
          <StatusTag s={o.status} />
          <b>{gbp(o.total_pence)}</b>
        </a>
      ))}
    </>
  );
});

app.get("/account/orders/:id", async (c) => {
  const user = c.get("user")!;
  const id = int(c.req.param("id"));
  const order = await c.env.DB.prepare("SELECT * FROM orders WHERE id = ? AND buyer_id = ?").bind(id, user.id).first<any>();
  if (!order) return c.notFound();
  const { results: items } = await c.env.DB.prepare(
    `SELECT oi.id, oi.title, oi.options, oi.unit_pence, oi.quantity, oi.listing_id, so.id AS so_id, so.status AS so_status, so.tracking, so.dispatched_at, so.collection, so.express, s.collection_info,
            so.postage_pence, so.discount_pence, so.total_pence AS so_total, s.id AS shop_id, s.name AS shop_name, s.slug AS shop_slug,
            r.rating AS my_rating, r.body AS my_review,
            (SELECT k.id FROM cases k WHERE k.shop_order_id = so.id AND k.status != 'closed') AS case_id
     FROM order_items oi JOIN shop_orders so ON so.id = oi.shop_order_id JOIN shops s ON s.id = so.shop_id
     LEFT JOIN reviews r ON r.order_item_id = oi.id
     WHERE so.order_id = ? ORDER BY so.id, oi.id`
  )
    .bind(id)
    .all<any>();
  const groups = new Map<number, any[]>();
  for (const it of items) groups.set(it.so_id, [...(groups.get(it.so_id) ?? []), it]);
  return shell(
    c,
    `Order ${orderNo(id)}`,
    "/account",
    <>
      <h1>Order {orderNo(id)} <StatusTag s={order.status} /></h1>
      <p class="muted">
        Placed {fmtDate(order.created_at)} · Total {gbp(order.total_pence)} · {order.ship_line1 ? <>Delivering to {order.ship_name}, {order.ship_line1}, {order.ship_city}, {order.ship_postcode}</> : <>For collection by {order.ship_name}</>}
      </p>
      {[...groups.values()].map((g) => (
        <div class="panel">
          <h2>
            {isDeletedSlug(g[0].shop_slug) ? <>{g[0].shop_name} <small class="muted">(shop closed)</small></> : <a href={`/shop/${g[0].shop_slug}`}>{g[0].shop_name}</a>} <StatusTag s={g[0].so_status} />
          </h2>
          {g[0].collection ? (
            g[0].so_status === "dispatched" ? (
              <p>Collected {fmtDate(g[0].dispatched_at)}</p>
            ) : (
              <div class="collect-note"><b>You are collecting these in person</b>{g[0].collection_info && <span>{g[0].collection_info}</span>}<small class="muted">Message {g[0].shop_name} below to arrange a time. Nothing will be posted.</small></div>
            )
          ) : g[0].so_status === "dispatched" && (
            <p>Posted {fmtDate(g[0].dispatched_at)}{g[0].tracking && <> · Tracking: <b>{g[0].tracking}</b></>}</p>
          )}
          {g.map((it) => (
            <div class="order-item">
              <div class="line">
                <div class="line-main">
                  {it.listing_id ? <a href={`/item/${it.listing_id}`}>{it.title}</a> : <span>{it.title}</span>}
                  {it.options && <span class="chosen">{it.options}</span>}
                  <span class="muted">{it.quantity} × {gbp(it.unit_pence)}</span>
                </div>
                <b>{gbp(it.unit_pence * it.quantity)}</b>
              </div>
              {it.my_rating ? (
                <p class="muted">Your review: <Stars rating={it.my_rating} /> {it.my_review}</p>
              ) : (
                g[0].so_status === "dispatched" && (
                  <details class="review-form">
                    <summary>Leave a review</summary>
                    <form method="post" action={`/account/review/${it.id}`} class="form">
                      <label class="field">
                        <span>Rating</span>
                        <select name="rating" required>
                          <option value="5">★★★★★ Excellent</option>
                          <option value="4">★★★★ Good</option>
                          <option value="3">★★★ OK</option>
                          <option value="2">★★ Poor</option>
                          <option value="1">★ Bad</option>
                        </select>
                      </label>
                      <Field label="Your review (optional)" name="body" rows={3} maxlength={1000} />
                      <button class="btn small">Post review</button>
                    </form>
                  </details>
                )
              )}
            </div>
          ))}
          <p class="muted">
            {g[0].express ? "Express postage" : "Postage"} {g[0].postage_pence ? gbp(g[0].postage_pence) : "free"}
            {g[0].discount_pence > 0 && <> · Discount −{gbp(g[0].discount_pence)}</>} · Shop total {gbp(g[0].so_total)}
          </p>
          {!isDeletedSlug(g[0].shop_slug) && <><a class="btn ghost small" href={`/messages/new?shop=${g[0].shop_id}`}>Message {g[0].shop_name}</a>{" "}</>}
          {g[0].case_id ? (
            <a class="btn ghost small" href={`/account/cases/${g[0].case_id}`}>View your return or problem</a>
          ) : (
            ["paid", "dispatched"].includes(g[0].so_status) && <a class="btn ghost small" href={`/account/orders/${g[0].so_id}/problem`}>Report a problem or return</a>
          )}
        </div>
      ))}
    </>
  );
});

app.post("/account/review/:itemId", async (c) => {
  const user = c.get("user")!;
  const itemId = int(c.req.param("itemId"));
  const f = await c.req.parseBody();
  const rating = int(f.rating);
  const it = await c.env.DB.prepare(
    `SELECT oi.id, oi.listing_id, so.shop_id, so.order_id FROM order_items oi JOIN shop_orders so ON so.id = oi.shop_order_id JOIN orders o ON o.id = so.order_id
     WHERE oi.id = ? AND o.buyer_id = ? AND so.status = 'dispatched'`
  )
    .bind(itemId, user.id)
    .first<any>();
  if (!it) return c.notFound();
  if (!(rating >= 1 && rating <= 5)) {
    setFlash(c, "err", "Please choose a rating from 1 to 5.");
    return c.redirect(`/account/orders/${it.order_id}`);
  }
  await c.env.DB.prepare("INSERT OR IGNORE INTO reviews (order_item_id, listing_id, shop_id, user_id, rating, body) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(itemId, it.listing_id, it.shop_id, user.id, rating, str(f.body, 1000))
    .run();
  setFlash(c, "ok", "Thank you, your review has been posted.");
  return c.redirect(`/account/orders/${it.order_id}`);
});

app.get("/account/favourites", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT ${CARD_SELECT} FROM favourites f JOIN listings l ON l.id = f.listing_id JOIN shops s ON s.id = l.shop_id
     WHERE f.user_id = ? AND l.status = 'active' ORDER BY f.created_at DESC`
  )
    .bind(c.get("user")!.id)
    .all<CardListing>();
  const { results: makers } = await c.env.DB.prepare(
    `SELECT s.id, s.name, s.slug, s.tagline, s.location, s.logo_key FROM shop_favourites f JOIN shops s ON s.id = f.shop_id
     WHERE f.user_id = ? AND ${SHOP_LIVE_SQL} ORDER BY f.created_at DESC`
  )
    .bind(c.get("user")!.id)
    .all<any>();
  return shell(c, "Favourites", "/account/favourites",
    <>
      <h1>Your favourites</h1>
      <h2>Makers</h2>
      {makers.length === 0 && <p class="empty">Tap the heart on any maker's shop page to save them here.</p>}
      <div class="shop-row">
        {makers.map((s) => (
          <a class="shop-tile" href={`/shop/${s.slug}`}>
            <ShopMark name={s.name} logo={s.logo_key} />
            <b>{s.name}</b>
            <span>{s.tagline}</span>
            {s.location && <small>{s.location}</small>}
          </a>
        ))}
      </div>
      <h2>Items</h2>
      <Grid items={results} empty="Tap the heart on any item to save it here." />
    </>
  );
});

app.get("/account/profile", async (c) => {
  const user = c.get("user")!;
  // Accounts opened with Google, Facebook or Apple have no password until one is set here.
  const hasPassword = !!(await c.env.DB.prepare("SELECT password_hash FROM users WHERE id = ?").bind(user.id).first<{ password_hash: string }>())?.password_hash;
  return shell(
    c,
    "Profile",
    "/account/profile",
    <>
      <h1>Your profile</h1>
      <form method="post" action="/account/profile" class="form panel">
        <h2>Details</h2>
        <Field label="Name" name="name" value={user.name} required maxlength={80} />
        <label class="field"><span>Email address</span><input value={user.email} disabled /></label>
        <button class="btn">Save</button>
      </form>
      <form method="post" action="/account/password" class="form panel">
        <h2>{hasPassword ? "Change password" : "Set a password"}</h2>
        {!hasPassword && <p class="muted">You signed up with Google, Facebook or Apple, so you have no password here. Set one if you would also like to sign in with your email address.</p>}
        {hasPassword && <Field label="Current password" name="current" type="password" required autocomplete="current-password" />}
        <Field label="New password" name="password" type="password" required autocomplete="new-password" hint="At least 10 characters." />
        <button class="btn">{hasPassword ? "Change password" : "Set password"}</button>
      </form>
    </>
  );
});

app.post("/account/profile", async (c) => {
  const f = await c.req.parseBody();
  const name = str(f.name, 80);
  if (name) await c.env.DB.prepare("UPDATE users SET name = ? WHERE id = ?").bind(name, c.get("user")!.id).run();
  setFlash(c, name ? "ok" : "err", name ? "Profile saved." : "Please enter your name.");
  return c.redirect("/account/profile");
});

app.post("/account/password", async (c) => {
  const f = await c.req.parseBody();
  const user = c.get("user")!;
  const row = await c.env.DB.prepare("SELECT password_hash FROM users WHERE id = ?").bind(user.id).first<{ password_hash: string }>();
  const next = typeof f.password === "string" ? f.password : "";
  if (!row || (row.password_hash && !(await verifyPassword(typeof f.current === "string" ? f.current : "", row.password_hash)))) setFlash(c, "err", "Your current password is not correct.");
  else if (next.length < 10 || next.length > 200) setFlash(c, "err", "Your new password must be at least 10 characters.");
  else {
    await c.env.DB.prepare("UPDATE users SET password_hash = ? WHERE id = ?").bind(await hashPassword(next), user.id).run();
    setFlash(c, "ok", row.password_hash ? "Password changed." : "Password set.");
  }
  return c.redirect("/account/profile");
});

// ---------- Messages (one inbox for buying and selling) ----------

app.get("/messages/new", async (c) => {
  const user = c.get("user")!;
  const shopId = int(c.req.query("shop"));
  const listingId = int(c.req.query("listing"));
  const shop = await c.env.DB.prepare("SELECT id, user_id FROM shops WHERE id = ? AND status = 'approved'").bind(shopId).first<{ id: number; user_id: number }>();
  if (!shop) return c.notFound();
  if (shop.user_id === user.id) return c.redirect("/messages");
  await c.env.DB.prepare("INSERT OR IGNORE INTO conversations (buyer_id, shop_id, listing_id) VALUES (?, ?, ?)")
    .bind(user.id, shop.id, Number.isFinite(listingId) ? listingId : null)
    .run();
  const cv = await c.env.DB.prepare("SELECT id FROM conversations WHERE buyer_id = ? AND shop_id = ?").bind(user.id, shop.id).first<{ id: number }>();
  return c.redirect(`/messages/${cv!.id}`);
});

app.get("/messages", async (c) => {
  const user = c.get("user")!;
  const shop = c.get("shop");
  const { results } = await c.env.DB.prepare(
    `SELECT cv.id, cv.buyer_id, cv.updated_at, s.name AS shop_name, u.name AS buyer_name,
       (SELECT body FROM messages m WHERE m.conversation_id = cv.id ORDER BY m.id DESC LIMIT 1) AS last_body,
       (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = cv.id AND m.read_at IS NULL AND m.sender_id != ?1) AS unread
     FROM conversations cv JOIN shops s ON s.id = cv.shop_id JOIN users u ON u.id = cv.buyer_id
     WHERE (cv.buyer_id = ?1 OR cv.shop_id = ?2) AND EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = cv.id)
     ORDER BY cv.updated_at DESC LIMIT 100`
  )
    .bind(user.id, shop?.id ?? -1)
    .all<any>();
  return shell(
    c,
    "Messages",
    "/messages",
    <>
      <h1>Messages</h1>
      {results.length === 0 && <p class="empty">No messages yet. Use “Message the maker” on any item or shop to start a conversation.</p>}
      {results.map((cv) => (
        <a class="row-link" href={`/messages/${cv.id}`}>
          <b>{cv.buyer_id === user.id ? cv.shop_name : `${cv.buyer_name} (customer)`}</b>
          <span class="grow muted clip">{cv.last_body}</span>
          {cv.unread > 0 && <span class="badge">{cv.unread}</span>}
          <small>{fmtDate(cv.updated_at)}</small>
        </a>
      ))}
    </>
  );
});

async function loadConversation(c: Ctx, id: number) {
  const user = c.get("user")!;
  const shop = c.get("shop");
  return c.env.DB.prepare(
    `SELECT cv.*, s.name AS shop_name, s.slug AS shop_slug, u.name AS buyer_name, l.title AS listing_title
     FROM conversations cv JOIN shops s ON s.id = cv.shop_id JOIN users u ON u.id = cv.buyer_id LEFT JOIN listings l ON l.id = cv.listing_id
     WHERE cv.id = ? AND (cv.buyer_id = ? OR cv.shop_id = ?)`
  )
    .bind(id, user.id, shop?.id ?? -1)
    .first<any>();
}

app.get("/messages/:id", async (c) => {
  const user = c.get("user")!;
  const id = int(c.req.param("id"));
  const cv = await loadConversation(c, id);
  if (!cv) return c.notFound();
  await c.env.DB.prepare("UPDATE messages SET read_at = datetime('now') WHERE conversation_id = ? AND sender_id != ? AND read_at IS NULL").bind(id, user.id).run();
  const { results } = await c.env.DB.prepare("SELECT sender_id, body, created_at FROM messages WHERE conversation_id = ? ORDER BY id LIMIT 500").bind(id).all<any>();
  const iAmBuyer = cv.buyer_id === user.id;
  return shell(
    c,
    "Messages",
    "/messages",
    <>
      <p><a href="/messages">← All messages</a></p>
      <h1>{iAmBuyer ? (isDeletedSlug(cv.shop_slug) ? cv.shop_name : <a href={`/shop/${cv.shop_slug}`}>{cv.shop_name}</a>) : `${cv.buyer_name} (customer)`}</h1>
      {cv.listing_title && <p class="muted">About: <a href={`/item/${cv.listing_id}`}>{cv.listing_title}</a></p>}
      <div class="thread">
        {results.length === 0 && <p class="empty">Say hello and ask your question.</p>}
        {results.map((m) => (
          <div class={`msg ${m.sender_id === user.id ? "mine" : ""}`}>
            <p>{m.body}</p>
            <small>{fmtDate(m.created_at)}</small>
          </div>
        ))}
      </div>
      {isDeletedSlug(cv.shop_slug) ? (
        <p class="panel">This shop has closed, so you can no longer message the maker. For help with an order, open it under <a href="/account">Orders</a> or <a href="/help/about">contact us</a>.</p>
      ) : (
        <form method="post" action={`/messages/${id}`} class="form">
          <Field label="Your message" name="body" rows={3} required maxlength={2000} />
          <button class="btn">Send</button>
        </form>
      )}
    </>
  );
});

app.post("/messages/:id", async (c) => {
  const user = c.get("user")!;
  const id = int(c.req.param("id"));
  const cv = await loadConversation(c, id);
  if (!cv) return c.notFound();
  const body = str((await c.req.parseBody()).body, 2000);
  if (body && !isDeletedSlug(cv.shop_slug)) {
    await c.env.DB.batch([
      c.env.DB.prepare("INSERT INTO messages (conversation_id, sender_id, body) VALUES (?, ?, ?)").bind(id, user.id, body),
      c.env.DB.prepare("UPDATE conversations SET updated_at = datetime('now') WHERE id = ?").bind(id),
    ]);
  }
  return c.redirect(`/messages/${id}`);
});

export default app;
