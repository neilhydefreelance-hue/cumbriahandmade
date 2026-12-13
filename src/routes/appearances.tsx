import { Hono } from "hono";
import type { Ctx, Env, Vars } from "../lib/util";
import { int, setFlash, str } from "../lib/util";
import { requireShop } from "../lib/auth";
import { Field } from "../views/layout";
import { sellerShell } from "./seller";

/**
 * Events a maker will be at that the site does not organise: fairs, markets, open studios.
 * The seller lists them; they show on the shop front and on the public Events page.
 */

export const MAX_APPEARANCES = 30;

export type Appearance = { id: number; shop_id: number; name: string; venue: string; starts_on: string; ends_on: string; times: string; url: string; note: string };

export const todayUK = () => new Date().toLocaleDateString("en-CA", { timeZone: "Europe/London" }); // YYYY-MM-DD
const day = (d: string, opts: Intl.DateTimeFormatOptions) => new Date(d + "T12:00:00Z").toLocaleDateString("en-GB", { timeZone: "UTC", ...opts });
/** "Saturday 6 March 2027" or "Saturday 6 to Sunday 7 March 2027". */
export function appearanceDates(a: { starts_on: string; ends_on: string }): string {
  const full: Intl.DateTimeFormatOptions = { weekday: "long", day: "numeric", month: "long", year: "numeric" };
  if (a.ends_on === a.starts_on) return day(a.starts_on, full);
  const sameMonth = a.starts_on.slice(0, 7) === a.ends_on.slice(0, 7);
  const sameYear = a.starts_on.slice(0, 4) === a.ends_on.slice(0, 4);
  const first = day(a.starts_on, sameMonth ? { weekday: "long", day: "numeric" } : sameYear ? { weekday: "long", day: "numeric", month: "long" } : full);
  return `${first} to ${day(a.ends_on, full)}`;
}

/** A shop's events that have not finished yet, soonest first. */
export async function upcomingAppearances(db: D1Database, shopId: number, limit = MAX_APPEARANCES): Promise<Appearance[]> {
  return (await db.prepare("SELECT * FROM shop_appearances WHERE shop_id = ? AND ends_on >= ? ORDER BY starts_on, id LIMIT ?").bind(shopId, todayUK(), limit).all<Appearance>()).results;
}

const validDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s + "T12:00:00Z")) && new Date(s + "T12:00:00Z").toISOString().slice(0, 10) === s;

const app = new Hono<{ Bindings: Env; Variables: Vars }>();
app.use("/seller/events", requireShop);
app.use("/seller/events/*", requireShop);

const Form = ({ a, v }: { a?: Appearance; v?: Record<string, string> }) => {
  const val = (k: keyof Appearance) => v?.[k] ?? (a ? String(a[k] ?? "") : "");
  return (
    <form method="post" action={a ? `/seller/events/${a.id}` : "/seller/events"} class="form panel">
      <h2>{a ? "Change this event" : "Add an event"}</h2>
      <Field label="Event name" name="name" required maxlength={100} value={val("name")} placeholder="Keswick Saturday Market" />
      <Field label="Where" name="venue" required maxlength={150} value={val("venue")} placeholder="Market Square, Keswick CA12 5BJ" hint="The place and town, so visitors can find you." />
      <div class="cols">
        <Field label="Date" name="starts_on" type="date" required value={val("starts_on")} />
        <Field label="Last day (if more than one day)" name="ends_on" type="date" value={a && val("ends_on") === val("starts_on") && !v ? "" : val("ends_on")} />
        <Field label="Times (optional)" name="times" maxlength={40} value={val("times")} placeholder="10am to 4pm" />
      </div>
      <Field label="Event web page (optional)" name="url" type="url" maxlength={300} value={val("url")} placeholder="https://…" hint="The organiser's page for the event, if there is one." />
      <Field label="Note for visitors (optional)" name="note" maxlength={300} value={val("note")} placeholder="Find us in the main hall, stall 12." />
      <button class="btn">{a ? "Save changes" : "Add event"}</button>
      {a && <> <a class="btn ghost" href="/seller/events">Cancel</a></>}
    </form>
  );
};

