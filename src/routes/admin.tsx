import { Hono } from "hono";
import type { Child } from "hono/jsx";
import type { Ctx, Env, Vars } from "../lib/util";
import type { Shop } from "../lib/util";
import { fmtDate, gbp, int, orderNo, setFlash, str } from "../lib/util";
import { requireAdmin } from "../lib/auth";
import { StatusTag, page } from "../views/layout";
import { sendMail } from "../lib/mail";
import { SHOP_NOT_DELETED_SQL, deleteShop, deletionBlockers, shopDeleted } from "../lib/shops";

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

/** Opens the "Are you sure?" pop-up (see app.js), which is the only thing that sends the delete. */
const DeleteButton = ({ s }: { s: any }) => (
  <button type="button" class="btn small danger" data-delete-shop={s.id} data-name={s.name} data-listings={s.listing_count} aria-haspopup="dialog" aria-label={`Delete ${s.name}`}>Delete</button>
);

const DeleteDialog = () => (
  <dialog class="confirm" id="delete-shop" aria-labelledby="delete-shop-title">
    <form method="post">
      <h2 id="delete-shop-title">Are you sure?</h2>
      <p>You are about to delete <b data-shop-name></b><span data-shop-listings></span>.</p>
      <ul>
        <li>Its page, listings, photos and discount codes are removed for good.</li>
        <li>The maker's membership is cancelled. They keep their account and can apply again.</li>
        <li>Past orders are kept, so buyers and your records are not affected.</li>
      </ul>
      <p><b>This cannot be undone.</b> To hide a shop for a while, use Suspend instead.</p>
      <input type="hidden" name="confirm" value="yes" />
      <div class="actions">
        <button type="button" class="btn ghost" data-close-dialog autofocus>Cancel</button>
        <button class="btn danger">Yes, delete shop</button>
      </div>
    </form>
  </dialog>
);

app.get("/admin", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT s.*, u.name AS owner_name, u.email AS owner_email, (SELECT COUNT(*) FROM listings l WHERE l.shop_id = s.id AND l.status != 'removed') AS listing_count
     FROM shops s JOIN users u ON u.id = s.user_id WHERE ${SHOP_NOT_DELETED_SQL}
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
              <DeleteButton s={s} />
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
          <DeleteButton s={s} />
        </div>
      ))}
      <DeleteDialog />
    </>
  );
});

app.post("/admin/shops/:id/delete", async (c) => {
  const shop = await c.env.DB.prepare("SELECT * FROM shops WHERE id = ?").bind(int(c.req.param("id"))).first<Shop>();
  if (!shop || shopDeleted(shop)) return c.notFound();
  // Only the pop-up's own button sends this.
  if ((await c.req.parseBody()).confirm !== "yes") return c.redirect("/admin");
  const blockers = await deletionBlockers(c.env.DB, shop.id);
  if (blockers.length) {
    setFlash(c, "err", `${shop.name} has not been deleted: ${blockers.join("; ")}. Suspend the shop to stop new orders, sort these out, then delete it.`);
    return c.redirect("/admin");
  }
  let files: string[];
  try {
    files = await deleteShop(c.env, shop);
  } catch (e) {
    console.error("shop deletion failed", shop.id, e);
    setFlash(c, "err", `${shop.name} could not be deleted. Please try again.`);
    return c.redirect("/admin");
  }
  // The shop has already gone, so tidying up its photos can finish after the page loads. R2 deletes up to 1,000 at a time.
  c.executionCtx.waitUntil(
    (async () => {
      for (let i = 0; i < files.length; i += 1000) await c.env.IMAGES.delete(files.slice(i, i + 1000));
    })().catch((e) => console.error("deleting shop photos failed", shop.id, e))
  );
  setFlash(c, "ok", `${shop.name} has been deleted.`);
  return c.redirect("/admin");
});

app.post("/admin/shops/:id", async (c) => {
  const f = await c.req.parseBody();
  const status = str(f.status, 20);
  if (!["approved", "rejected", "suspended"].includes(status)) return c.notFound();
  await c.env.DB.prepare("UPDATE shops SET status = ?, admin_note = ? WHERE id = ? AND slug NOT LIKE '~%'").bind(status, str(f.note, 300), int(c.req.param("id"))).run();
  setFlash(c, "ok", `Shop ${status}.`);
  return c.redirect("/admin");
});

