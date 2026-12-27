import { Hono } from "hono";
import type { Child } from "hono/jsx";
import type { Ctx, Env, Vars } from "../lib/util";
import { fmtDate, gbp, int, orderNo, setFlash, str, toPence } from "../lib/util";
import { requireAdmin, requireShop, requireUser } from "../lib/auth";
import { sendMail } from "../lib/mail";
import { isDeletedSlug } from "../lib/shops";
import { Field } from "../views/layout";
import { accountShell } from "./account";
import { sellerShell } from "./seller";
import { adminShell } from "./admin";

/**
 * Returns and disputes ("cases"). A buyer raises one about a single shop's part of an order,
 * the seller responds (reply, agree or decline), and the buyer can ask the site admin to step in.
 * Refunds are not sent automatically: when one is agreed it is flagged for the admin to send.
 */

const app = new Hono<{ Bindings: Env; Variables: Vars }>();
app.use("/account/*", requireUser);
app.use("/seller/cases/*", requireShop);
app.use("/seller/cases", requireShop);
app.use("/admin/cases/*", requireAdmin);
app.use("/admin/cases", requireAdmin);

type Role = "buyer" | "seller" | "admin";

export const CASE_WINDOW_DAYS = 60;
export const ESCALATE_AFTER_DAYS = 3;

const REASONS: Record<string, { label: string; kind: "return" | "dispute"; needsDispatch?: boolean }> = {
  return: { label: "I would like to return it", kind: "return", needsDispatch: true },
  not_received: { label: "It has not arrived", kind: "dispute" },
  damaged: { label: "It arrived damaged or faulty", kind: "dispute", needsDispatch: true },
  not_as_described: { label: "It is not as described", kind: "dispute", needsDispatch: true },
  wrong_item: { label: "I was sent the wrong item", kind: "dispute", needsDispatch: true },
  other: { label: "Something else", kind: "dispute" },
};
const WANTED: Record<string, string> = { refund: "A refund", replacement: "A replacement", other: "Something else" };
const OUTCOMES: Record<string, string> = {
  refund: "Refund now, no need to send the item back",
  return: "Buyer sends the item back, then a refund",
  replacement: "Send a replacement",
};
const EVENTS: Record<string, string> = {
  opened: "opened this",
  accepted: "agreed to this",
  declined: "declined this",
  received: "confirmed the item came back",
  escalated: "asked Cumbria Handmade to step in",
  refunded: "marked the refund as sent",
  closed: "closed this",
};

const CaseTag = ({ k }: { k: any }) => {
  const [cls, label] =
    k.status === "closed" ? ["muted", "closed"] :
    k.status === "escalated" ? ["bad", "with Cumbria Handmade"] :
    k.status === "accepted" ? ["good", "agreed"] :
    k.status === "declined" ? ["bad", "declined"] : ["warn", "open"];
  return <span class={`tag ${cls}`}>{label}</span>;
};

const RefundNote = ({ k }: { k: any }) =>
  k.refund_status === "sent" ? <span class="tag good">refund sent</span> :
  k.refund_status === "due" ? <span class="tag warn">refund being arranged</span> :
  k.refund_status === "awaiting_return" ? <span class="tag warn">waiting for item to come back</span> : null;

const CASE_SELECT = `k.*, so.order_id, so.total_pence AS so_total, so.status AS so_status, so.tracking, so.dispatched_at, so.transfer_ref,
  (SELECT o.payment_ref FROM orders o WHERE o.id = so.order_id) AS payment_ref,
  s.name AS shop_name, s.slug AS shop_slug, s.user_id AS seller_user_id, u.name AS buyer_name, u.email AS buyer_email,
  (SELECT GROUP_CONCAT(oi.title, ', ') FROM order_items oi WHERE oi.shop_order_id = k.shop_order_id) AS titles
  FROM cases k JOIN shop_orders so ON so.id = k.shop_order_id JOIN shops s ON s.id = k.shop_id JOIN users u ON u.id = k.buyer_id`;

const base = (role: Role) => (role === "buyer" ? "/account/cases" : role === "seller" ? "/seller/cases" : "/admin/cases");
const shellFor = (c: Ctx, role: Role, title: string, body: Child) =>
  role === "buyer" ? accountShell(c, title, "/account/cases", body) : role === "seller" ? sellerShell(c, title, "/seller/cases", body) : adminShell(c, title, "/admin/cases", body);

