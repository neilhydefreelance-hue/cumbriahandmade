import { Hono } from "hono";
import type { Ctx, Env, Vars } from "../lib/util";
import { demoMode, gbp, int, setFlash, str, stripeReady, toPence } from "../lib/util";
import { requireAdmin, requireUser } from "../lib/auth";
import { stripe } from "../lib/stripe";
import { sendMail } from "../lib/mail";
import { toCsv } from "../lib/csv";
import { Field, page } from "../views/layout";
import { accountShell } from "./account";
import { adminShell } from "./admin";
import { sniffImage } from "./seller";
import { SHOP_LIVE_SQL } from "../lib/util";
import { appearanceDates, todayUK } from "./appearances";

/**
 * Events: the admin lists craft fairs and markets with one or more kinds of stall;
 * signed-in makers book a stall and pay the site for it (Stripe Checkout, no seller transfer).
 */

const app = new Hono<{ Bindings: Env; Variables: Vars }>();
app.use("/admin/events/*", requireAdmin);
app.use("/admin/events", requireAdmin);
app.use("/account/stalls", requireUser);
app.use("/events/:id/book", requireUser);
app.use("/events/booking/*", requireUser);

const MAX_STALL_TYPES = 6;
const HOLD_MINUTES = 30; // an unpaid booking keeps its stall this long
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export const bookingNo = (id: number) => "ST-" + String(id).padStart(5, "0");
const isDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(new Date(s + "T12:00:00Z").getTime());
const isTime = (s: string) => /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "Europe/London" }); // YYYY-MM-DD
const longDate = (d: string) => new Date(d + "T12:00:00Z").toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
const shortDate = (d: string) => new Date(d + "T12:00:00Z").toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const times = (e: any) => (e.start_time ? (e.end_time ? `${e.start_time} to ${e.end_time}` : `from ${e.start_time}`) : "");
const bookingOpen = (e: any) => e.status === "published" && e.event_date >= today() && (!e.booking_closes || e.booking_closes >= today());
const paras = (text: string) => text.split(/\n{2,}/).map((p) => <p>{p}</p>);

const STALLS_SQL = `SELECT st.*,
  (SELECT COUNT(*) FROM stall_bookings b WHERE b.stall_id = st.id AND b.status = 'paid') AS paid,
  (SELECT COUNT(*) FROM stall_bookings b WHERE b.stall_id = st.id AND b.status IN ('pending', 'paid')) AS taken
  FROM event_stalls st WHERE st.event_id = ? ORDER BY st.position, st.id`;

/** Unpaid bookings stop holding a stall after a while. */
const releaseStale = (db: D1Database) =>
  db.prepare(`UPDATE stall_bookings SET status = 'cancelled', cancelled_at = datetime('now') WHERE status = 'pending' AND created_at < datetime('now', '-${HOLD_MINUTES} minutes')`).run();

const stripeDashboard = (c: Ctx, path: string) => `https://dashboard.stripe.com${/^(sk|rk)_live_/.test(c.env.STRIPE_SECRET_KEY ?? "") ? "" : "/test"}/${path}`;

const BookingTag = ({ b }: { b: any }) =>
  b.refund_status === "sent" ? <span class="tag muted">refunded</span> :
  b.refund_status === "due" ? <span class="tag warn">refund due</span> :
  b.status === "paid" ? <span class="tag good">{b.price_pence ? "paid" : "confirmed"}</span> :
  b.status === "pending" ? <span class="tag warn">awaiting payment</span> : <span class="tag muted">cancelled</span>;

const EventTag = ({ e }: { e: any }) =>
  e.status === "cancelled" ? <span class="tag bad">cancelled</span> :
  e.status === "draft" ? <span class="tag warn">draft</span> :
  e.event_date < today() ? <span class="tag muted">past</span> : <span class="tag good">published</span>;

/** Confirm a booking once payment is known to have succeeded. Safe to call more than once. */
export async function markStallPaid(env: Env, bookingId: number, paymentRef: string | null, origin?: string): Promise<boolean> {
  // A late payment can arrive after the hold ran out, so a released booking is revived rather than left unpaid-for.
  const res = await env.DB.prepare(
    "UPDATE stall_bookings SET status = 'paid', paid_at = datetime('now'), cancelled_at = NULL, payment_ref = COALESCE(?, payment_ref) WHERE id = ? AND (status = 'pending' OR (status = 'cancelled' AND paid_at IS NULL AND refund_status = ''))"
  ).bind(paymentRef, bookingId).run().catch(async (err) => {
    // The stall holder has since made another booking for this event, so this late payment is one too many: flag it for refund.
    console.error("late stall payment could not be applied", bookingId, err);
    await env.DB.prepare("UPDATE stall_bookings SET paid_at = datetime('now'), payment_ref = COALESCE(?, payment_ref), refund_status = 'due' WHERE id = ? AND status = 'cancelled' AND paid_at IS NULL").bind(paymentRef, bookingId).run();
    return null;
  });
  if (!res || !res.meta.changes) return false;
  const b = await env.DB.prepare(
    `SELECT b.*, e.title, e.event_date, e.start_time, e.end_time, e.venue, st.name AS stall_name, COALESCE(NULLIF(b.contact_email, ''), u.email) AS email, u.name AS user_name
     FROM stall_bookings b JOIN events e ON e.id = b.event_id JOIN event_stalls st ON st.id = b.stall_id JOIN users u ON u.id = b.user_id WHERE b.id = ?`
  ).bind(bookingId).first<any>();
  if (!b) return true;
  const base = origin ?? "https://cumbriahandmade.co.uk";
  const when = `${longDate(b.event_date)}${times(b) ? ", " + times(b) : ""}`;
  try {
    await sendMail(env, {
      to: b.email,
      subject: `Your stall is booked: ${b.title}`,
      paragraphs: [
        `Hello ${String(b.user_name).split(" ")[0]},`,
        `Your stall at ${b.title} is confirmed. Booking reference ${bookingNo(b.id)}.`,
        `${b.stall_name} for ${b.business_name}${b.price_pence ? `, ${gbp(b.price_pence)} paid` : ""}.`,
        `${when} at ${b.venue}.`,
      ],
      button: { label: "View your booking", url: `${base}/events/booking/${b.id}` },
    });
    if (env.ADMIN_EMAIL) {
      await sendMail(env, {
        to: env.ADMIN_EMAIL.toLowerCase(),
        subject: `New stall booking: ${b.title}`,
        paragraphs: [`${b.business_name} has booked ${b.stall_name} at ${b.title} (${shortDate(b.event_date)})${b.price_pence ? ` and paid ${gbp(b.price_pence)}` : ""}. Reference ${bookingNo(b.id)}.`],
        button: { label: "View bookings", url: `${base}/admin/events/${b.event_id}/bookings` },
      });
    }
  } catch (e) {
    console.error("stall booking email failed", e);
  }
  return true;
}

