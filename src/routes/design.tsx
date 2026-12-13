import { Hono } from "hono";
import type { Ctx, Env, Shop, Vars } from "../lib/util";
import { setFlash, str } from "../lib/util";
import { requireShop } from "../lib/auth";
import { BANNER, DESIGN_DEFAULTS, SHOP_STYLES, contrast, imageSize, isHex, shopTheme, type ShopStyle } from "../lib/design";
import { Field, page } from "../views/layout";
import { sellerShell, sniffImage } from "./seller";

const app = new Hono<{ Bindings: Env; Variables: Vars }>();
app.use("/seller/design", requireShop);

const MAX_BYTES = 3 * 1024 * 1024;

function DesignForm({ shop, error }: { shop: Shop; error?: string }) {
  const t = shopTheme(shop);
  return (
    <>
      <div class="page-head">
        <h1>Shop design</h1>
        <a class="btn ghost" href={`/shop/${shop.slug}`}>View your shop page</a>
      </div>
      <p class="muted">Choose how your shop page looks to buyers. Save, then use “View your shop page” to see the result.</p>
      {error && <div class="flash err">{error}</div>}
      <form method="post" action="/seller/design" enctype="multipart/form-data" class="form wide-form">
        <div class="panel">
          <h2>Banner</h2>
          <p class="muted">A wide picture across the top of your shop page, such as your work on display, your workshop or a Cumbrian view.</p>
          {shop.banner_key && (
            <div class="current-img">
              <img src={`/img/${shop.banner_key}`} alt="Current banner" class="banner-preview" />
              <label class="check"><input type="checkbox" name="remove_banner" value="1" /> Remove banner</label>
            </div>
          )}
          <label class="field">
            <span>{shop.banner_key ? "Replace banner" : "Upload a banner"}</span>
            <input type="file" name="banner" accept="image/jpeg,image/png,image/webp" />
            <small>
              <b>Image size: {BANNER.width} × {BANNER.height} pixels</b> (four times as wide as it is tall). It must be at least {BANNER.minWidth} × {BANNER.minHeight} pixels.
              Other shapes are cropped to fit, keeping the middle, so keep anything important away from the edges. JPEG, PNG or WebP, 5 MB at most.
            </small>
          </label>
        </div>

        <div class="panel">
          <h2>Logo</h2>
          {shop.logo_key && (
            <div class="current-img">
              <img src={`/img/${shop.logo_key}`} alt="Current logo" class="logo-preview" />
              <label class="check"><input type="checkbox" name="remove_logo" value="1" /> Remove logo</label>
            </div>
          )}
          <label class="field">
            <span>{shop.logo_key ? "Replace logo" : "Upload your logo"}</span>
            <input type="file" name="logo" accept="image/jpeg,image/png,image/webp" />
            <small><b>Image size: 400 × 400 pixels</b> or larger; a square image works best. JPEG, PNG or WebP, 3 MB at most. Without a logo we show the first letter of your shop name.</small>
          </label>
        </div>

        <div class="panel">
          <h2>Style</h2>
          <div class="style-picker">
            {(Object.keys(SHOP_STYLES) as ShopStyle[]).map((key) => (
              <label class={`style-option shop-style-${key}`}>
                <input type="radio" name="style" value={key} checked={t.style === key} />
                <span class="style-sample">Aa</span>
                <b>{SHOP_STYLES[key].name}</b>
                <small>{SHOP_STYLES[key].blurb}</small>
              </label>
            ))}
          </div>
        </div>

        <div class="panel">
          <h2>Colours</h2>
          <div class="cols">
            <label class="field"><span>Accent</span><input type="color" name="accent" value={t.accent} /><small>Buttons, links and highlights.</small></label>
            <label class="field"><span>Background</span><input type="color" name="bg" value={t.bg} /><small>Behind your whole shop page.</small></label>
            <label class="field"><span>Text</span><input type="color" name="text" value={t.text} /><small>Headings and writing.</small></label>
          </div>
          <label class="check"><input type="checkbox" name="reset_colours" value="1" /> Go back to the standard Cumbria Handmade colours</label>
          <small class="muted">We check that your text and accent colours can be read against your background.</small>
        </div>

        <div class="panel">
          <h2>Meet the maker</h2>
          <p class="muted">A short introduction with your photo, shown on your shop page. Leave the story empty to hide this section.</p>
          {shop.maker_photo_key && (
            <div class="current-img">
              <img src={`/img/${shop.maker_photo_key}`} alt="Current photo" class="maker-preview" />
              <label class="check"><input type="checkbox" name="remove_photo" value="1" /> Remove photo</label>
            </div>
          )}
          <label class="field">
            <span>{shop.maker_photo_key ? "Replace your photo" : "Your photo"}</span>
            <input type="file" name="maker_photo" accept="image/jpeg,image/png,image/webp" />
            <small>You, your workshop or your hands at work. <b>Image size: 600 × 600 pixels</b> or larger. JPEG, PNG or WebP, 3 MB at most.</small>
          </label>
          <Field label="Your name" name="maker_name" value={shop.maker_name} maxlength={60} placeholder="Maggie Fell" />
          <Field label="Your story" name="maker_bio" value={shop.maker_bio} rows={6} maxlength={1500} hint="Who you are, how you started, what inspires your work." />
        </div>

        <button class="btn">Save shop design</button>
      </form>
    </>
  );
}