async function listPage(c: Ctx, v?: Record<string, string>, error?: string) {
  const shop = c.get("shop")!;
  const today = todayUK();
  const { results } = await c.env.DB.prepare("SELECT * FROM shop_appearances WHERE shop_id = ? ORDER BY starts_on, id").bind(shop.id).all<Appearance>();
  const upcoming = results.filter((a) => a.ends_on >= today);
  const past = results.filter((a) => a.ends_on < today).reverse().slice(0, 10);
  return sellerShell(c, "Your events", "/seller/events",
    <>
      <h1>Your events</h1>
      <p class="muted">
        List the craft fairs, markets and other events where people can meet you and see your work. They show on your shop page and on the site's <a href="/events">Events</a> page, and come off by themselves once they are over.
        For events organised by {c.env.SITE_NAME}, <a href="/events">book a stall</a> instead.
      </p>
      {error && <div class="flash err">{error}</div>}
      {upcoming.length === 0 && <p class="empty">You have no upcoming events listed.</p>}
      {upcoming.map((a) => (
        <div class="row-link">
          <b>{a.name}</b>
          <span class="grow muted">{appearanceDates(a)}{a.times && ` · ${a.times}`} · {a.venue}</span>
          <a class="btn small ghost" href={`/seller/events/${a.id}`}>Change</a>
          <form method="post" action={`/seller/events/${a.id}/delete`}><button class="btn small ghost">Remove</button></form>
        </div>
      ))}
      {upcoming.length >= MAX_APPEARANCES ? <p class="muted">You have {MAX_APPEARANCES} upcoming events listed, which is the most a shop can have. Remove one to add another.</p> : <Form v={v} />}
      {past.length > 0 && (
        <>
          <h2>Past events</h2>
          <p class="muted">Buyers no longer see these.</p>
          {past.map((a) => (
            <div class="row-link">
              <b>{a.name}</b>
              <span class="grow muted">{appearanceDates(a)} · {a.venue}</span>
              <form method="post" action={`/seller/events/${a.id}/delete`}><button class="btn small ghost">Remove</button></form>
            </div>
          ))}
        </>
      )}
    </>
  );
}

app.get("/seller/events", (c) => listPage(c));

/** Read and check the form. Returns the cleaned values, or a message saying what is wrong. */
function read(f: Record<string, unknown>): { v: Record<string, string>; error?: string } {
  const v = { name: str(f.name, 100), venue: str(f.venue, 150), starts_on: str(f.starts_on, 10), ends_on: str(f.ends_on, 10), times: str(f.times, 40), url: str(f.url, 300), note: str(f.note, 300) };
  const today = todayUK();
  const latest = `${Number(today.slice(0, 4)) + 2}${today.slice(4)}`;
  let error: string | undefined;
  if (!v.name) error = "Please give the event's name.";
  else if (!v.venue) error = "Please say where the event is.";
  else if (!validDate(v.starts_on)) error = "Please choose the event's date.";
  else if (v.ends_on && !validDate(v.ends_on)) error = "The last day is not a date we recognise.";
  else if (v.ends_on && v.ends_on < v.starts_on) error = "The last day cannot be before the first day.";
  else if ((v.ends_on || v.starts_on) < today) error = "That date has already passed.";
  else if ((v.ends_on || v.starts_on) > latest) error = "Events can be listed up to two years ahead.";
  else if (v.ends_on && (Date.parse(v.ends_on) - Date.parse(v.starts_on)) / 86400_000 > 31) error = "An event can run for up to a month. For a regular market, add each date.";
  else if (v.url && !/^https?:\/\/[^\s<>"']+\.[^\s<>"']+$/i.test(v.url)) error = "The web page must be a full address starting with https://";
  return { v, error };
}

app.post("/seller/events", async (c) => {
  const shop = c.get("shop")!;
  const { v, error } = read(await c.req.parseBody());
  if (error) return listPage(c, v, error);
  if ((await upcomingAppearances(c.env.DB, shop.id)).length >= MAX_APPEARANCES) return listPage(c, v, `A shop can list up to ${MAX_APPEARANCES} upcoming events.`);
  await c.env.DB.prepare("INSERT INTO shop_appearances (shop_id, name, venue, starts_on, ends_on, times, url, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(shop.id, v.name, v.venue, v.starts_on, v.ends_on || v.starts_on, v.times, v.url, v.note).run();
  setFlash(c, "ok", "Event added. It now shows on your shop page.");
  return c.redirect("/seller/events");
});

const mine = (c: Ctx) => c.env.DB.prepare("SELECT * FROM shop_appearances WHERE id = ? AND shop_id = ?").bind(int(c.req.param("id")), c.get("shop")!.id).first<Appearance>();

const editPage = (c: Ctx, a: Appearance, v?: Record<string, string>, error?: string) =>
  sellerShell(c, "Change event", "/seller/events",
    <>
      <h1>{a.name}</h1>
      {error && <div class="flash err">{error}</div>}
      <Form a={a} v={v} />
    </>
  );

app.get("/seller/events/:id", async (c) => {
  const a = await mine(c);
  return a ? editPage(c, a) : c.notFound();
});

app.post("/seller/events/:id", async (c) => {
  const a = await mine(c);
  if (!a) return c.notFound();
  const { v, error } = read(await c.req.parseBody());
  if (error) return editPage(c, a, v, error);
  await c.env.DB.prepare("UPDATE shop_appearances SET name = ?, venue = ?, starts_on = ?, ends_on = ?, times = ?, url = ?, note = ? WHERE id = ? AND shop_id = ?")
    .bind(v.name, v.venue, v.starts_on, v.ends_on || v.starts_on, v.times, v.url, v.note, a.id, a.shop_id).run();
  setFlash(c, "ok", "Event saved.");
  return c.redirect("/seller/events");
});

app.post("/seller/events/:id/delete", async (c) => {
  const res = await c.env.DB.prepare("DELETE FROM shop_appearances WHERE id = ? AND shop_id = ?").bind(int(c.req.param("id")), c.get("shop")!.id).run();
  if (res.meta.changes) setFlash(c, "ok", "Event removed.");
  return c.redirect("/seller/events");
});

export default app;
