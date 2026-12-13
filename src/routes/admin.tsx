import { Hono } from "hono";
import type { Child } from "hono/jsx";
import type { Ctx, Env, Vars } from "../lib/util";
import { fmtDate, gbp, int, orderNo, setFlash, str } from "../lib/util";
import { requireAdmin } from "../lib/auth";
import { StatusTag, page } from "../views/layout";

const app = new Hono<{ Bindings: Env; Variables: Vars }>();
app.use("/admin/*", requireAdmin);
app.use("/admin", requireAdmin);

export const adminShell = (c: Ctx, title: string, active: string, body: Child) =>
  page(
    c,
    title,
    <div class="dash">
      <nav class="side" aria-label="Admin">
        <b>Site admin</b>
        {[
          ["/admin", "Shops"],
          ["/admin/listings", "Listings"],
          ["/admin/orders", "Orders"],
          ["/admin/cases", "Returns & disputes"],
          ["/admin/events", "Events"],
          ["/admin/users", "Users"],
        ].map(([href, label]) => (
          <a href={href} class={href === active ? "on" : ""}>{label}</a>
        ))}
      </nav>
      <div class="dash-main">{body}</div>
    </div>
  );

const shell = adminShell;

app.get("/admin", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT s.*, u.name AS owner_name, u.email AS owner_email FROM shops s JOIN users u ON u.id = s.user_id
     ORDER BY (s.status = 'pending') DESC, s.id DESC LIMIT 200`
  ).all<any>();
  const pending = results.filter((s) => s.status === "pending");
  const rest = results.filter((s) => s.status !== "pending");
  return shell(
    c,
    "Shops",
    "/admin",
    <>
      <h1>Shop applications</h1>
      {pending.length === 0 && <p class="empty">No applications waiting.</p>}
      {pending.map((s) => (
        <div class="panel">
          <h2>{s.name} <StatusTag s={s.status} /></h2>
          <p class="muted">{s.owner_name} · {s.owner_email} · {s.location} · applied {fmtDate(s.created_at)}</p>
          <p><i>{s.tagline}</i></p>
          <p class="pre">{s.application}</p>
          <form method="post" action={`/admin/shops/${s.id}`} class="form">
            <label class="field"><span>Note to the maker (optional, shown to them)</span><input name="note" maxlength={300} /></label>
            <div class="actions">
              <button class="btn" name="status" value="approved">Approve</button>
              <button class="btn ghost" name="status" value="rejected">Reject</button>
            </div>
          </form>
        </div>
      ))}
      <h2>All shops</h2>
      {rest.length === 0 && <p class="empty">No shops yet.</p>}
      {rest.map((s) => (
        <div class="row-link">
          <b>{s.name}</b>
          <span class="grow muted">{s.owner_email} · membership: {s.subscription_status} ({s.plan}) · payouts: {s.payouts_ready ? "ready" : "not set up"}</span>
          <StatusTag s={s.status} />
          <form method="post" action={`/admin/shops/${s.id}`}>
            {s.status === "approved" ? (
              <button class="btn small ghost" name="status" value="suspended">Suspend</button>
            ) : (
              <button class="btn small ghost" name="status" value="approved">{s.status === "suspended" ? "Reinstate" : "Approve"}</button>
            )}
          </form>
        </div>
      ))}
    </>
  );
});

app.post("/admin/shops/:id", async (c) => {
  const f = await c.req.parseBody();
  const status = str(f.status, 20);
  if (!["approved", "rejected", "suspended"].includes(status)) return c.notFound();
  await c.env.DB.prepare("UPDATE shops SET status = ?, admin_note = ? WHERE id = ?").bind(status, str(f.note, 300), int(c.req.param("id"))).run();
  setFlash(c, "ok", `Shop ${status}.`);
  return c.redirect("/admin");
});

app.get("/admin/listings", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT l.id, l.title, l.status, l.price_pence, s.name AS shop_name FROM listings l JOIN shops s ON s.id = l.shop_id ORDER BY l.id DESC LIMIT 200`
  ).all<any>();
  return shell(
    c,
    "Listings",
    "/admin/listings",
    <>
      <h1>Listings</h1>
      {results.length === 0 && <p class="empty">No listings yet.</p>}
      {results.map((l) => (
        <div class="row-link">
          <a class="grow" href={`/item/${l.id}`}><b>{l.title}</b> <span class="muted">· {l.shop_name}</span></a>
          <StatusTag s={l.status} />
          <b>{gbp(l.price_pence)}</b>
          {l.status !== "removed" && (
            <form method="post" action={`/admin/listings/${l.id}/remove`}><button class="btn small ghost">Remove</button></form>
          )}
        </div>
      ))}
    </>
  );
});

app.post("/admin/listings/:id/remove", async (c) => {
  await c.env.DB.prepare("UPDATE listings SET status = 'removed' WHERE id = ?").bind(int(c.req.param("id"))).run();
  setFlash(c, "ok", "Listing removed.");
  return c.redirect("/admin/listings");
});

app.get("/admin/orders", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT o.id, o.status, o.total_pence, o.created_at, o.payment_provider, u.email,
       (SELECT GROUP_CONCAT(s.name, ', ') FROM shop_orders so JOIN shops s ON s.id = so.shop_id WHERE so.order_id = o.id) AS shops
     FROM orders o JOIN users u ON u.id = o.buyer_id ORDER BY o.id DESC LIMIT 200`
  ).all<any>();
  return shell(
    c,
    "Orders",
    "/admin/orders",
    <>
      <h1>Orders</h1>
      {results.length === 0 && <p class="empty">No orders yet.</p>}
      {results.map((o) => (
        <div class="row-link">
          <span><b>{orderNo(o.id)}</b> · {fmtDate(o.created_at)}</span>
          <span class="grow muted">{o.email} → {o.shops} · {o.payment_provider}</span>
          <StatusTag s={o.status} />
          <b>{gbp(o.total_pence)}</b>
        </div>
      ))}
    </>
  );
});

app.get("/admin/users", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT u.id, u.name, u.email, u.role, u.created_at, s.name AS shop_name FROM users u LEFT JOIN shops s ON s.user_id = u.id ORDER BY u.id DESC LIMIT 300`
  ).all<any>();
  return shell(
    c,
    "Users",
    "/admin/users",
    <>
      <h1>Users</h1>
      {results.map((u) => (
        <div class="row-link">
          <b>{u.name}</b>
          <span class="grow muted">{u.email}{u.shop_name && ` · shop: ${u.shop_name}`}</span>
          {u.role === "admin" && <span class="tag good">admin</span>}
          <small>joined {fmtDate(u.created_at)}</small>
        </div>
      ))}
    </>
  );
});

export default app;