const render = async (c: Ctx, shop: Shop, error?: string) => sellerShell(c, "Shop design", "/seller/design", <DesignForm shop={shop} error={error} />);

app.get("/seller/design", (c) => render(c, c.get("shop")!));

app.post("/seller/design", async (c) => {
  const shop = c.get("shop")!;
  const f = await c.req.parseBody();
  const reset = f.reset_colours === "1";
  const next = {
    design_style: (typeof f.style === "string" && f.style in SHOP_STYLES ? f.style : DESIGN_DEFAULTS.style) as string,
    accent_color: reset ? null : (f.accent as string),
    bg_color: reset ? null : (f.bg as string),
    text_color: reset ? null : (f.text as string),
    maker_name: str(f.maker_name, 60),
    maker_bio: str(f.maker_bio, 1500),
  };
  // Re-show the form with what the seller typed if something is wrong.
  const draft: Shop = { ...shop, ...next };
  if (!reset) {
    if (!isHex(next.accent_color) || !isHex(next.bg_color) || !isHex(next.text_color)) return render(c, { ...draft, accent_color: null, bg_color: null, text_color: null }, "Please choose each colour with the colour picker.");
    if (contrast(next.text_color, next.bg_color) < 4.5) return render(c, draft, "Your text colour is too close to your background colour to read comfortably. Pick a darker text or a lighter background (or the other way round).");
    if (contrast(next.accent_color, next.bg_color) < 3) return render(c, draft, "Your accent colour is too close to your background colour, so buttons and links would be hard to see. Pick a stronger accent.");
  }

  const uploads: { field: "logo_key" | "maker_photo_key" | "banner_key"; key: string; type: string; data: ArrayBuffer }[] = [];
  for (const [input, field, label] of [["banner", "banner_key", "banner"], ["logo", "logo_key", "logo"], ["maker_photo", "maker_photo_key", "photo"]] as const) {
    const file = f[input];
    if (!(file instanceof File) || file.size === 0) continue;
    const limit = input === "banner" ? BANNER.maxBytes : MAX_BYTES;
    if (file.size > limit) return render(c, draft, `Your ${label} is larger than ${limit / 1024 / 1024} MB.`);
    const data = await file.arrayBuffer();
    const kind = sniffImage(new Uint8Array(data.slice(0, 12)));
    if (!kind) return render(c, draft, `Your ${label} is not a JPEG, PNG or WebP image.`);
    if (input === "banner") {
      const size = imageSize(new Uint8Array(data.slice(0, 256 * 1024)));
      if (size && (size.width < BANNER.minWidth || size.height < BANNER.minHeight))
        return render(c, draft, `Your banner is ${size.width} × ${size.height} pixels, which is too small to look sharp. It needs to be at least ${BANNER.minWidth} × ${BANNER.minHeight} pixels; ${BANNER.width} × ${BANNER.height} is ideal.`);
    }
    uploads.push({ field, key: `shops/${shop.id}/${input}-${crypto.randomUUID()}.${kind.ext}`, type: kind.type, data });
  }

  const keys = { logo_key: shop.logo_key, maker_photo_key: shop.maker_photo_key, banner_key: shop.banner_key };
  const stale: string[] = [];
  if (f.remove_logo === "1" && keys.logo_key) { stale.push(keys.logo_key); keys.logo_key = null; }
  if (f.remove_banner === "1" && keys.banner_key) { stale.push(keys.banner_key); keys.banner_key = null; }
  if (f.remove_photo === "1" && keys.maker_photo_key) { stale.push(keys.maker_photo_key); keys.maker_photo_key = null; }
  for (const u of uploads) {
    await c.env.IMAGES.put(u.key, u.data, { httpMetadata: { contentType: u.type } });
    if (keys[u.field]) stale.push(keys[u.field]!);
    keys[u.field] = u.key;
  }

  await c.env.DB.prepare(
    "UPDATE shops SET design_style = ?, accent_color = ?, bg_color = ?, text_color = ?, maker_name = ?, maker_bio = ?, logo_key = ?, maker_photo_key = ?, banner_key = ? WHERE id = ?"
  )
    .bind(next.design_style, next.accent_color, next.bg_color, next.text_color, next.maker_name, next.maker_bio, keys.logo_key, keys.maker_photo_key, keys.banner_key, shop.id)
    .run();
  for (const k of stale) await c.env.IMAGES.delete(k);
  setFlash(c, "ok", "Shop design saved.");
  return c.redirect("/seller/design");
});

export default app;