/** Load a case only if the signed-in person may see it in the given role. */
async function loadCase(c: Ctx, role: Role, id: number) {
  if (!Number.isFinite(id)) return null;
  const k = await c.env.DB.prepare(`SELECT ${CASE_SELECT} WHERE k.id = ?`).bind(id).first<any>();
  if (!k) return null;
  if (role === "buyer" && k.buyer_id !== c.get("user")!.id) return null;
  if (role === "seller" && k.shop_id !== c.get("shop")?.id) return null;
  if (role === "admin" && c.get("user")?.role !== "admin") return null;
  return k;
}

const canEscalate = (k: any) =>
  k.status === "declined" || (["open", "accepted"].includes(k.status) && Date.now() - new Date(k.created_at.replace(" ", "T") + "Z").getTime() > ESCALATE_AFTER_DAYS * 86_400_000);

/** Emails go out after the response; a failure is logged and never blocks the page. */
function notify(c: Ctx, to: Role, k: { id: number; buyer_email?: string; seller_user_id?: number; shop_order_id: number }, subject: string, line: string) {
  const origin = new URL(c.req.url).origin;
  c.executionCtx.waitUntil(
    (async () => {
      let email: string | undefined | null = to === "buyer" ? k.buyer_email : to === "admin" ? c.env.ADMIN_EMAIL : null;
      if (to === "seller") email = (await c.env.DB.prepare("SELECT email FROM users WHERE id = ?").bind(k.seller_user_id).first<{ email: string }>())?.email;
      if (!email) return;
      await sendMail(c.env, {
        to: email.toLowerCase(),
        subject: `${subject} (order ${orderNo(k.shop_order_id)})`,
        paragraphs: [line],
        button: { label: "View and reply", url: `${origin}${base(to)}/${k.id}` },
        footer: `Please reply on ${c.env.SITE_NAME} rather than to this email.`,
      });
    })().catch((e) => console.error("case email failed", e))
  );
}

async function addEntry(c: Ctx, caseId: number, role: Role, event: string, body: string, set: string, binds: unknown[] = []) {
  await c.env.DB.batch([
    c.env.DB.prepare("INSERT INTO case_messages (case_id, author_id, author_role, event, body) VALUES (?, ?, ?, ?, ?)").bind(caseId, c.get("user")!.id, role, event, body),
    c.env.DB.prepare(`UPDATE cases SET ${set}, updated_at = datetime('now') WHERE id = ?`).bind(...binds, caseId),
  ]);
}

// ---------- Buyer: raise a problem ----------

async function loadShopOrderForBuyer(c: Ctx, soId: number) {
  if (!Number.isFinite(soId)) return null;
  return c.env.DB.prepare(
    `SELECT so.id, so.status, so.total_pence, so.shop_id, so.order_id, o.created_at, s.name AS shop_name, s.slug AS shop_slug, s.user_id AS seller_user_id,
       (SELECT GROUP_CONCAT(oi.title, ', ') FROM order_items oi WHERE oi.shop_order_id = so.id) AS titles,
       (SELECT id FROM cases k WHERE k.shop_order_id = so.id AND k.status != 'closed') AS active_case,
       (julianday('now') - julianday(o.created_at)) AS age_days
     FROM shop_orders so JOIN orders o ON o.id = so.order_id JOIN shops s ON s.id = so.shop_id
     WHERE so.id = ? AND o.buyer_id = ? AND so.status IN ('paid', 'dispatched')`
  )
    .bind(soId, c.get("user")!.id)
    .first<any>();
}

const NewCaseForm = ({ so, error, v }: { so: any; error?: string; v?: Record<string, string> }) => (
  <>
    <p><a href={`/account/orders/${so.order_id}`}>← Back to your order</a></p>
    <h1>Report a problem or return an item</h1>
    <p class="muted">Order {orderNo(so.id)} from {so.shop_name}: {so.titles}</p>
    {error && <div class="flash err">{error}</div>}
    <form method="post" action={`/account/orders/${so.id}/problem`} class="form">
      <label class="field">
        <span>What is the problem?</span>
        <select name="reason" required>
          <option value="">Please choose…</option>
          {Object.entries(REASONS)
            .filter(([, r]) => !r.needsDispatch || so.status === "dispatched")
            .map(([key, r]) => <option value={key} selected={v?.reason === key}>{r.label}</option>)}
        </select>
        {so.status !== "dispatched" && <small>This order has not been posted or collected yet, so returns and damage reports are not available.</small>}
      </label>
      <label class="field">
        <span>What would you like to happen?</span>
        <select name="wanted">
          {Object.entries(WANTED).map(([key, label]) => <option value={key} selected={v?.wanted === key}>{label}</option>)}
        </select>
      </label>
      <Field label={isDeletedSlug(so.shop_slug) ? "Tell us what happened" : "Tell the maker what happened"} name="body" rows={5} required maxlength={2000} value={v?.body} hint="Include anything that helps, such as what is damaged or when you expected it." />
      <button class="btn">Send to {isDeletedSlug(so.shop_slug) ? "Cumbria Handmade" : so.shop_name}</button>
    </form>
    {isDeletedSlug(so.shop_slug)
      ? <p class="muted">This shop has closed, so your report comes straight to us.</p>
      : <p class="muted">The maker is asked to reply first. If you cannot agree, you can ask {`Cumbria Handmade`} to step in after {ESCALATE_AFTER_DAYS} days, or straight away if they decline.</p>}
  </>
);