app.get("/admin/listings", async (c) => {
  const q = str(c.req.query("q"), 80);
  const onlySuspended = c.req.query("suspended") === "1";
  const { results } = await c.env.DB.prepare(
    `SELECT l.id, l.title, l.status, l.price_pence, l.suspended, l.suspended_reason, l.suspended_at, s.name AS shop_name FROM listings l JOIN shops s ON s.id = l.shop_id
     WHERE (?1 = '' OR l.title LIKE ?2 ESCAPE '\\' OR s.name LIKE ?2 ESCAPE '\\') AND (?3 = 0 OR l.suspended = 1)
     ORDER BY l.suspended DESC, l.id DESC LIMIT 200`
  ).bind(q, `%${q.replace(/[\\%_]/g, "\\$&")}%`, onlySuspended ? 1 : 0).all<any>();
  return shell(
    c,
    "Listings",
    "/admin/listings",
    <>
      <h1>Listings</h1>
      <p class="muted">Suspend a listing to take it off sale while a problem is sorted out. The maker is emailed your reason, can still edit the listing, but cannot put it back on sale until you restore it. Remove deletes a listing for good.</p>
      <form method="get" action="/admin/listings" class="inline">
        <input name="q" value={q} placeholder="Search by item or shop name" aria-label="Search listings" maxlength={80} />
        <label class="check"><input type="checkbox" name="suspended" value="1" checked={onlySuspended} /> Suspended only</label>
        <button class="btn small ghost">Search</button>
      </form>
      {results.length === 0 && <p class="empty">{q || onlySuspended ? "No listings match." : "No listings yet."}</p>}
      {results.map((l) => (
        <div class="row-link">
          <a class="grow" href={`/item/${l.id}`}><b>{l.title}</b> <span class="muted">· {l.shop_name}</span></a>
          {l.suspended ? <span class="tag bad">suspended</span> : <StatusTag s={l.status} />}
          <b>{gbp(l.price_pence)}</b>
          {l.status !== "removed" && (l.suspended ? (
            <form method="post" action={`/admin/listings/${l.id}/restore`}><button class="btn small ghost">Restore</button></form>
          ) : (
            <form method="post" action={`/admin/listings/${l.id}/suspend`} class="inline">
              <input name="reason" required maxlength={300} placeholder="Reason, shown to the maker" aria-label={`Reason for suspending ${l.title}`} />
              <button class="btn small ghost">Suspend</button>
            </form>
          ))}
          {l.status !== "removed" && (
            <form method="post" action={`/admin/listings/${l.id}/remove`}><button class="btn small ghost">Remove</button></form>
          )}
          {!!l.suspended && <small class="muted suspend-reason">Suspended {fmtDate(l.suspended_at)}: {l.suspended_reason}</small>}
        </div>
      ))}
    </>
  );
});

/** Tell the maker by email when one of their listings is suspended or restored. */
function tellMaker(c: Ctx, listingId: number, subject: string, paragraphs: string[]) {
  c.executionCtx.waitUntil(
    (async () => {
      const row = await c.env.DB.prepare("SELECT u.email FROM listings l JOIN shops s ON s.id = l.shop_id JOIN users u ON u.id = s.user_id WHERE l.id = ?").bind(listingId).first<{ email: string }>();
      if (!row?.email) return;
      await sendMail(c.env, { to: row.email.toLowerCase(), subject, paragraphs, button: { label: "View the listing", url: `${new URL(c.req.url).origin}/seller/listings/${listingId}` } });
    })().catch((e) => console.error("listing suspension email failed", e))
  );
}

app.post("/admin/listings/:id/suspend", async (c) => {
  const id = int(c.req.param("id"));
  const reason = str((await c.req.parseBody()).reason, 300);
  if (!reason) {
    setFlash(c, "err", "Please give a reason, so the maker knows what to put right.");
    return c.redirect("/admin/listings");
  }
  const l = await c.env.DB.prepare("UPDATE listings SET suspended = 1, suspended_reason = ?, suspended_at = datetime('now'), status = 'draft' WHERE id = ? AND status != 'removed' AND suspended = 0 RETURNING title").bind(reason, id).first<{ title: string }>();
  if (l) {
    setFlash(c, "ok", `“${l.title}” is suspended and off sale. The maker has been emailed.`);
    tellMaker(c, id, `Your listing “${l.title}” has been suspended`, [
      `We have taken your listing “${l.title}” off sale on ${c.env.SITE_NAME}.`,
      `Reason: ${reason}`,
      "You can still edit the listing. It cannot go back on sale until we restore it, so once you have put things right, reply to us and we will take another look. The rest of your shop is not affected.",
    ]);
  }
  return c.redirect("/admin/listings");
});

app.post("/admin/listings/:id/restore", async (c) => {
  const id = int(c.req.param("id"));
  const l = await c.env.DB.prepare("UPDATE listings SET suspended = 0, suspended_reason = '', suspended_at = NULL WHERE id = ? AND suspended = 1 RETURNING title").bind(id).first<{ title: string }>();
  if (l) {
    setFlash(c, "ok", `“${l.title}” is restored. It is a draft until the maker puts it back on sale.`);
    tellMaker(c, id, `Your listing “${l.title}” has been restored`, [
      `Your listing “${l.title}” is no longer suspended on ${c.env.SITE_NAME}.`,
      "It is saved as a draft. Open the listing, set it to on sale and save it when you are ready.",
    ]);
  }
  return c.redirect("/admin/listings");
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
    `SELECT u.id, u.name, u.email, u.role, u.created_at, s.name AS shop_name FROM users u LEFT JOIN shops s ON s.user_id = u.id AND ${SHOP_NOT_DELETED_SQL} ORDER BY u.id DESC LIMIT 300`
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
