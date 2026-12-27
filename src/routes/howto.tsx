import { Hono } from "hono";
import type { Env, Vars } from "../lib/util";
import { page } from "../views/layout";

/** Short how-to videos for sellers. The files are in public/how-to, in a widescreen and a phone version of each. */

const VIDEOS = [
  {
    key: "sign-up",
    title: "Sign up as a seller",
    about: "From creating your account to opening your shop.",
    steps: [
      "Choose Sell. On a phone, tap You, then Open a shop.",
      "Create your account with your name, email and a password, or continue with Google.",
      "Tell us your shop's name, where in Cumbria you are based and what you make, then send your application.",
      "We review every shop, usually within a few days.",
      "Once you are approved, start your free trial and set up payouts from your dashboard.",
    ],
  },
  {
    key: "list-a-product",
    title: "List a product",
    about: "Add your photos, price and postage, and put it on sale.",
    steps: [
      "Open Listings and choose Add a listing.",
      "Give it a title, pick a category and describe it.",
      "Add your price, how many you have, and the postage.",
      "Add tags if you like. Sizes, colours and personalising are optional.",
      "Add your photos, and a short video if you have one.",
      "Choose Active to put it on sale, then Create listing.",
    ],
  },
  {
    key: "personalise-your-shop",
    title: "Personalise your shop",
    about: "Make your shop page your own.",
    steps: [
      "Open Shop design.",
      "Add a banner and your logo.",
      "Pick a style and choose your colours.",
      "Add your photo and your story.",
      "Save, then choose View your shop page to see how it looks.",
    ],
  },
  {
    key: "list-your-events",
    title: "List the events you will be at",
    about: "Tell people where they can come and meet you.",
    steps: [
      "Open Your events.",
      "Add the event's name, where it is, the date and the times.",
      "Add a note to help visitors find you, then choose Add event.",
      "It shows on your shop page and on our Events page, and comes off by itself once it is over.",
    ],
  },
];

const app = new Hono<{ Bindings: Env; Variables: Vars }>();

app.get("/help/how-to", (c) =>
  page(c, "How to videos",
    <>
      <h1>How to videos</h1>
      <p class="muted">Short guides to selling on {c.env.SITE_NAME}. Each takes under a minute. There is no sound; the steps are written on the screen.</p>
      <div class="howto">
        {VIDEOS.map((v) => (
          <section class="panel" id={v.key}>
            <h2>{v.title}</h2>
            <p>{v.about}</p>
            {/* One of the two is shown, depending on the width of the screen. */}
            {(["computer", "phone"] as const).map((k) => (
              <video class={`howto-${k}`} src={`/how-to/${v.key}-${k}.mp4`} poster={`/how-to/${v.key}-${k}.jpg`} controls playsinline preload="none" aria-label={`Video: ${v.title}`}></video>
            ))}
            <details>
              <summary>Read the steps instead</summary>
              <ol>{v.steps.map((s) => <li>{s}</li>)}</ol>
            </details>
          </section>
        ))}
      </div>
      <p class="muted">The shop, maker and market in these videos are made up.</p>
      {!c.get("shop") && <p><a class="btn" href="/sell">Open a shop</a></p>}
    </>
  )
);

// Phones ask for videos in pieces (Range requests) and may refuse to play without them. Static files are always sent
// whole, so wrangler.jsonc sends requests for these videos here first.
app.get("/how-to/:file{[a-z-]+\\.mp4}", async (c) => {
  const res = await c.env.ASSETS.fetch(new Request(new URL(c.req.path, c.req.url)));
  if (!res.ok) return c.notFound();
  const headers: Record<string, string> = { "Content-Type": "video/mp4", "Cache-Control": "public, max-age=86400", "Accept-Ranges": "bytes" };
  const range = /^bytes=(\d*)-(\d*)$/.exec(c.req.header("range") ?? "");
  if (!range || (!range[1] && !range[2])) return new Response(res.body, { headers });
  const file = await res.arrayBuffer(); // a few megabytes at most
  const size = file.byteLength;
  const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
  const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
  if (start > end) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
  return new Response(file.slice(start, end + 1), { status: 206, headers: { ...headers, "Content-Range": `bytes ${start}-${end}/${size}` } });
});

export default app;