// ---------- Public pages ----------

app.get("/events", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT e.*, (SELECT MIN(price_pence) FROM event_stalls st WHERE st.event_id = e.id) AS from_pence,
       (SELECT COALESCE(SUM(st.quantity), 0) FROM event_stalls st WHERE st.event_id = e.id) AS stalls,
       (SELECT COUNT(*) FROM stall_bookings b WHERE b.event_id = e.id AND b.status = 'paid') AS booked
     FROM events e WHERE e.status IN ('published', 'cancelled') AND e.event_date >= ? ORDER BY e.event_date, e.id LIMIT 100`
  ).bind(today()).all<any>();
  const { results: makers } = await c.env.DB.prepare(
    `SELECT a.*, s.name AS shop_name, s.slug AS shop_slug FROM shop_appearances a JOIN shops s ON s.id = a.shop_id
     WHERE a.ends_on >= ? AND ${SHOP_LIVE_SQL} ORDER BY a.starts_on, a.id LIMIT 60`
  ).bind(todayUK()).all<any>();
  return page(c, "Events",
    <>
      <h1>Events</h1>
      <p class="muted">Craft fairs and markets across Cumbria. Come along to meet the makers, or book a stall and sell your own work.</p>
      {results.length === 0 && <p class="empty">No events are planned at the moment. Please check back soon.</p>}
      <div class="event-list">
        {results.map((e) => (
          <a class="event-card" href={`/events/${e.id}`}>
            {e.image_key ? <img src={`/img/${e.image_key}`} alt="" loading="lazy" /> : <div class="event-date-block"><b>{new Date(e.event_date + "T12:00:00Z").getUTCDate()}</b><span>{new Date(e.event_date + "T12:00:00Z").toLocaleDateString("en-GB", { month: "short", timeZone: "UTC" })}</span></div>}
            <div>
              <h2>{e.title} {e.status === "cancelled" && <span class="tag bad">cancelled</span>}</h2>
              <p><b>{longDate(e.event_date)}</b>{times(e) && <> · {times(e)}</>}</p>
              <p class="muted">{e.venue}</p>
              {e.summary && <p>{e.summary}</p>}
              {e.status === "published" && e.stalls > 0 && (
                <p class="muted">
                  {bookingOpen(e) ? (e.booked >= e.stalls ? "Stalls fully booked" : `Stalls from ${e.from_pence ? gbp(e.from_pence) : "free"} · ${e.stalls - e.booked} left`) : "Stall booking has closed"}
                </p>
              )}
            </div>
          </a>
        ))}
      </div>
      {makers.length > 0 && (
        <section class="find-us">
          <h2>Meet our makers elsewhere</h2>
          <p class="muted">Other fairs and markets where our makers will have a stall. These are not run by {c.env.SITE_NAME}, so please check with the organiser before you travel.</p>
          <ul class="appearances">
            {makers.map((a) => (
              <li>
                <b>{a.name}</b>
                <span>{appearanceDates(a)}{a.times && <> · {a.times}</>}</span>
                <span class="muted">{a.venue}</span>
                <span>With <a href={`/shop/${a.shop_slug}`}>{a.shop_name}</a>{a.url && <> · <a href={a.url} rel="nofollow noopener" target="_blank">Event details</a></>}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
});

app.get("/events/:id", async (c) => {
  const id = int(c.req.param("id"));
  if (!Number.isFinite(id)) return c.notFound();
  const user = c.get("user");
  const e = await c.env.DB.prepare("SELECT * FROM events WHERE id = ?").bind(id).first<any>();
  if (!e || (e.status === "draft" && user?.role !== "admin")) return c.notFound();
  await releaseStale(c.env.DB);
  const { results: stalls } = await c.env.DB.prepare(STALLS_SQL).bind(id).all<any>();
  const mine = user ? await c.env.DB.prepare("SELECT id, status FROM stall_bookings WHERE event_id = ? AND user_id = ? AND status IN ('pending', 'paid')").bind(id, user.id).first<any>() : null;
  const open = bookingOpen(e);
  return page(c, e.title,
    <>
      <p><a href="/events">← All events</a></p>
      {e.status === "draft" && <div class="flash err">Draft: only you can see this event until it is published.</div>}
      {e.status === "cancelled" && <div class="flash err">This event has been cancelled.</div>}
      <div class="event-detail">
        <div>
          {e.image_key && <img class="event-img" src={`/img/${e.image_key}`} alt="" />}
          <h1>{e.title}</h1>
          <p class="event-when"><b>{longDate(e.event_date)}</b>{times(e) && <> · {times(e)}</>}</p>
          <p><b>{e.venue}</b>{e.address && <><br /><span class="muted">{e.address}</span></>}</p>
          {e.description && <div class="prose">{paras(e.description)}</div>}
        </div>
        <aside class="panel">
          <h2>Book a stall</h2>
          {stalls.length === 0 && <p class="muted">Stalls are not being offered for this event.</p>}
          {mine && (
            <p class="flash ok">
              {mine.status === "paid" ? "You have a stall at this event." : "You have a booking waiting for payment."}{" "}
              <a href={`/events/booking/${mine.id}`}>View your booking</a>
            </p>
          )}
          {stalls.map((st) => {
            const left = Math.max(0, st.quantity - st.taken);
            return (
              <div class="stall-option">
                <div>
                  <b>{st.name}</b> <span class="price">{st.price_pence ? gbp(st.price_pence) : "Free"}</span>
                  {st.description && <p class="muted">{st.description}</p>}
                  <small class="muted">{left === 0 ? "Fully booked" : `${left} of ${st.quantity} left`}</small>
                </div>
                {open && !mine && left > 0 && <a class="btn small" href={`/events/${e.id}/book?stall=${st.id}`}>Book</a>}
              </div>
            );
          })}
          {stalls.length > 0 && !open && e.status === "published" && <p class="muted">Stall booking has closed for this event.</p>}
          {stalls.length > 0 && open && e.booking_closes && <p class="muted">Booking closes on {shortDate(e.booking_closes)}.</p>}
          {stalls.length > 0 && open && !user && <p class="muted">You will be asked to sign in or create a free account to book.</p>}
          {stalls.length > 0 && <p><a href="/help/stall-terms">Stall booking terms and conditions</a></p>}
        </aside>
      </div>
    </>
  );
});

// ---------- Booking ----------

async function loadForBooking(c: Ctx) {
  const id = int(c.req.param("id"));
  if (!Number.isFinite(id)) return null;
  const e = await c.env.DB.prepare("SELECT * FROM events WHERE id = ?").bind(id).first<any>();
  if (!e || !bookingOpen(e)) return null;
  await releaseStale(c.env.DB);
  const { results: stalls } = await c.env.DB.prepare(STALLS_SQL).bind(id).all<any>();
  return { e, stalls };
}

const BookForm = ({ e, stalls, v, error }: { e: any; stalls: any[]; v: Record<string, string>; error?: string }) => (
  <div class="narrow">
    <p><a href={`/events/${e.id}`}>← Back to the event</a></p>
    <h1>Book a stall</h1>
    <p class="muted">{e.title} · {longDate(e.event_date)} · {e.venue}</p>
    {error && <div class="flash err">{error}</div>}
    <form method="post" action={`/events/${e.id}/book`} class="form">
      <label class="field">
        <span>Stall</span>
        <select name="stall" required>
          {stalls.map((st) => {
            const left = Math.max(0, st.quantity - st.taken);
            return <option value={st.id} selected={String(st.id) === v.stall} disabled={left === 0}>{st.name} · {st.price_pence ? gbp(st.price_pence) : "Free"}{left === 0 ? " (fully booked)" : ""}</option>;
          })}
        </select>
      </label>
      <Field label="Business or stall name" name="business_name" value={v.business_name} required maxlength={100} hint="Shown on the stall plan and to the organiser." />
      <Field label="What will you sell?" name="sells" value={v.sells} rows={3} required maxlength={600} hint="Everything must be made by you." />
      <Field label="Email address" name="email" type="email" value={v.email} required maxlength={200} autocomplete="email" hint="Your booking confirmation and any updates about the event are sent here." />
      <Field label="Phone number" name="phone" type="tel" value={v.phone} required maxlength={30} autocomplete="tel" hint="For the organiser to reach you on the day." />
      <Field label="Anything the organiser should know? (optional)" name="notes" value={v.notes} rows={2} maxlength={600} hint="For example power, access needs or a gazebo." />
      <label class="check">
        <input type="checkbox" name="agree" value="1" required checked={v.agree === "1"} />
        <span>I have read and agree to the <a href="/help/stall-terms" target="_blank" rel="noopener">stall booking terms and conditions</a>.</span>
      </label>
      <button class="btn">Continue</button>
      <small class="muted">Your stall is held for {HOLD_MINUTES} minutes while you pay. One booking per account for each event.</small>
    </form>
  </div>
);

app.get("/events/:id/book", async (c) => {
  const ctx = await loadForBooking(c);
  if (!ctx) return c.redirect(`/events/${c.req.param("id")}`);
  const user = c.get("user")!;
  const mine = await c.env.DB.prepare("SELECT id FROM stall_bookings WHERE event_id = ? AND user_id = ? AND status IN ('pending', 'paid')").bind(ctx.e.id, user.id).first<{ id: number }>();
  if (mine) return c.redirect(`/events/booking/${mine.id}`);
  return page(c, "Book a stall", <BookForm e={ctx.e} stalls={ctx.stalls} v={{ stall: c.req.query("stall") ?? "", business_name: c.get("shop")?.name ?? "", email: user.email }} />);
});

/** Send the stall holder to pay, or confirm straight away for free stalls and in demo mode. */
async function startPayment(c: Ctx, b: { id: number; price_pence: number; event_title: string; stall_name: string }) {
  const origin = new URL(c.req.url).origin;
  const done = `/events/booking/${b.id}`;
  if (b.price_pence === 0 || demoMode(c.env)) {
    await markStallPaid(c.env, b.id, b.price_pence === 0 ? null : "demo", origin);
    return c.redirect(done);
  }
  if (!stripeReady(c.env)) {
    setFlash(c, "err", "Payments are not set up on the site yet, so we could not take payment. Your stall is held for a short while.");
    return c.redirect(done);
  }
  try {
    const session = await stripe(c.env, "POST", "/checkout/sessions", {
      mode: "payment",
      customer_email: c.get("user")!.email,
      client_reference_id: `stall_${b.id}`,
      success_url: `${origin}${done}?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin}${done}`,
      expires_at: Math.floor(Date.now() / 1000) + 31 * 60,
      metadata: { kind: "stall", booking_id: b.id },
      payment_intent_data: { metadata: { kind: "stall", booking_id: b.id }, description: `Stall booking ${bookingNo(b.id)}` },
      line_items: { 0: { quantity: 1, price_data: { currency: "gbp", unit_amount: b.price_pence, product_data: { name: `${b.stall_name} at ${b.event_title}`.slice(0, 200) } } } },
    });
    return c.redirect(session.url, 303);
  } catch (e) {
    console.error("stall checkout failed", e);
    setFlash(c, "err", "We could not start the payment. Please try again.");
    return c.redirect(done);
  }
}

app.post("/events/:id/book", async (c) => {
  const ctx = await loadForBooking(c);
  if (!ctx) return c.redirect(`/events/${c.req.param("id")}`);
  const { e, stalls } = ctx;
  const user = c.get("user")!;
  const f = await c.req.parseBody();
  const v = { stall: str(f.stall, 12), business_name: str(f.business_name, 100), sells: str(f.sells, 600), email: str(f.email, 200).toLowerCase(), phone: str(f.phone, 30), notes: str(f.notes, 600), agree: f.agree === "1" ? "1" : "" };
  const fail = (error: string) => page(c, "Book a stall", <BookForm e={e} stalls={stalls} v={v} error={error} />, { status: 400 });
  const stall = stalls.find((st) => String(st.id) === v.stall);
  if (!stall) return fail("Please choose a stall.");
  if (!v.business_name) return fail("Please enter your business or stall name.");
  if (v.sells.length < 5) return fail("Please tell us what you will sell.");
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v.email)) return fail("Please enter a valid email address.");
  if (!/^[0-9+() -]{7,30}$/.test(v.phone)) return fail("Please enter a phone number.");
  if (!v.agree) return fail("Please tick the box to agree to the stall booking terms and conditions.");
  let bookingId: number;
  try {
    // The stall is only taken if one is still free at the moment of booking.
    const res = await c.env.DB.prepare(
      `INSERT INTO stall_bookings (event_id, stall_id, user_id, business_name, sells, phone, notes, price_pence, contact_email)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9
       WHERE (SELECT COUNT(*) FROM stall_bookings WHERE stall_id = ?2 AND status IN ('pending', 'paid')) < (SELECT quantity FROM event_stalls WHERE id = ?2)`
    ).bind(e.id, stall.id, user.id, v.business_name, v.sells, v.phone, v.notes, stall.price_pence, v.email).run();
    if (!res.meta.changes) return fail(`Sorry, “${stall.name}” has just been fully booked. Please choose another stall.`);
    bookingId = res.meta.last_row_id as number;
  } catch {
    const mine = await c.env.DB.prepare("SELECT id FROM stall_bookings WHERE event_id = ? AND user_id = ? AND status IN ('pending', 'paid')").bind(e.id, user.id).first<{ id: number }>();
    return mine ? c.redirect(`/events/booking/${mine.id}`) : fail("We could not make the booking. Please try again.");
  }
  return startPayment(c, { id: bookingId, price_pence: stall.price_pence, event_title: e.title, stall_name: stall.name });
});

const BOOKING_SQL = `SELECT b.*, e.title, e.event_date, e.start_time, e.end_time, e.venue, e.address, e.status AS event_status, st.name AS stall_name, u.name AS user_name, COALESCE(NULLIF(b.contact_email, ''), u.email) AS email
  FROM stall_bookings b JOIN events e ON e.id = b.event_id JOIN event_stalls st ON st.id = b.stall_id JOIN users u ON u.id = b.user_id`;

async function loadBooking(c: Ctx) {
  const id = int(c.req.param("id"));
  if (!Number.isFinite(id)) return null;
  const b = await c.env.DB.prepare(`${BOOKING_SQL} WHERE b.id = ?`).bind(id).first<any>();
  const user = c.get("user")!;
  return b && (b.user_id === user.id || user.role === "admin") ? b : null;
}

app.get("/events/booking/:id", async (c) => {
  let b = await loadBooking(c);
  if (!b) return c.notFound();
  // The webhook normally confirms payment; this covers arriving back before it lands.
  const sessionId = c.req.query("session_id");
  if (b.status !== "paid" && sessionId && stripeReady(c.env)) {
    try {
      const s = await stripe(c.env, "GET", `/checkout/sessions/${encodeURIComponent(sessionId)}`);
      if (s.payment_status === "paid" && s.client_reference_id === `stall_${b.id}`) {
        await markStallPaid(c.env, b.id, s.payment_intent, new URL(c.req.url).origin);
        b = (await loadBooking(c))!;
      }
    } catch (e) {
      console.error("stall session lookup failed", e);
    }
  }
  await releaseStale(c.env.DB);
  if (b.status === "pending") b = (await loadBooking(c))!;
  return accountShell(c, `Stall booking ${bookingNo(b.id)}`, "/account/stalls",
    <>
      <p><a href="/account/stalls">← Your stall bookings</a></p>
      <h1>Stall booking {bookingNo(b.id)} <BookingTag b={b} /></h1>
      {b.status === "paid" && !b.refund_status && b.event_status !== "cancelled" && <div class="flash ok">Your stall is booked. We look forward to seeing you there.</div>}
      {b.event_status === "cancelled" && <div class="flash err">This event has been cancelled.{b.refund_status === "due" && " Your refund is being arranged."}{b.refund_status === "sent" && " Your payment has been refunded."}</div>}
      <div class="panel">
        <h2><a href={`/events/${b.event_id}`}>{b.title}</a></h2>
        <p><b>{longDate(b.event_date)}</b>{times(b) && <> · {times(b)}</>}</p>
        <p>{b.venue}{b.address && <><br /><span class="muted">{b.address}</span></>}</p>
        <p><b>{b.stall_name}</b> · {b.price_pence ? gbp(b.price_pence) : "Free"} · for {b.business_name}</p>
        <p class="muted">Selling: {b.sells}</p>
        <p class="muted">Contact: {b.email} · {b.phone}</p>
        {b.notes && <p class="muted">Your note: {b.notes}</p>}
      </div>
      {b.status === "pending" && (
        <div class="panel">
          <h2>Payment needed</h2>
          <p>Your stall is held for {HOLD_MINUTES} minutes from when you booked. Pay now to confirm it.</p>
          <form method="post" action={`/events/booking/${b.id}/pay`}><button class="btn">Pay {gbp(b.price_pence)}</button></form>
        </div>
      )}
      {b.status === "cancelled" && !b.paid_at && <p class="muted">This booking was not paid for in time, so the stall was released. <a href={`/events/${b.event_id}`}>Book again</a></p>}
      {b.status === "cancelled" && b.paid_at && b.event_status !== "cancelled" && <p class="muted">This booking was cancelled.{b.refund_status === "due" && " Your refund is being arranged."}{b.refund_status === "sent" && " Your payment has been refunded."}</p>}
      {b.status === "paid" && <p class="muted">Need to change or cancel? Please <a href="/help/about">contact us</a> and quote {bookingNo(b.id)}.</p>}
    </>
  );
});

app.post("/events/booking/:id/pay", async (c) => {
  await releaseStale(c.env.DB);
  const b = await loadBooking(c);
  if (!b || b.user_id !== c.get("user")!.id) return c.notFound();
  if (b.status !== "pending") return c.redirect(`/events/booking/${b.id}`);
  return startPayment(c, { id: b.id, price_pence: b.price_pence, event_title: b.title, stall_name: b.stall_name });
});

app.get("/account/stalls", async (c) => {
  await releaseStale(c.env.DB);
  const { results } = await c.env.DB.prepare(`${BOOKING_SQL} WHERE b.user_id = ? AND (b.status != 'cancelled' OR b.paid_at IS NOT NULL) ORDER BY e.event_date DESC, b.id DESC LIMIT 100`).bind(c.get("user")!.id).all<any>();
  return accountShell(c, "Stall bookings", "/account/stalls",
    <>
      <h1>Your stall bookings</h1>
      {results.length === 0 && <p class="empty">You have not booked a stall yet. <a href="/events">See upcoming events</a></p>}
      {results.map((b) => (
        <a class="row-link" href={`/events/booking/${b.id}`}>
          <span><b>{bookingNo(b.id)}</b> · {shortDate(b.event_date)}</span>
          <span class="grow muted">{b.title} · {b.stall_name}</span>
          <BookingTag b={b} />
          <b>{b.price_pence ? gbp(b.price_pence) : "Free"}</b>
        </a>
      ))}
    </>
  );
});

// ---------- Admin ----------

app.get("/admin/events", async (c) => {
  await releaseStale(c.env.DB);
  const { results } = await c.env.DB.prepare(
    `SELECT e.*, (SELECT COALESCE(SUM(quantity), 0) FROM event_stalls st WHERE st.event_id = e.id) AS stalls,
       (SELECT COUNT(*) FROM stall_bookings b WHERE b.event_id = e.id AND b.status = 'paid') AS booked,
       (SELECT COALESCE(SUM(price_pence), 0) FROM stall_bookings b WHERE b.event_id = e.id AND b.status = 'paid') AS income,
       (SELECT COUNT(*) FROM stall_bookings b WHERE b.event_id = e.id AND b.refund_status = 'due') AS refunds
     FROM events e ORDER BY e.event_date >= ?1 DESC, CASE WHEN e.event_date >= ?1 THEN e.event_date END, e.event_date DESC LIMIT 200`
  ).bind(today()).all<any>();
  return adminShell(c, "Events", "/admin/events",
    <>
      <div class="page-head">
        <h1>Events</h1>
        <a class="btn" href="/admin/events/new">Add an event</a>
      </div>
      {results.length === 0 && <p class="empty">No events yet. Add your first one.</p>}
      {results.map((e) => (
        <div class="row-link">
          <span><b>{shortDate(e.event_date)}</b></span>
          <span class="grow"><a href={`/admin/events/${e.id}`}>{e.title}</a> <span class="muted">· {e.venue}</span></span>
          {e.refunds > 0 && <span class="tag warn">{e.refunds} refund{e.refunds === 1 ? "" : "s"} due</span>}
          <EventTag e={e} />
          <a href={`/admin/events/${e.id}/bookings`}>{e.booked} of {e.stalls} stalls booked</a>
          <b>{gbp(e.income)}</b>
        </div>
      ))}
    </>
  );
});

const EventForm = ({ e, stalls, error }: { e: any; stalls: any[]; error?: string }) => {
  const rows = [...stalls, ...Array.from({ length: Math.max(0, MAX_STALL_TYPES - stalls.length) }, () => ({}))] as any[];
  return (
    <>
      <p><a href="/admin/events">← All events</a></p>
      <div class="page-head">
        <h1>{e.id ? "Edit event" : "Add an event"}</h1>
        {e.id && <span><a class="btn ghost" href={`/events/${e.id}`}>View event page</a> <a class="btn ghost" href={`/admin/events/${e.id}/bookings`}>Bookings</a></span>}
      </div>
      {error && <div class="flash err">{error}</div>}
      <form method="post" action={e.id ? `/admin/events/${e.id}` : "/admin/events"} enctype="multipart/form-data" class="form wide-form">
        <div class="panel">
          <h2>About the event</h2>
          <Field label="Event name" name="title" value={e.title} required maxlength={120} placeholder="Keswick Spring Makers' Market" />
          <div class="cols">
            <Field label="Date" name="event_date" type="date" value={e.event_date} required />
            <Field label="Starts" name="start_time" type="time" value={e.start_time} />
            <Field label="Ends" name="end_time" type="time" value={e.end_time} />
          </div>
          <Field label="Venue" name="venue" value={e.venue} required maxlength={120} placeholder="Keswick Market Square" />
          <Field label="Address (optional)" name="address" value={e.address} maxlength={200} placeholder="Market Square, Keswick CA12 5JR" />
          <Field label="Short summary" name="summary" value={e.summary} maxlength={160} hint="One line shown in the list of events." />
          <Field label="Full description" name="description" value={e.description} rows={7} maxlength={5000} hint="What to expect, setting-up times, parking, what stall holders get, and your cancellation and refund terms." />
          {e.image_key && (
            <div class="current-img">
              <img src={`/img/${e.image_key}`} alt="Current picture" class="event-thumb" />
              <label class="check"><input type="checkbox" name="remove_image" value="1" /> Remove picture</label>
            </div>
          )}
          <label class="field">
            <span>{e.image_key ? "Replace picture" : "Picture (optional)"}</span>
            <input type="file" name="image" accept="image/jpeg,image/png,image/webp" />
            <small>A wide photo works best. JPEG, PNG or WebP, 5 MB at most.</small>
          </label>
        </div>

        <div class="panel">
          <h2>Stalls</h2>
          <p class="muted">Add each kind of stall you are offering, up to {MAX_STALL_TYPES}. Leave a row's name empty to leave it out. Enter 0 as the price for a free stall.</p>
          {rows.map((st, i) => (
            <div class="stall-row">
              {st.id && <input type="hidden" name={`stall_id_${i}`} value={st.id} />}
              <Field label="Stall name" name={`stall_name_${i}`} value={st.name} maxlength={80} placeholder={i === 0 ? "Standard table (6ft)" : ""} />
              <Field label="Price (£)" name={`stall_price_${i}`} value={st.price_pence != null ? (st.price_pence / 100).toFixed(2) : ""} maxlength={9} placeholder="25.00" />
              <Field label="How many" name={`stall_qty_${i}`} type="number" min="0" value={st.quantity} placeholder="20" />
              <Field label="Details (optional)" name={`stall_desc_${i}`} value={st.description} maxlength={200} placeholder="Table and two chairs provided" />
              {st.paid > 0 && <small class="muted">{st.paid} booked. This stall cannot be removed, and the number cannot go below {st.paid}.</small>}
            </div>
          ))}
        </div>

        <div class="panel">
          <h2>Booking and visibility</h2>
          <Field label="Last day for stall bookings (optional)" name="booking_closes" type="date" value={e.booking_closes} hint="Leave empty to take bookings up to the day of the event." />
          <label class="field">
            <span>Status</span>
            <select name="status">
              <option value="draft" selected={!e.status || e.status === "draft"}>Draft: hidden from everyone but you</option>
              <option value="published" selected={e.status === "published"}>Published: on the Events page, stalls can be booked</option>
              {e.id && <option value="cancelled" selected={e.status === "cancelled"}>Cancelled: shown as cancelled, paid stalls flagged for refund</option>}
            </select>
          </label>
        </div>
        <button class="btn">{e.id ? "Save event" : "Create event"}</button>
      </form>
    </>
  );
};

app.get("/admin/events/new", (c) => adminShell(c, "Add an event", "/admin/events", <EventForm e={{}} stalls={[]} />));

app.get("/admin/events/:id", async (c) => {
  const id = int(c.req.param("id"));
  const e = Number.isFinite(id) ? await c.env.DB.prepare("SELECT * FROM events WHERE id = ?").bind(id).first<any>() : null;
  if (!e) return c.notFound();
  const { results: stalls } = await c.env.DB.prepare(STALLS_SQL).bind(id).all<any>();
  return adminShell(c, "Edit event", "/admin/events", <EventForm e={e} stalls={stalls} />);
});

async function saveEvent(c: Ctx, id: number | null) {
  const db = c.env.DB;
  const existing = id ? await db.prepare("SELECT * FROM events WHERE id = ?").bind(id).first<any>() : null;
  if (id && !existing) return c.notFound();
  const current = id ? (await db.prepare(STALLS_SQL).bind(id).all<any>()).results : [];
  const f = await c.req.parseBody();
  const status = ["published", "cancelled"].includes(String(f.status)) && (f.status !== "cancelled" || id) ? String(f.status) : "draft";
  const v: any = {
    id, title: str(f.title, 120), event_date: str(f.event_date, 10), start_time: str(f.start_time, 5), end_time: str(f.end_time, 5),
    venue: str(f.venue, 120), address: str(f.address, 200), summary: str(f.summary, 160), description: str(f.description, 5000),
    booking_closes: str(f.booking_closes, 10) || null, status, image_key: existing?.image_key ?? null,
  };
  type Row = { id: number | null; name: string; description: string; price: number | null; quantity: number; paid: number };
  const rows: Row[] = [];
  for (let i = 0; i < MAX_STALL_TYPES; i++) {
    const sid = int(f[`stall_id_${i}`]);
    const known = current.find((st) => st.id === sid);
    rows.push({ id: known ? sid : null, name: str(f[`stall_name_${i}`], 80), description: str(f[`stall_desc_${i}`], 200), price: toPence(f[`stall_price_${i}`]), quantity: int(f[`stall_qty_${i}`]), paid: known?.paid ?? 0 });
  }
  // What the form shows again if something is wrong.
  const draftStalls = rows.filter((r) => r.name || r.id).map((r) => ({ id: r.id, name: r.name, description: r.description, price_pence: r.price, quantity: Number.isFinite(r.quantity) ? r.quantity : "", paid: r.paid }));
  const fail = (error: string) => adminShell(c, "Event", "/admin/events", <EventForm e={v} stalls={draftStalls} error={error} />);

  if (!v.title || !v.venue) return fail("Please give the event a name and a venue.");
  if (!isDate(v.event_date)) return fail("Please choose the date of the event.");
  if ((v.start_time && !isTime(v.start_time)) || (v.end_time && !isTime(v.end_time))) return fail("Please enter the times as hours and minutes, for example 10:00.");
  if (v.start_time && v.end_time && v.end_time <= v.start_time) return fail("The end time must be after the start time.");
  if (v.booking_closes && (!isDate(v.booking_closes) || v.booking_closes > v.event_date)) return fail("The last day for bookings must be on or before the event date.");
  for (const r of rows) {
    if (!r.name) {
      if (r.id && r.paid > 0) return fail("A stall that has bookings cannot be removed. Put its name back, or cancel its bookings first.");
      continue;
    }
    if (r.price === null) return fail(`Please enter a price for “${r.name}”, or 0 if it is free.`);
    if (r.price > 0 && r.price < 50) return fail(`The price for “${r.name}” must be at least £0.50, or 0 if it is free.`);
    if (!(r.quantity >= 0 && r.quantity <= 500)) return fail(`Please enter how many “${r.name}” stalls there are.`);
    if (r.quantity < r.paid) return fail(`“${r.name}” already has ${r.paid} booked, so the number cannot be lower than that.`);
  }

  let newImage: { key: string; type: string; data: ArrayBuffer } | null = null;
  const file = f.image;
  if (file instanceof File && file.size > 0) {
    if (file.size > MAX_IMAGE_BYTES) return fail("The picture is larger than 5 MB.");
    const data = await file.arrayBuffer();
    const kind = sniffImage(new Uint8Array(data.slice(0, 12)));
    if (!kind) return fail("The picture is not a JPEG, PNG or WebP image.");
    newImage = { key: `events/${crypto.randomUUID()}.${kind.ext}`, type: kind.type, data };
  }
  let imageKey: string | null = existing?.image_key ?? null;
  const staleImages: string[] = [];
  if (newImage) {
    await c.env.IMAGES.put(newImage.key, newImage.data, { httpMetadata: { contentType: newImage.type } });
    if (imageKey) staleImages.push(imageKey);
    imageKey = newImage.key;
  } else if (f.remove_image === "1" && imageKey) {
    staleImages.push(imageKey);
    imageKey = null;
  }

  let eventId = id;
  const vals = [v.title, v.summary, v.description, v.venue, v.address, v.event_date, v.start_time, v.end_time, v.booking_closes, imageKey, v.status];
  if (eventId) {
    await db.prepare("UPDATE events SET title = ?, summary = ?, description = ?, venue = ?, address = ?, event_date = ?, start_time = ?, end_time = ?, booking_closes = ?, image_key = ?, status = ? WHERE id = ?").bind(...vals, eventId).run();
  } else {
    const res = await db.prepare("INSERT INTO events (title, summary, description, venue, address, event_date, start_time, end_time, booking_closes, image_key, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").bind(...vals).run();
    eventId = res.meta.last_row_id as number;
  }
  for (const k of staleImages) await c.env.IMAGES.delete(k);

  let pos = 0;
  for (const r of rows) {
    if (!r.name) {
      // Only stalls nobody has ever booked are deleted; the check above stops removal of booked ones.
      if (r.id) await db.prepare("DELETE FROM event_stalls WHERE id = ? AND event_id = ? AND NOT EXISTS (SELECT 1 FROM stall_bookings b WHERE b.stall_id = event_stalls.id)").bind(r.id, eventId).run();
      continue;
    }
    if (r.id) await db.prepare("UPDATE event_stalls SET name = ?, description = ?, price_pence = ?, quantity = ?, position = ? WHERE id = ? AND event_id = ?").bind(r.name, r.description, r.price, r.quantity, pos++, r.id, eventId).run();
    else await db.prepare("INSERT INTO event_stalls (event_id, name, description, price_pence, quantity, position) VALUES (?, ?, ?, ?, ?, ?)").bind(eventId, r.name, r.description, r.price, r.quantity, pos++).run();
  }

  // Cancelling the event flags every paid stall for a refund and tells the stall holders.
  if (v.status === "cancelled" && existing && existing.status !== "cancelled") {
    const { results: affected } = await db.prepare("SELECT b.id, b.price_pence, COALESCE(NULLIF(b.contact_email, ''), u.email) AS email, u.name FROM stall_bookings b JOIN users u ON u.id = b.user_id WHERE b.event_id = ? AND b.status = 'paid'").bind(eventId).all<any>();
    await db.batch([
      db.prepare("UPDATE stall_bookings SET refund_status = 'due' WHERE event_id = ? AND status = 'paid' AND price_pence > 0 AND refund_status = ''").bind(eventId),
      db.prepare("UPDATE stall_bookings SET status = 'cancelled', cancelled_at = datetime('now') WHERE event_id = ? AND status IN ('pending', 'paid')").bind(eventId),
    ]);
    const origin = new URL(c.req.url).origin;
    c.executionCtx.waitUntil(
      (async () => {
        for (const b of affected) {
          await sendMail(c.env, {
            to: b.email,
            subject: `Event cancelled: ${v.title}`,
            paragraphs: [`Hello ${String(b.name).split(" ")[0]},`, `We are sorry to say that ${v.title} on ${longDate(v.event_date)} has been cancelled.`, b.price_pence ? `Your stall fee of ${gbp(b.price_pence)} will be refunded to your original payment method.` : "Your stall booking has been cancelled."],
            button: { label: "View your booking", url: `${origin}/events/booking/${b.id}` },
          });
        }
      })().catch((err) => console.error("event cancellation emails failed", err))
    );
    setFlash(c, "ok", `Event cancelled. ${affected.length} stall holder${affected.length === 1 ? " has" : "s have"} been told${affected.some((b) => b.price_pence) ? "; their refunds are listed under Bookings" : ""}.`);
    return c.redirect(`/admin/events/${eventId}/bookings`);
  }
  setFlash(c, "ok", id ? "Event saved." : "Event created.");
  return c.redirect(`/admin/events/${eventId}`);
}

app.post("/admin/events", (c) => saveEvent(c, null));
app.post("/admin/events/:id", (c) => saveEvent(c, int(c.req.param("id"))));

const ADMIN_BOOKINGS_SQL = `SELECT b.*, st.name AS stall_name, u.name AS user_name, COALESCE(NULLIF(b.contact_email, ''), u.email) AS email, (SELECT s.name FROM shops s WHERE s.user_id = b.user_id) AS shop_name
  FROM stall_bookings b JOIN event_stalls st ON st.id = b.stall_id JOIN users u ON u.id = b.user_id
  WHERE b.event_id = ? AND (b.status != 'cancelled' OR b.paid_at IS NOT NULL) ORDER BY b.refund_status != 'due', b.status = 'cancelled', b.id`;

app.get("/admin/events/:id/bookings", async (c) => {
  const id = int(c.req.param("id"));
  const e = Number.isFinite(id) ? await c.env.DB.prepare("SELECT * FROM events WHERE id = ?").bind(id).first<any>() : null;
  if (!e) return c.notFound();
  await releaseStale(c.env.DB);
  const [{ results: stalls }, { results: bookings }] = await Promise.all([c.env.DB.prepare(STALLS_SQL).bind(id).all<any>(), c.env.DB.prepare(ADMIN_BOOKINGS_SQL).bind(id).all<any>()]);
  const paid = bookings.filter((b) => b.status === "paid");
  return adminShell(c, `Bookings: ${e.title}`, "/admin/events",
    <>
      <p><a href="/admin/events">← All events</a></p>
      <div class="page-head">
        <h1>Stall bookings <EventTag e={e} /></h1>
        <span><a class="btn ghost" href={`/admin/events/${id}`}>Edit event</a> <a class="btn ghost" href={`/admin/events/${id}/bookings.csv`}>Download list (CSV)</a></span>
      </div>
      <p class="muted">{e.title} · {longDate(e.event_date)} · {e.venue}</p>
      <div class="stats">
        <div><b>{paid.length}</b><span>stalls booked</span></div>
        <div><b>{stalls.reduce((n, st) => n + st.quantity, 0) - paid.length}</b><span>still free</span></div>
        <div><b>{gbp(paid.reduce((n, b) => n + b.price_pence, 0))}</b><span>taken in stall fees</span></div>
      </div>
      {stalls.map((st) => <p class="muted">{st.name}: {st.paid} of {st.quantity} booked{st.taken > st.paid && `, ${st.taken - st.paid} being paid for now`}</p>)}
      {bookings.length === 0 && <p class="empty">No stalls have been booked yet.</p>}
      {bookings.map((b) => (
        <div class="panel booking">
          <div class="page-head">
            <h2>{b.business_name} <BookingTag b={b} /></h2>
            <b>{b.price_pence ? gbp(b.price_pence) : "Free"}</b>
          </div>
          <p><b>{b.stall_name}</b> · {bookingNo(b.id)} · {b.user_name}{b.shop_name && <> (shop: {b.shop_name})</>}</p>
          <p class="muted">{b.email} · {b.phone}</p>
          <p>Selling: {b.sells}</p>
          {b.notes && <p class="muted">Note: {b.notes}</p>}
          {b.refund_status === "due" && (
            <div class="refund-box">
              <p><b>Refund to send: {gbp(b.price_pence)}</b></p>
              {/^pi_[A-Za-z0-9]+$/.test(b.payment_ref ?? "") ? (
                <p><a class="btn small" href={stripeDashboard(c, `payments/${b.payment_ref}`)} target="_blank" rel="noopener noreferrer">Open this payment in Stripe</a> and choose <b>Refund</b>, then confirm here.</p>
              ) : (
                <p>Refund this payment in your Stripe dashboard, then confirm here.</p>
              )}
              <form method="post" action={`/admin/events/bookings/${b.id}/refunded`}><button class="btn small ghost">Mark refund as sent</button></form>
            </div>
          )}
          {b.status === "paid" && (
            <details class="case-action">
              <summary>Cancel this booking</summary>
              <form method="post" action={`/admin/events/bookings/${b.id}/cancel`} class="form">
                {b.price_pence > 0 && (
                  <label class="field">
                    <span>Refund</span>
                    <select name="refund">
                      <option value="yes">Refund the {gbp(b.price_pence)} stall fee</option>
                      <option value="no">No refund</option>
                    </select>
                  </label>
                )}
                <Field label="Message to the stall holder" name="body" rows={2} required maxlength={1000} />
                <button class="btn danger small">Cancel booking and free the stall</button>
              </form>
            </details>
          )}
        </div>
      ))}
    </>
  );
});

app.get("/admin/events/:id/bookings.csv", async (c) => {
  const id = int(c.req.param("id"));
  const e = Number.isFinite(id) ? await c.env.DB.prepare("SELECT title, event_date FROM events WHERE id = ?").bind(id).first<any>() : null;
  if (!e) return c.notFound();
  const { results } = await c.env.DB.prepare(ADMIN_BOOKINGS_SQL).bind(id).all<any>();
  // A leading apostrophe stops spreadsheet programs treating typed text as a formula.
  const safe = (s: unknown) => (/^[=+\-@\t\r]/.test(String(s ?? "")) ? "'" + s : String(s ?? ""));
  const csv = toCsv([
    ["Reference", "Status", "Stall", "Business", "Name", "Email", "Phone", "Selling", "Notes", "Paid (£)", "Refund", "Booked"],
    ...results.map((b) => [bookingNo(b.id), b.status, safe(b.stall_name), safe(b.business_name), safe(b.user_name), safe(b.email), safe(b.phone), safe(b.sells), safe(b.notes), (b.price_pence / 100).toFixed(2), b.refund_status, b.created_at]),
  ]);
  return new Response(csv, { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="stall-bookings-${e.event_date}.csv"`, "Cache-Control": "no-store" } });
});