app.get("/account/orders/:soId/problem", async (c) => {
  const so = await loadShopOrderForBuyer(c, int(c.req.param("soId")));
  if (!so) return c.notFound();
  if (so.active_case) return c.redirect(`/account/cases/${so.active_case}`);
  if (so.age_days > CASE_WINDOW_DAYS) {
    setFlash(c, "err", `Problems can be reported for ${CASE_WINDOW_DAYS} days after ordering. Please message the maker instead.`);
    return c.redirect(`/account/orders/${so.order_id}`);
  }
  return accountShell(c, "Report a problem", "/account/cases", <NewCaseForm so={so} />);
});

app.post("/account/orders/:soId/problem", async (c) => {
  const so = await loadShopOrderForBuyer(c, int(c.req.param("soId")));
  if (!so) return c.notFound();
  if (so.active_case) return c.redirect(`/account/cases/${so.active_case}`);
  if (so.age_days > CASE_WINDOW_DAYS) return c.redirect(`/account/orders/${so.order_id}`);
  const f = await c.req.parseBody();
  const v = { reason: str(f.reason, 30), wanted: str(f.wanted, 30), body: str(f.body, 2000) };
  const reason = REASONS[v.reason];
  const fail = (error: string) => accountShell(c, "Report a problem", "/account/cases", <NewCaseForm so={so} error={error} v={v} />);
  if (!reason || (reason.needsDispatch && so.status !== "dispatched")) return fail("Please choose what the problem is.");
  if (!(v.wanted in WANTED)) return fail("Please choose what you would like to happen.");
  if (v.body.length < 10) return fail("Please describe the problem in a sentence or two.");
  let caseId: number;
  try {
    const res = await c.env.DB.prepare("INSERT INTO cases (shop_order_id, shop_id, buyer_id, kind, reason, wanted) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(so.id, so.shop_id, c.get("user")!.id, reason.kind, v.reason, v.wanted)
      .run();
    caseId = res.meta.last_row_id as number;
  } catch {
    // The unique index stops a second case being opened for the same order (for example a double click).
    const existing = await c.env.DB.prepare("SELECT id FROM cases WHERE shop_order_id = ? AND status != 'closed'").bind(so.id).first<{ id: number }>();
    return c.redirect(existing ? `/account/cases/${existing.id}` : `/account/orders/${so.order_id}`);
  }
  await c.env.DB.prepare("INSERT INTO case_messages (case_id, author_id, author_role, event, body) VALUES (?, ?, 'buyer', 'opened', ?)").bind(caseId, c.get("user")!.id, v.body).run();
  if (isDeletedSlug(so.shop_slug)) {
    // Nobody is left to answer for a closed shop, so we deal with it ourselves.
    await c.env.DB.prepare("UPDATE cases SET status = 'escalated', waiting_on = 'admin' WHERE id = ?").bind(caseId).run();
    notify(c, "admin", { id: caseId, shop_order_id: so.id }, "A problem has been reported with a closed shop", `A buyer has reported a problem on order ${orderNo(so.id)} (${so.titles}) from ${so.shop_name}, which has closed. Reason: ${reason.label}.`);
    setFlash(c, "ok", "Sent to us. We will email you when we reply.");
    return c.redirect(`/account/cases/${caseId}`);
  }
  notify(c, "seller", { id: caseId, seller_user_id: so.seller_user_id, shop_order_id: so.id }, reason.kind === "return" ? "A buyer has asked to return an item" : "A buyer has reported a problem",
    `A buyer has ${reason.kind === "return" ? "asked to return an item" : "reported a problem"} on order ${orderNo(so.id)} (${so.titles}). Reason: ${reason.label}. Please reply within ${ESCALATE_AFTER_DAYS} days.`);
  setFlash(c, "ok", `Sent to ${so.shop_name}. We will email you when they reply.`);
  return c.redirect(`/account/cases/${caseId}`);
});

// ---------- Lists ----------

const CaseRow = ({ k, role }: { k: any; role: Role }) => (
  <a class="row-link" href={`${base(role)}/${k.id}`}>
    <span><b>{k.kind === "return" ? "Return" : "Problem"}</b> · {orderNo(k.shop_order_id)}</span>
    <span class="grow muted">
      {REASONS[k.reason]?.label ?? k.reason} · {role === "buyer" ? k.shop_name : role === "seller" ? k.buyer_name : `${k.buyer_name} / ${k.shop_name}`} · {k.titles}
    </span>
    {k.status !== "closed" && k.waiting_on === role && <span class="tag warn">needs your reply</span>}
    <RefundNote k={k} />
    <CaseTag k={k} />
    <small class="muted">{fmtDate(k.updated_at)}</small>
  </a>
);

app.get("/account/cases", async (c) => {
  const { results } = await c.env.DB.prepare(`SELECT ${CASE_SELECT} WHERE k.buyer_id = ? ORDER BY k.status = 'closed', k.updated_at DESC LIMIT 100`).bind(c.get("user")!.id).all<any>();
  return accountShell(c, "Returns and problems", "/account/cases",
    <>
      <h1>Returns and problems</h1>
      <p class="muted">To report a problem or return something, open the order from <a href="/account">your orders</a> and choose “Report a problem or return”.</p>
      {results.length === 0 && <p class="empty">You have not reported any problems.</p>}
      {results.map((k) => <CaseRow k={k} role="buyer" />)}
    </>
  );
});

app.get("/seller/cases", async (c) => {
  const { results } = await c.env.DB.prepare(`SELECT ${CASE_SELECT} WHERE k.shop_id = ? ORDER BY k.status = 'closed', k.waiting_on != 'seller', k.updated_at DESC LIMIT 200`).bind(c.get("shop")!.id).all<any>();
  const open = results.filter((k) => k.status !== "closed");
  return sellerShell(c, "Returns and disputes", "/seller/cases",
    <>
      <h1>Returns and disputes</h1>
      <p class="muted">
        When a buyer asks to return something or reports a problem, it appears here. Please reply within {ESCALATE_AFTER_DAYS} days.
        After that, or if you decline, the buyer can ask Cumbria Handmade to step in.
      </p>
      {results.length === 0 && <p class="empty">No returns or disputes. Long may it last.</p>}
      {open.map((k) => <CaseRow k={k} role="seller" />)}
      {results.length > open.length && <h2>Closed</h2>}
      {results.filter((k) => k.status === "closed").map((k) => <CaseRow k={k} role="seller" />)}
    </>
  );
});

app.get("/admin/cases", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT ${CASE_SELECT} ORDER BY k.status = 'closed', k.refund_status != 'due', k.status != 'escalated', k.updated_at DESC LIMIT 300`
  ).all<any>();
  const refunds = results.filter((k) => k.refund_status === "due");
  const escalated = results.filter((k) => k.status === "escalated" && k.refund_status !== "due");
  const rest = results.filter((k) => !refunds.includes(k) && !escalated.includes(k));
  return adminShell(c, "Returns and disputes", "/admin/cases",
    <>
      <h1>Returns and disputes</h1>
      <h2>Refunds to send ({refunds.length})</h2>
      <p class="muted">A refund has been agreed on these. Send it from your Stripe dashboard, then open the case and mark the refund as sent.</p>
      {refunds.length === 0 && <p class="empty">No refunds waiting.</p>}
      {refunds.map((k) => <CaseRow k={k} role="admin" />)}
      <h2>Waiting for your decision ({escalated.length})</h2>
      {escalated.length === 0 && <p class="empty">Nothing has been passed to you.</p>}
      {escalated.map((k) => <CaseRow k={k} role="admin" />)}
      <h2>All others</h2>
      {rest.length === 0 && <p class="empty">No other cases.</p>}
      {rest.map((k) => <CaseRow k={k} role="admin" />)}
    </>
  );
});

/** Stripe dashboard address for a payment or transfer; sandbox and test keys live under /test. */
const stripeDashboard = (c: Ctx, path: string) => `https://dashboard.stripe.com${c.env.STRIPE_SECRET_KEY?.startsWith("sk_live_") || c.env.STRIPE_SECRET_KEY?.startsWith("rk_live_") ? "" : "/test"}/${path}`;

const StripeRefundSteps = ({ c, k }: { c: Ctx; k: any }) => {
  const isPayment = typeof k.payment_ref === "string" && /^pi_[A-Za-z0-9]+$/.test(k.payment_ref);
  const isTransfer = typeof k.transfer_ref === "string" && /^tr_[A-Za-z0-9]+$/.test(k.transfer_ref);
  return (
    <>
      <ol class="steps">
        <li>
          {isPayment ? (
            <>
              <a class="btn small" href={stripeDashboard(c, `payments/${k.payment_ref}`)} target="_blank" rel="noopener noreferrer">Open this payment in Stripe</a>{" "}
              and choose <b>Refund</b>. Enter <b>{gbp(k.refund_pence)}</b>.
            </>
          ) : (
            <>Find the payment for order {orderNo(k.shop_order_id)} in your Stripe dashboard and refund <b>{gbp(k.refund_pence)}</b>.</>
          )}
        </li>
        <li>
          {isTransfer ? (
            <>
              Take the money back from the seller:{" "}
              <a href={stripeDashboard(c, `connect/transfers/${k.transfer_ref}`)} target="_blank" rel="noopener noreferrer">open the transfer in Stripe</a> and choose <b>Reverse transfer</b>.
            </>
          ) : (
            <>If the seller has already been paid for this order, reverse that transfer in Stripe too.</>
          )}
        </li>
        <li>Come back here and confirm below, so the buyer is told.</li>
      </ol>
      <p class="muted">
        Stripe opens in a new tab; sign in to the same Stripe account the site uses.
        {isPayment && <> Payment reference: <code>{k.payment_ref}</code>.</>}
        {isTransfer && <> Transfer reference: <code>{k.transfer_ref}</code>.</>}
      </p>
    </>
  );
};

// ---------- Detail page (shared by buyer, seller and admin) ----------

async function showCase(c: Ctx, role: Role) {
  const k = await loadCase(c, role, int(c.req.param("id")));
  if (!k) return c.notFound();
  const { results: entries } = await c.env.DB.prepare(
    "SELECT m.author_role, m.event, m.body, m.created_at, u.name FROM case_messages m JOIN users u ON u.id = m.author_id WHERE m.case_id = ? ORDER BY m.id LIMIT 500"
  ).bind(k.id).all<any>();
  const url = `${base(role)}/${k.id}`;
  const who = (e: any) => (e.author_role === role ? "You" : e.author_role === "buyer" ? `${e.name} (buyer)` : e.author_role === "seller" ? k.shop_name : "Cumbria Handmade");
  const open = k.status !== "closed";
  return shellFor(c, role, `${k.kind === "return" ? "Return" : "Problem"} · ${orderNo(k.shop_order_id)}`,
    <>
      <p><a href={base(role)}>← All returns and {role === "buyer" ? "problems" : "disputes"}</a></p>
      <h1>{k.kind === "return" ? "Return request" : "Problem reported"} <CaseTag k={k} /> <RefundNote k={k} /></h1>
      <div class="panel">
        <p>
          <b>Order {orderNo(k.shop_order_id)}</b> · {k.titles} · {gbp(k.so_total)}
          {role === "buyer" && <> · <a href={`/account/orders/${k.order_id}`}>View order</a></>}
          {role === "seller" && <> · <a href={`/seller/orders/${k.shop_order_id}`}>View order</a></>}
        </p>
        <p class="muted">
          {role !== "buyer" && <>Buyer: {k.buyer_name} · </>}{role !== "seller" && <>Shop: {k.shop_name} · </>}
          {k.so_status === "dispatched" ? <>Posted {fmtDate(k.dispatched_at)}{k.tracking && <> (tracking {k.tracking})</>}</> : "Not posted yet"}
        </p>
        <p><b>Reason:</b> {REASONS[k.reason]?.label ?? k.reason} · <b>Buyer would like:</b> {WANTED[k.wanted] ?? k.wanted}</p>
        {k.outcome && <p><b>Agreed:</b> {OUTCOMES[k.outcome] ?? k.outcome}{k.refund_pence > 0 && <> · Refund of {gbp(k.refund_pence)}</>}</p>}
      </div>

      <div class="thread">
        {entries.map((e) => (
          <div class={`msg ${e.author_role === role ? "mine" : ""} ${e.author_role === "admin" ? "from-admin" : ""}`}>
            <small><b>{who(e)}</b>{e.event && <> {EVENTS[e.event] ?? e.event}</>} · {fmtDate(e.created_at)}</small>
            {e.body && <p>{e.body}</p>}
          </div>
        ))}
      </div>

      {!open && <p class="muted">This was closed on {fmtDate(k.closed_at)}.</p>}

      {open && role === "seller" && k.status === "open" && (
        <div class="panel">
          <h2>Respond</h2>
          <details class="case-action" open>
            <summary>Agree to put it right</summary>
            <form method="post" action={`${url}/accept`} class="form">
              <label class="field">
                <span>How will you put it right?</span>
                <select name="outcome" required>
                  {Object.entries(OUTCOMES).map(([key, label]) => <option value={key} selected={key === (k.wanted === "replacement" ? "replacement" : k.kind === "return" ? "return" : "refund")}>{label}</option>)}
                </select>
              </label>
              <Field label="Refund amount (£)" name="refund" value={(k.so_total / 100).toFixed(2)} maxlength={9} hint={`Up to ${gbp(k.so_total)}, the amount the buyer paid your shop. Ignored for a replacement.`} />
              <Field label="Message to the buyer" name="body" rows={3} required maxlength={2000} hint="For a return, include the address to send it to and who pays the postage." />
              <button class="btn">Agree and tell the buyer</button>
              <small class="muted">Refunds are sent by Cumbria Handmade from the original payment, so you do not need to send money yourself.</small>
            </form>
          </details>
          <details class="case-action">
            <summary>Decline</summary>
            <form method="post" action={`${url}/decline`} class="form">
              <Field label="Explain why" name="body" rows={3} required maxlength={2000} hint="The buyer will be able to ask Cumbria Handmade to step in." />
              <button class="btn danger">Decline and tell the buyer</button>
            </form>
          </details>
        </div>
      )}

      {open && role === "seller" && k.refund_status === "awaiting_return" && (
        <div class="panel">
          <h2>Has the item come back?</h2>
          <form method="post" action={`${url}/received`} class="form">
            <p>Once you have it, confirm here and the refund of {gbp(k.refund_pence)} will be sent to the buyer.</p>
            <button class="btn">I have the item back</button>
          </form>
        </div>
      )}

      {role === "admin" && k.refund_status === "due" && (
        <div class="panel">
          <h2>Refund to send: {gbp(k.refund_pence)}</h2>
          <StripeRefundSteps c={c} k={k} />
          <form method="post" action={`${url}/refunded`} class="form"><button class="btn">Mark refund as sent</button></form>
        </div>
      )}

      {open && role === "admin" && (
        <div class="panel">
          <h2>Decide and close</h2>
          <form method="post" action={`${url}/close`} class="form">
            <label class="field">
              <span>Decision</span>
              <select name="decision">
                <option value="none">No refund</option>
                <option value="refund">Refund the buyer</option>
              </select>
            </label>
            <Field label="Refund amount (£)" name="refund" value={(k.so_total / 100).toFixed(2)} maxlength={9} hint="Only used if you choose to refund." />
            <Field label="Explain your decision to both sides" name="body" rows={3} required maxlength={2000} />
            <button class="btn">Close with this decision</button>
          </form>
        </div>
      )}

      {open && (
        <form method="post" action={`${url}/reply`} class="form">
          <Field label={role === "admin" ? "Message to buyer and seller" : role === "seller" ? "Message to the buyer" : "Message to the maker"} name="body" rows={3} required maxlength={2000} />
          <button class="btn ghost">Send message</button>
        </form>
      )}

      {open && role === "buyer" && (
        <div class="case-buttons">
          <form method="post" action={`${url}/close`}><button class="btn small">This is sorted, close it</button></form>
          {k.status !== "escalated" &&
            (canEscalate(k) ? (
              <form method="post" action={`${url}/escalate`}><button class="btn ghost small">Ask Cumbria Handmade to step in</button></form>
            ) : (
              <small class="muted">If this is not sorted {ESCALATE_AFTER_DAYS} days after you reported it, or the maker declines, you can ask Cumbria Handmade to step in.</small>
            ))}
        </div>
      )}
    </>
  );
}

app.get("/account/cases/:id", (c) => showCase(c, "buyer"));
app.get("/seller/cases/:id", (c) => showCase(c, "seller"));
app.get("/admin/cases/:id", (c) => showCase(c, "admin"));

// ---------- Actions ----------

for (const role of ["buyer", "seller", "admin"] as const) {
  app.post(`${base(role)}/:id/reply`, async (c) => {
    const k = await loadCase(c, role, int(c.req.param("id")));
    if (!k) return c.notFound();
    const body = str((await c.req.parseBody()).body, 2000);
    if (body && k.status !== "closed") {
      // A reply hands the turn to the other side, except while the admin is deciding.
      const waiting = k.status === "escalated" || k.refund_status === "due" ? "admin" : role === "buyer" ? "seller" : role === "seller" ? "buyer" : k.waiting_on;
      await addEntry(c, k.id, role, "", body, "waiting_on = ?", [waiting]);
      if (role !== "buyer") notify(c, "buyer", k, role === "admin" ? "Cumbria Handmade has replied" : `${k.shop_name} has replied`, `There is a new message about your ${k.kind === "return" ? "return" : "problem"} on order ${orderNo(k.shop_order_id)}.`);
      if (role !== "seller") notify(c, "seller", k, role === "admin" ? "Cumbria Handmade has replied" : "The buyer has replied", `There is a new message about a ${k.kind === "return" ? "return" : "problem"} on order ${orderNo(k.shop_order_id)}.`);
    }
    return c.redirect(`${base(role)}/${k.id}`);
  });
}

/** Parse a refund amount, which must be more than nothing and no more than the buyer paid this shop. */
const refundAmount = (input: unknown, max: number) => {
  const p = toPence(input);
  return p !== null && p > 0 && p <= max ? p : null;
};

app.post("/seller/cases/:id/accept", async (c) => {
  const k = await loadCase(c, "seller", int(c.req.param("id")));
  if (!k) return c.notFound();
  const f = await c.req.parseBody();
  const outcome = str(f.outcome, 20);
  const body = str(f.body, 2000);
  const back = `/seller/cases/${k.id}`;
  if (k.status !== "open") return c.redirect(back);
  if (!(outcome in OUTCOMES) || !body) { setFlash(c, "err", "Please choose how you will put it right and write a message to the buyer."); return c.redirect(back); }
  let refund = 0;
  if (outcome !== "replacement") {
    const p = refundAmount(f.refund, k.so_total);
    if (p === null) { setFlash(c, "err", `Please enter a refund amount between £0.01 and ${gbp(k.so_total)}.`); return c.redirect(back); }
    refund = p;
  }
  const refundStatus = outcome === "refund" ? "due" : outcome === "return" ? "awaiting_return" : "";
  await addEntry(c, k.id, "seller", "accepted", body, "status = 'accepted', waiting_on = ?, outcome = ?, refund_pence = ?, refund_status = ?", [refundStatus === "due" ? "admin" : "buyer", outcome, refund, refundStatus]);
  notify(c, "buyer", k, `${k.shop_name} has agreed to put it right`, `${k.shop_name} has agreed: ${OUTCOMES[outcome].toLowerCase()}${refund ? ` (${gbp(refund)})` : ""}. Their message has the details.`);
  if (refundStatus === "due") notify(c, "admin", k, "Refund to send", `${k.shop_name} has agreed a refund of ${gbp(refund)} on order ${orderNo(k.shop_order_id)}. Please send it from Stripe and mark it as sent.`);
  setFlash(c, "ok", "Thank you. The buyer has been told.");
  return c.redirect(back);
});

app.post("/seller/cases/:id/decline", async (c) => {
  const k = await loadCase(c, "seller", int(c.req.param("id")));
  if (!k) return c.notFound();
  const body = str((await c.req.parseBody()).body, 2000);
  const back = `/seller/cases/${k.id}`;
  if (k.status !== "open") return c.redirect(back);
  if (!body) { setFlash(c, "err", "Please explain why you are declining."); return c.redirect(back); }
  await addEntry(c, k.id, "seller", "declined", body, "status = 'declined', waiting_on = 'buyer'");
  notify(c, "buyer", k, `${k.shop_name} has declined your request`, `${k.shop_name} has declined your ${k.kind === "return" ? "return request" : "report"} and explained why. If you disagree, you can ask ${c.env.SITE_NAME} to step in.`);
  setFlash(c, "ok", "The buyer has been told.");
  return c.redirect(back);
});

app.post("/seller/cases/:id/received", async (c) => {
  const k = await loadCase(c, "seller", int(c.req.param("id")));
  if (!k) return c.notFound();
  if (k.status !== "closed" && k.refund_status === "awaiting_return") {
    await addEntry(c, k.id, "seller", "received", "", "refund_status = 'due', waiting_on = 'admin'");
    notify(c, "buyer", k, "Your return has arrived", `${k.shop_name} has your item back. Your refund of ${gbp(k.refund_pence)} is being arranged.`);
    notify(c, "admin", k, "Refund to send", `${k.shop_name} has received a returned item. Please send the refund of ${gbp(k.refund_pence)} on order ${orderNo(k.shop_order_id)} from Stripe and mark it as sent.`);
    setFlash(c, "ok", "Thank you. The refund will now be sent to the buyer.");
  }
  return c.redirect(`/seller/cases/${k.id}`);
});

app.post("/account/cases/:id/escalate", async (c) => {
  const k = await loadCase(c, "buyer", int(c.req.param("id")));
  if (!k) return c.notFound();
  if (k.status !== "escalated" && k.status !== "closed" && canEscalate(k)) {
    await addEntry(c, k.id, "buyer", "escalated", "", "status = 'escalated', waiting_on = 'admin'");
    notify(c, "admin", k, "A dispute needs your decision", `A buyer has asked you to step in on order ${orderNo(k.shop_order_id)} from ${k.shop_name}.`);
    notify(c, "seller", k, "Cumbria Handmade has been asked to step in", `The buyer has asked ${c.env.SITE_NAME} to look at the ${k.kind === "return" ? "return" : "problem"} on order ${orderNo(k.shop_order_id)}. You can add anything you would like us to know.`);
    setFlash(c, "ok", `We will look at this and reply here. You will get an email when we do.`);
  }
  return c.redirect(`/account/cases/${k.id}`);
});

app.post("/account/cases/:id/close", async (c) => {
  const k = await loadCase(c, "buyer", int(c.req.param("id")));
  if (!k) return c.notFound();
  if (k.status !== "closed") {
    // Closing does not cancel a refund that has already been agreed.
    await addEntry(c, k.id, "buyer", "closed", "", "status = 'closed', waiting_on = 'none', closed_at = datetime('now')");
    notify(c, "seller", k, "The buyer has closed their request", `The buyer has marked the ${k.kind === "return" ? "return" : "problem"} on order ${orderNo(k.shop_order_id)} as sorted.`);
    setFlash(c, "ok", "Closed. Thank you for letting us know.");
  }
  return c.redirect(`/account/cases/${k.id}`);
});

app.post("/admin/cases/:id/close", async (c) => {
  const k = await loadCase(c, "admin", int(c.req.param("id")));
  if (!k) return c.notFound();
  const f = await c.req.parseBody();
  const body = str(f.body, 2000);
  const back = `/admin/cases/${k.id}`;
  if (k.status === "closed") return c.redirect(back);
  if (!body) { setFlash(c, "err", "Please explain your decision."); return c.redirect(back); }
  if (f.decision === "refund") {
    const p = refundAmount(f.refund, k.so_total);
    if (p === null) { setFlash(c, "err", `Please enter a refund amount between £0.01 and ${gbp(k.so_total)}.`); return c.redirect(back); }
    await addEntry(c, k.id, "admin", "closed", body, "status = 'closed', waiting_on = 'none', closed_at = datetime('now'), outcome = 'refund', refund_pence = ?, refund_status = CASE WHEN refund_status = 'sent' THEN 'sent' ELSE 'due' END", [p]);
  } else {
    await addEntry(c, k.id, "admin", "closed", body, "status = 'closed', waiting_on = 'none', closed_at = datetime('now'), refund_status = CASE WHEN refund_status = 'sent' THEN 'sent' ELSE '' END");
  }
  for (const to of ["buyer", "seller"] as const) notify(c, to, k, "Cumbria Handmade has made a decision", `${c.env.SITE_NAME} has reviewed the ${k.kind === "return" ? "return" : "problem"} on order ${orderNo(k.shop_order_id)} and closed it with a decision.`);
  setFlash(c, "ok", f.decision === "refund" ? "Closed. Remember to send the refund from Stripe, then mark it as sent." : "Closed.");
  return c.redirect(back);
});

app.post("/admin/cases/:id/refunded", async (c) => {
  const k = await loadCase(c, "admin", int(c.req.param("id")));
  if (!k) return c.notFound();
  if (k.refund_status === "due") {
    await addEntry(c, k.id, "admin", "refunded", "", "refund_status = 'sent', waiting_on = CASE WHEN status = 'closed' THEN 'none' ELSE 'buyer' END");
    notify(c, "buyer", k, "Your refund has been sent", `Your refund of ${gbp(k.refund_pence)} for order ${orderNo(k.shop_order_id)} has been sent to your original payment method. It can take 5 to 10 days to appear.`);
    setFlash(c, "ok", "Marked as sent. The buyer has been told.");
  }
  return c.redirect(`/admin/cases/${k.id}`);
});

export default app;