app.post("/admin/events/bookings/:id/cancel", async (c) => {
  const b = await loadBooking(c);
  if (!b) return c.notFound();
  const f = await c.req.parseBody();
  const body = str(f.body, 1000);
  const back = `/admin/events/${b.event_id}/bookings`;
  if (b.status !== "paid") return c.redirect(back);
  if (!body) { setFlash(c, "err", "Please write a message to the stall holder."); return c.redirect(back); }
  const refund = b.price_pence > 0 && f.refund !== "no";
  await c.env.DB.prepare("UPDATE stall_bookings SET status = 'cancelled', cancelled_at = datetime('now'), refund_status = ? WHERE id = ? AND status = 'paid'").bind(refund ? "due" : "", b.id).run();
  const origin = new URL(c.req.url).origin;
  c.executionCtx.waitUntil(
    sendMail(c.env, {
      to: b.email,
      subject: `Your stall booking has been cancelled: ${b.title}`,
      paragraphs: [`Hello ${String(b.user_name).split(" ")[0]},`, `Your stall booking ${bookingNo(b.id)} for ${b.title} on ${longDate(b.event_date)} has been cancelled.`, body, refund ? `Your stall fee of ${gbp(b.price_pence)} will be refunded to your original payment method.` : ""].filter(Boolean),
      button: { label: "View your booking", url: `${origin}/events/booking/${b.id}` },
    }).catch((err) => console.error("booking cancellation email failed", err))
  );
  setFlash(c, "ok", refund ? "Booking cancelled and the stall is free again. Send the refund from Stripe, then mark it as sent." : "Booking cancelled and the stall is free again.");
  return c.redirect(back);
});

app.post("/admin/events/bookings/:id/refunded", async (c) => {
  const b = await loadBooking(c);
  if (!b) return c.notFound();
  if (b.refund_status === "due") {
    await c.env.DB.prepare("UPDATE stall_bookings SET refund_status = 'sent' WHERE id = ? AND refund_status = 'due'").bind(b.id).run();
    const origin = new URL(c.req.url).origin;
    c.executionCtx.waitUntil(
      sendMail(c.env, {
        to: b.email,
        subject: "Your stall fee has been refunded",
        paragraphs: [`Your stall fee of ${gbp(b.price_pence)} for ${b.title} (${bookingNo(b.id)}) has been refunded to your original payment method. It can take 5 to 10 days to appear.`],
        button: { label: "View your booking", url: `${origin}/events/booking/${b.id}` },
      }).catch((err) => console.error("refund email failed", err))
    );
    setFlash(c, "ok", "Marked as refunded. The stall holder has been told.");
  }
  return c.redirect(`/admin/events/${b.event_id}/bookings`);
});

export default app;
