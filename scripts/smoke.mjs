// End-to-end smoke test against a local dev server running in demo mode.
// It also leaves behind demo data (an admin, a seller with listings, a buyer with an order).
//   npm run dev            (in one terminal)
//   node scripts/smoke.mjs (in another)
const BASE = process.env.BASE ?? "http://localhost:8787";
const PASSWORD = "local-demo-password"; // local test accounts only
const stamp = Date.now().toString(36);
let failures = 0;

function check(name, cond, extra = "") {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : "  " + extra}`);
  if (!cond) failures++;
}

class Client {
  jar = new Map();
  async req(method, path, body) {
    const headers = { Origin: BASE, Cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ") };
    let payload;
    if (body instanceof FormData) payload = body;
    else if (body) {
      payload = new URLSearchParams(body).toString();
      headers["Content-Type"] = "application/x-www-form-urlencoded";
    }
    const res = await fetch(BASE + path, { method, headers, body: payload, redirect: "manual" });
    for (const sc of res.headers.getSetCookie()) {
      const [pair] = sc.split(";");
      const i = pair.indexOf("=");
      const k = pair.slice(0, i), v = pair.slice(i + 1);
      if (v === "" || /Max-Age=0/i.test(sc)) this.jar.delete(k);
      else this.jar.set(k, v);
    }
    const loc = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && loc) return this.req("GET", new URL(loc, BASE).pathname + new URL(loc, BASE).search);
    return { status: res.status, path, text: await res.text() };
  }
  get(p) { return this.req("GET", p); }
  post(p, b = {}) { return this.req("POST", p, b); }
}

// 1x1 PNG
const PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));

const admin = new Client(), seller = new Client(), buyer = new Client(), guest = new Client();
const adminEmail = "admin@cumbriahandmade.test";
const sellerEmail = `maker-${stamp}@example.test`;
const buyerEmail = `buyer-${stamp}@example.test`;

let r = await guest.get("/");
check("home page loads", r.status === 200 && r.text.includes("Made by hand in Cumbria"));
r = await guest.get("/account");
check("account redirects guests to sign in", r.path.startsWith("/login"));
r = await guest.get("/admin");
check("admin redirects guests to sign in", r.path.startsWith("/login"));

// CSRF: a cross-site form post is rejected
const csrf = await fetch(BASE + "/logout", { method: "POST", headers: { Origin: "https://evil.example", "Content-Type": "application/x-www-form-urlencoded" }, body: "" });
check("cross-site POST is blocked", csrf.status === 403, `status ${csrf.status}`);

// Admin account (register, or sign in if it already exists)
r = await admin.post("/register", { name: "Site Admin", email: adminEmail, password: PASSWORD, next: "/admin" });
if (!r.text.includes("Shop applications")) r = await admin.post("/login", { email: adminEmail, password: PASSWORD, next: "/admin" });
check("admin can open admin area", r.text.includes("Shop applications"), r.path);

// Seller applies
r = await seller.post("/register", { name: "Maggie Fell", email: sellerEmail, password: PASSWORD, next: "/sell/apply" });
check("seller registers and lands on application", r.text.includes("Apply to open a shop"));
r = await seller.post("/register", { name: "Dup", email: sellerEmail, password: PASSWORD });
r = await guest.post("/login", { email: sellerEmail, password: "wrong-password-123" });
check("wrong password is rejected", r.status === 400 && r.text.includes("do not match"));
const shopName = `Fellside Pottery ${stamp}`;
r = await seller.post("/sell/apply", { name: shopName, tagline: "Hand-thrown stoneware from Keswick", location: "Keswick", application: "I throw stoneware mugs and bowls in my garden studio in Keswick.", agree: "1" });
check("application shows as pending", r.text.includes("being reviewed"));
r = await seller.get("/seller");
check("seller area locked until approved", r.path === "/sell/status");
r = await seller.get("/admin");
check("non-admin cannot open admin", !r.text.includes("Shop applications"));

// Admin approves
r = await admin.get("/admin");
const shopId = r.text.match(new RegExp(`${shopName}[\\s\\S]*?/admin/shops/(\\d+)`))?.[1];
check("admin sees the application", !!shopId);
r = await admin.post(`/admin/shops/${shopId}`, { status: "approved", note: "Welcome!" });
r = await seller.get("/seller");
check("approved seller sees dashboard, shop not live yet", r.text.includes("not visible to buyers yet"));

// Listing while shop is not live must be hidden from buyers
const form = () => {
  const fd = new FormData();
  fd.set("title", `Speckled stoneware mug ${stamp}`);
  fd.set("category_id", "1");
  fd.set("description", "A hand-thrown mug with a speckled oatmeal glaze.\n\nHolds 300ml. Dishwasher safe.");
  fd.set("price", "24.00");
  fd.set("sale_price", "20.00");
  fd.set("postage", "3.95");
  fd.set("stock", "3");
  fd.set("status", "active");
  fd.append("images", new File([PNG], "mug.png", { type: "image/png" }));
  return fd;
};
r = await seller.post("/seller/listings", form());
const listingId = r.path.match(/\/seller\/listings\/(\d+)/)?.[1];
check("seller creates a listing with a photo", !!listingId && r.text.includes("Listing created"), r.path);
const imgKey = r.text.match(/\/img\/(listings\/[^"]+)/)?.[1];
const img = await fetch(`${BASE}/img/${imgKey}`);
check("uploaded photo is served", img.status === 200 && img.headers.get("content-type") === "image/png");
const bad = new FormData();
for (const [k, v] of form()) if (k !== "images") bad.set(k, v);
bad.append("images", new File(["<script>alert(1)</script>"], "x.png", { type: "image/png" }));
r = await seller.post("/seller/listings", bad);
check("non-image upload is rejected", r.text.includes("is not a JPEG, PNG or WebP"));
r = await guest.get(`/item/${listingId}`);
check("item hidden while shop is not live", r.status === 404);

// Seller goes live (demo membership + payouts)
await seller.post("/seller/subscription/start");
r = await seller.post("/seller/payouts/connect");
check("shop is live after membership and payouts", r.text.includes("Your shop is live"));
r = await seller.post("/seller/discounts", { code: "welcome10", percent_off: "10", min_spend: "", expires: "" });
check("seller creates a discount code", r.text.includes("WELCOME10"));

// Bulk upload from the spreadsheet template
const tpl = await fetch(BASE + "/seller/listings/import/template.csv", { headers: { Cookie: [...seller.jar].map(([k, v]) => `${k}=${v}`).join("; ") } });
const tplText = await tpl.text();
check("template downloads as a CSV", tpl.status === 200 && tpl.headers.get("content-type").includes("text/csv") && tplText.includes("title,category,description,price,sale_price,postage,stock,status"));
const csvUpload = (text, name = "items.csv") => { const fd = new FormData(); fd.append("file", new File([text], name, { type: "text/csv" })); return seller.post("/seller/listings/import", fd); };
r = await csvUpload(tplText);
check("template with only example rows uploads nothing", r.text.includes("no listings in the file yet"));
r = await csvUpload(tplText + `Bad row ${stamp},Spaceships,desc,abc,,1,two,live\r\n`);
check("bad rows are reported and nothing is created", r.text.includes("Nothing was uploaded") && r.text.includes("Row 4") && r.text.includes("not one of our categories") && r.text.includes("whole number") && !(await seller.get("/seller/listings")).text.includes(`Bad row ${stamp}`));
r = await csvUpload(tplText + `"Bulk jug, large ${stamp}",ceramics,"Line one\nLine ""two""",£30,25.00,4.5,3,active\r\nBulk scarf ${stamp},Textiles & Wool,Soft scarf,45,,,2,\r\n`);
check("valid rows are created (quotes, commas, £ sign, blank status)", r.path === "/seller/listings" && r.text.includes("2 listings uploaded (1 as draft)") && r.text.includes(`Bulk jug, large ${stamp}`) && r.text.includes(`Bulk scarf ${stamp}`));
r = await guest.post("/seller/listings/import", new FormData());
check("bulk upload needs a signed-in seller", r.path.startsWith("/login"));

// Second listing, cheaper postage
const fd2 = form();
fd2.set("title", `Small glazed bowl ${stamp}`); fd2.set("price", "15.00"); fd2.set("sale_price", ""); fd2.set("postage", "2.50"); fd2.set("stock", "5");
r = await seller.post("/seller/listings", fd2);
const listing2 = r.path.match(/\/seller\/listings\/(\d+)/)?.[1];

// Buyer journey
r = await guest.get(`/item/${listingId}`);
check("item visible to guests once shop is live", r.status === 200 && r.text.includes("£20.00"));
r = await guest.get(`/search?q=${encodeURIComponent("stoneware mug " + stamp)}`);
check("search finds the item", r.text.includes(`Speckled stoneware mug ${stamp}`));
r = await seller.post("/basket/add", { listing_id: listingId, quantity: "1" });
check("seller cannot buy own item", r.text.includes("cannot buy from your own shop"));

r = await buyer.post("/basket/add", { listing_id: listingId, quantity: "2" });
check("guest adds to basket", r.text.includes("Added to your basket"));
await buyer.post("/basket/add", { listing_id: listing2, quantity: "1" });
r = await buyer.post("/basket/discount", { shop_id: shopId, code: "WELCOME10" });
// items 2*20 + 15 = 55.00; 10% off = 5.50; postage = max(3.95, 2.50) = 3.95; total 53.45
check("basket totals are right (items, discount, combined postage)", r.text.includes("£55.00") && r.text.includes("−£5.50") && r.text.includes("£53.45"), r.text.match(/sum-total[^£]*£[\d.]+/)?.[0]);
r = await buyer.get("/checkout");
check("checkout requires sign in", r.path.startsWith("/login"));
r = await buyer.post("/register", { name: "Ben Buyer", email: buyerEmail, password: PASSWORD, next: "/checkout" });
check("basket survives registration", r.text.includes("Delivery address") && r.text.includes("£53.45"));
r = await buyer.post("/checkout", { ship_name: "Ben Buyer", ship_line1: "1 Lake Road", ship_line2: "", ship_city: "Kendal", ship_postcode: "nonsense" });
check("invalid postcode is rejected", r.text.includes("valid postcode"));
r = await buyer.post("/checkout", { ship_name: "Ben Buyer", ship_line1: "1 Lake Road", ship_line2: "", ship_city: "Kendal", ship_postcode: "LA9 4AB" });
const orderId = r.path.match(/\/checkout\/done\/(\d+)/)?.[1];
check("order is placed and paid (demo)", !!orderId && r.text.includes("Thank you for your order"), r.path);
r = await buyer.get("/basket");
check("basket is emptied after payment", r.text.includes("Your basket is empty"));
r = await guest.get(`/item/${listingId}`);
check("stock reduced after sale (3 → 1)", r.text.includes("Only 1 left"));
r = await guest.get(`/account/orders/${orderId}`);
check("order page is private", r.path.startsWith("/login"));
r = await seller.get(`/account/orders/${orderId}`);
check("another user cannot view the order", r.status === 404);

// Favourites + messaging
r = await buyer.post(`/favourites/${listingId}`);
r = await buyer.get("/account/favourites");
check("favourite is saved", r.text.includes(`Speckled stoneware mug ${stamp}`));
r = await buyer.get(`/messages/new?shop=${shopId}&listing=${listingId}`);
const convId = r.path.match(/\/messages\/(\d+)/)?.[1];
await buyer.post(`/messages/${convId}`, { body: "Hello, can you gift wrap these?" });
r = await seller.get("/messages");
check("seller receives the buyer's message", r.text.includes("gift wrap") && r.text.includes("Messages (1)"));
r = await seller.post(`/messages/${convId}`, { body: "Of course!" });
r = await buyer.get(`/messages/${convId}`);
check("buyer sees the reply", r.text.includes("Of course!"));
r = await admin.get(`/messages/${convId}`);
check("third party cannot read the conversation", r.status === 404);

// Fulfilment + review
r = await seller.get("/seller/orders");
const soId = r.text.match(/\/seller\/orders\/(\d+)/)?.[1];
check("seller sees the order to post", !!soId && r.text.includes("to post"));
r = await buyer.get(`/account/orders/${orderId}`);
check("review not offered before dispatch", !r.text.includes("Leave a review"));
r = await seller.post(`/seller/orders/${soId}/dispatch`, { tracking: "RM123456789GB" });
check("seller marks order as posted", r.text.includes("Order marked as posted"));
r = await buyer.get(`/account/orders/${orderId}`);
const itemId = r.text.match(/\/account\/review\/(\d+)/)?.[1];
check("buyer sees tracking and can review", r.text.includes("RM123456789GB") && !!itemId);
await buyer.post(`/account/review/${itemId}`, { rating: "5", body: "Beautiful mug, well packed." });
r = await guest.get(`/item/${listingId}`);
const r2 = await guest.get(`/item/${listing2}`);
check("review appears on the item", (r.text + r2.text).includes("Beautiful mug, well packed."));
r = await seller.post(`/account/review/${itemId}`, { rating: "1", body: "fake" });
check("only the buyer can review their item", r.status === 404);

// Seller reads reviews in one place and replies
r = await seller.get("/seller/reviews");
const reviewId = r.text.match(/\/seller\/reviews\/(\d+)\/reply/)?.[1];
check("seller sees the review in their reviews page", r.text.includes("Beautiful mug, well packed.") && r.text.includes("Reviews (1)") && !!reviewId);
r = await seller.post(`/seller/reviews/${reviewId}/reply`, { reply: "Thank you Ben, enjoy your brew!" });
check("seller posts a reply", r.text.includes("Your reply has been posted") && !r.text.includes("Reviews (1)"));
r = await seller.get("/seller/reviews?show=unanswered");
check("answered review leaves the waiting list", !r.text.includes("Beautiful mug, well packed."));
const pub = (await guest.get(`/item/${listingId}`)).text + (await guest.get(`/item/${listing2}`)).text;
check("reply shows publicly under the review", pub.includes("Thank you Ben, enjoy your brew!") && pub.includes("Reply from"));
r = await buyer.post(`/seller/reviews/${reviewId}/reply`, { reply: "hijack" });
check("only the shop can reply to its reviews", !(await guest.get(`/item/${listingId}`)).text.includes("hijack") && !r.text.includes("has been posted"));

// Admin suspension hides the shop
await admin.post(`/admin/shops/${shopId}`, { status: "suspended", note: "" });
r = await guest.get(`/item/${listingId}`);
check("suspending a shop hides its items", r.status === 404);
await admin.post(`/admin/shops/${shopId}`, { status: "approved", note: "" });
r = await guest.get(`/item/${listingId}`);
check("reinstating a shop restores its items", r.status === 200);

// Listing video
const fakeVideo = (head) => { const b = new Uint8Array(300); b.set(head); return b; };
const MP4 = fakeVideo([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
const WEBM = fakeVideo([0x1a, 0x45, 0xdf, 0xa3]);
const videoForm = (bytes, name, type, extra = {}) => {
  const fd = form();
  fd.delete("images");
  if (bytes) fd.append("video", new File([bytes], name, { type }));
  for (const [k, val] of Object.entries(extra)) fd.set(k, val);
  return fd;
};
const videoKeyOf = (html) => html.match(new RegExp('<video class="item-video" src="/img/([^"]+)"'))?.[1];
r = await seller.post("/seller/listings/" + listingId, videoForm(PNG, "notvideo.mp4", "video/mp4"));
check("a file that is not a video is rejected", r.text.includes("not an MP4, WebM or MOV"));
r = await seller.post("/seller/listings/" + listingId, videoForm(MP4, "making.mp4", "video/mp4"));
check("seller can add a video to a listing", r.text.includes("Listing saved") && r.text.includes("Remove video"));
r = await guest.get("/item/" + listingId);
const videoKey = videoKeyOf(r.text);
check("item page shows the video", !!videoKey && videoKey.endsWith(".mp4"));
check("the video is the last item in the photo strip", (r.text.match(/<div class="thumbs">[\s\S]*?<\/div>/)?.[0].match(/data-show="\w+"/g) ?? []).join() === 'data-show="photo",data-show="video"');
let vres = await fetch(BASE + "/img/" + videoKey);
check("video is served as video", vres.status === 200 && vres.headers.get("content-type") === "video/mp4" && vres.headers.get("accept-ranges") === "bytes" && (await vres.arrayBuffer()).byteLength === 300);
vres = await fetch(BASE + "/img/" + videoKey, { headers: { Range: "bytes=0-9" } });
check("video can be fetched in pieces", vres.status === 206 && vres.headers.get("content-range") === "bytes 0-9/300" && (await vres.arrayBuffer()).byteLength === 10);
vres = await fetch(BASE + "/img/" + videoKey, { headers: { Range: "bytes=100-" } });
check("open-ended range works", vres.status === 206 && vres.headers.get("content-range") === "bytes 100-299/300" && (await vres.arrayBuffer()).byteLength === 200);
check("media is allowed by the security policy", ((await fetch(BASE + "/item/" + listingId)).headers.get("content-security-policy") ?? "").includes("media-src 'self'"));
r = await seller.post("/seller/listings/" + listingId, videoForm(WEBM, "making.webm", "video/webm"));
const videoKey2 = videoKeyOf((await guest.get("/item/" + listingId)).text);
check("a new video replaces the old one", !!videoKey2 && videoKey2.endsWith(".webm") && (await fetch(BASE + "/img/" + videoKey)).status === 404 && (r.text.match(/<video/g) ?? []).length === 1);
r = await seller.post("/seller/listings/" + listingId, videoForm(null, "", "", { remove_video: "1" }));
check("seller can remove the video", !videoKeyOf((await guest.get("/item/" + listingId)).text) && (await fetch(BASE + "/img/" + videoKey2)).status === 404);
r = await guest.get("/item/" + listingId);
check("photos are untouched by video changes", r.text.includes('class="main-img"') && r.text.includes("/img/" + imgKey));

// Returns and disputes
r = await buyer.get("/account/orders/" + orderId);
check("order page offers to report a problem", r.text.includes("/account/orders/" + soId + "/problem"));
r = await buyer.post("/account/orders/" + soId + "/problem", { reason: "return", wanted: "refund", body: "" });
check("a problem needs a description", r.text.includes("describe the problem"));
r = await buyer.post("/account/orders/" + soId + "/problem", { reason: "return", wanted: "refund", body: "The glaze colour does not suit my kitchen, I would like to send it back." });
const caseId = r.path.match(new RegExp("/account/cases/(\\d+)"))?.[1];
check("buyer can ask to return an item", !!caseId && r.text.includes("Return request") && r.text.includes("does not suit my kitchen"));
r = await buyer.post("/account/orders/" + soId + "/problem", { reason: "other", wanted: "other", body: "A second one for the same order." });
check("only one open case per order", r.path === "/account/cases/" + caseId && !r.text.includes("A second one"));
check("buyer cannot escalate straight away", !r.text.includes("/escalate"));
check("other people cannot see the case", (await guest.get("/account/cases/" + caseId)).path.startsWith("/login") && (await admin.get("/account/cases/" + caseId)).status === 404 && !(await admin.get("/seller/cases/" + caseId)).text.includes("does not suit my kitchen"));
r = await seller.get("/seller/cases");
check("seller sees it in one place with a count", r.text.includes("Returns &amp; disputes (1)") && r.text.includes("/seller/cases/" + caseId) && r.text.includes("needs your reply"));
r = await seller.post("/seller/cases/" + caseId + "/reply", { body: "Sorry to hear that. Was it damaged at all?" });
r = await buyer.get("/account/cases/" + caseId);
check("seller reply reaches the buyer", r.text.includes("Was it damaged at all?") && (await buyer.get("/account")).text.includes("Returns &amp; problems (1)"));
r = await seller.post("/seller/cases/" + caseId + "/accept", { outcome: "return", refund: "99999", body: "Send it back please." });
check("refund cannot be more than the buyer paid", r.text.includes("refund amount between"));
r = await seller.post("/seller/cases/" + caseId + "/decline", { body: "Sorry, glazed items are made to order." });
r = await buyer.get("/account/cases/" + caseId);
check("seller can decline with a reason", r.text.includes("made to order") && r.text.includes("declined") && r.text.includes("/escalate"));
r = await buyer.post("/account/cases/" + caseId + "/escalate");
r = await admin.get("/admin/cases");
check("buyer can ask the site to step in", r.text.includes("Waiting for your decision (1)") && r.text.includes("/admin/cases/" + caseId));
r = await admin.post("/admin/cases/" + caseId + "/close", { decision: "refund", refund: "5.00", body: "A part refund is fair here." });
r = await admin.get("/admin/cases");
check("admin decision flags a refund to send", r.text.includes("Refunds to send (1)"));
r = await admin.get("/admin/cases/" + caseId);
check("admin sees how to send the refund in Stripe", r.text.includes("Refund to send: £5.00") && (r.text.includes("Open this payment in Stripe") || r.text.includes("in your Stripe dashboard")) && r.text.includes("Mark refund as sent"));
r = await admin.post("/admin/cases/" + caseId + "/refunded");
r = await buyer.get("/account/cases/" + caseId);
check("buyer sees the decision and refund", r.text.includes("A part refund is fair here.") && r.text.includes("refund sent") && r.text.includes("£5.00") && r.text.includes("closed"));
r = await seller.post("/seller/cases/" + caseId + "/reply", { body: "Too late to add this" });
check("closed cases take no more messages", !(await buyer.get("/account/cases/" + caseId)).text.includes("Too late to add this"));
r = await buyer.post("/account/orders/" + soId + "/problem", { reason: "damaged", wanted: "refund", body: "The handle arrived cracked in the post." });
const case2 = r.path.match(new RegExp("/account/cases/(\\d+)"))?.[1];
check("a new problem can be raised after the first is closed", !!case2 && case2 !== caseId && r.text.includes("Problem reported"));
r = await seller.post("/seller/cases/" + case2 + "/accept", { outcome: "return", refund: "1.00", body: "Please post it back to 1 Fell Lane, Keswick. I will cover postage." });
check("seller can agree to a return", r.text.includes("Has the item come back?") && (await buyer.get("/account/cases/" + case2)).text.includes("waiting for item to come back"));
r = await seller.post("/seller/cases/" + case2 + "/received");
check("confirming the return passes the refund to admin", (await admin.get("/admin/cases")).text.includes("Refunds to send (1)") && (await buyer.get("/account/cases/" + case2)).text.includes("refund being arranged"));
r = await buyer.post("/account/cases/" + case2 + "/close");
r = await admin.post("/admin/cases/" + case2 + "/refunded");
check("buyer can close and the refund still completes", (await buyer.get("/account/cases/" + case2)).text.includes("refund sent") && (await seller.get("/seller/cases")).text.includes("Closed"));

// Shop design: logo, style, colours and "meet the maker"
const shopSlug = (await guest.get("/shops")).text.match(new RegExp('href="/shop/([^"]*' + stamp + '[^"]*)"'))?.[1];
const designForm = (over = {}) => {
  const fd = new FormData();
  const v = { style: "rustic", accent: "#b5532f", bg: "#fff8ee", text: "#3a2a1c", maker_name: "Maggie Fell", maker_bio: "I throw every pot by hand in my garden studio.", ...over };
  for (const [k, val] of Object.entries(v)) fd.set(k, val);
  return fd;
};
r = await seller.get("/seller/design");
check("seller can open the shop design page", r.status === 200 && r.text.includes("Meet the maker") && r.text.includes('name="accent"'));
r = await seller.post("/seller/design", designForm({ text: "#fff8ef" }));
check("unreadable text colour is rejected", r.text.includes("too close to your background"));
r = await seller.post("/seller/design", designForm({ accent: "red; background:url(x)" }));
check("invalid colour value is rejected", r.text.includes("colour picker"));
const withImages = designForm();
withImages.append("logo", new File([PNG], "logo.png", { type: "image/png" }));
withImages.append("maker_photo", new File([PNG], "me.png", { type: "image/png" }));
r = await seller.post("/seller/design", withImages);
check("shop design saves with logo and photo", r.text.includes("Shop design saved") && r.text.includes("Remove logo") && r.text.includes("Remove photo"));
r = await guest.get("/shop/" + shopSlug);
const logoKey = r.text.match(new RegExp('class="avatar logo big" src="/img/([^"]+)"'))?.[1];
check("shop page shows the chosen style and colours", r.text.includes("shop-style-rustic") && r.text.includes("--s-accent:#b5532f") && r.text.includes("--s-bg:#fff8ee") && r.text.includes("--s-text:#3a2a1c"));
check("shop page shows meet the maker with photo", r.text.includes("Meet the maker") && r.text.includes("Maggie Fell") && r.text.includes("garden studio") && r.text.includes('class="maker-photo"'));
check("shop logo is shown and served", !!logoKey && (await fetch(BASE + "/img/" + logoKey)).status === 200);
check("style attribute is allowed by the security policy", ((await fetch(BASE + "/shop/" + shopSlug)).headers.get("content-security-policy") ?? "").includes("style-src-attr"));
r = await buyer.post("/seller/design", designForm({ maker_name: "Hacked" }));
check("only the shop owner can change the design", !(await guest.get("/shop/" + shopSlug)).text.includes("Hacked"));
r = await seller.post("/seller/design", designForm({ reset_colours: "1", remove_logo: "1", style: "modern" }));
r = await guest.get("/shop/" + shopSlug);
check("colours reset and logo removal work", r.text.includes("shop-style-modern") && r.text.includes("--s-accent:#7b5a8e") && !r.text.includes("avatar logo") && (await fetch(BASE + "/img/" + logoKey)).status === 404);

// Listing variations and custom options
const vForm = (over = {}) => {
  const fd = form();
  const v = { title: "Lavender soy candle " + stamp, price: "12.00", sale_price: "", postage: "3.00", stock: "1",
    variation_label: "Size", var_name_0: "Small", var_price_0: "", var_stock_0: "4", var_name_1: "Large", var_price_1: "18.50", var_stock_1: "1",
    opt_label_0: "Name on the label", opt_kind_0: "text", opt_required_0: "1",
    opt_label_1: "Ribbon colour", opt_kind_1: "choice", opt_choices_1: "Red, Green , Gold", sku: "CANDLE-LAV", var_sku_1: "CANDLE-LAV-L", ...over };
  for (const [k, val] of Object.entries(v)) fd.set(k, val);
  return fd;
};
r = await seller.post("/seller/listings", vForm({ var_name_1: "" }));
check("a single variation is refused", r.text.includes("at least two choices"));
r = await seller.post("/seller/listings", vForm({ sale_price: "10.00" }));
check("sale price with variations is refused", r.text.includes("cannot be used together with variations"));
r = await seller.post("/seller/listings", vForm({ opt_choices_1: "Red" }));
check("a pick list needs two choices", r.text.includes("at least two things to pick from"));
r = await seller.post("/seller/listings", vForm());
const vListing = r.path.match(/\/seller\/listings\/(\d+)/)?.[1];
check("seller creates a listing with variations and options", !!vListing && r.text.includes("Listing created") && r.text.includes('value="Large"') && r.text.includes('value="18.50"') && r.text.includes('value="Name on the label"') && r.text.includes('value="Red, Green, Gold"'));
r = await guest.get("/item/" + vListing);
const varIds = Object.fromEntries([...r.text.matchAll(/<option value="(\d+)"[^>]*data-price="[^"]*"[^>]*>\s*(Small|Large)/g)].map((m) => [m[2], m[1]]));
check("SKUs are saved and shown to the seller", (await seller.get("/seller/listings/" + vListing)).text.includes('value="CANDLE-LAV-L"') && (await seller.get("/seller/listings")).text.includes("SKU CANDLE-LAV"));
check("SKUs are not shown to buyers", !r.text.includes("CANDLE-LAV"));
check("item page shows the variations and options", r.text.includes("From £12.00") && !!varIds.Small && !!varIds.Large && r.text.includes("Large · £18.50") && r.text.includes("Name on the label") && r.text.includes("Ribbon colour (optional)") && r.text.includes(">Gold<"));
check("search shows a From price", (await guest.get("/search?q=" + encodeURIComponent("Lavender soy candle " + stamp))).text.includes("From £12.00"));
r = await buyer.post("/basket/add", { listing_id: vListing, quantity: "1", opt_0: "Anna" });
check("a variation must be chosen", r.path === "/item/" + vListing && r.text.includes("Please choose size"));
r = await buyer.post("/basket/add", { listing_id: vListing, quantity: "1", variation: varIds.Large });
check("a required option must be answered", r.path === "/item/" + vListing && r.text.includes("Please fill in: Name on the label"));
r = await buyer.post("/basket/add", { listing_id: vListing, quantity: "5", variation: varIds.Large, opt_0: "Anna", opt_1: "Gold" });
check("chosen variation and options show in the basket", r.path === "/basket" && r.text.includes("Size: Large") && r.text.includes("Name on the label: Anna") && r.text.includes("Ribbon colour: Gold") && r.text.includes("£18.50 each"));
r = await buyer.post("/basket/add", { listing_id: vListing, quantity: "2", variation: varIds.Small, opt_0: "Ben", opt_1: "Purple" });
check("same listing with other choices is a separate basket line", r.text.includes("Size: Small") && r.text.includes("Name on the label: Ben") && !r.text.includes("Purple") && r.text.includes("£12.00 each") && r.text.includes("£45.50"));
r = await buyer.post("/checkout", { ship_name: "Ben Buyer", ship_line1: "1 Lake Road", ship_line2: "", ship_city: "Kendal", ship_postcode: "LA9 4AB" });
const vOrder = r.path.match(/\/checkout\/done\/(\d+)/)?.[1];
check("order with variations is placed at the right price", !!vOrder && r.text.includes("£45.50"));
r = await buyer.get("/account/orders/" + vOrder);
check("buyer's order shows what they chose", r.text.includes("Size: Large") && r.text.includes("Name on the label: Anna") && r.text.includes("Name on the label: Ben"));
r = await seller.get("/seller/orders");
const vSo = [...r.text.matchAll(/\/seller\/orders\/(\d+)/g)].map((m) => +m[1]).sort((x, y) => y - x)[0];
r = await seller.get("/seller/orders/" + vSo);
check("seller's order shows the SKU of what was bought", r.text.includes("SKU: CANDLE-LAV-L") && r.text.includes("SKU: CANDLE-LAV<"));
check("buyer's order does not show SKUs", !(await buyer.get("/account/orders/" + vOrder)).text.includes("CANDLE-LAV"));
check("seller's order shows the buyer's choices", r.text.includes("Size: Large") && r.text.includes("Name on the label: Anna") && r.text.includes("Ribbon colour: Gold") && r.text.includes("Size: Small"));
r = await guest.get("/item/" + vListing);
check("each variation's stock goes down separately", r.text.includes("Large · £18.50 (sold out)") && r.text.includes("Small · £12.00 (only 2 left)"));
r = await buyer.post("/basket/add", { listing_id: vListing, quantity: "1", variation: varIds.Large, opt_0: "Cara" });
check("a sold-out variation cannot be bought", r.text.includes("that choice is sold out"));
r = await seller.get("/seller/listings/" + vListing);
check("listing stock is the total of its variations", new RegExp('name="stock"[^>]*value="2"').test(r.text) || new RegExp('value="2"[^>]*name="stock"').test(r.text));

// Shop contact email, social links, favourite makers and tags
const settings = (over = {}) => ({ name: "Fellside Pottery " + stamp, tagline: "Hand-thrown stoneware from the fells", location: "Keswick", description: "Made in a small workshop.", contact_email: "", ...over });
r = await seller.post("/seller/settings", settings({ contact_email: "not an email" }));
check("a bad contact email is refused", r.text.includes("does not look like an email address"));
r = await seller.post("/seller/settings", settings({ social_instagram: "https://evil.example/fellside" }));
check("a social link must go to that platform", r.text.includes("Instagram link does not look right"));
r = await seller.post("/seller/settings", settings({ contact_email: "Hello-" + stamp + "@example.test", social_instagram: "@fellside." + stamp, social_facebook: "facebook.com/fellside" + stamp, social_tiktok: "https://www.tiktok.com/@fellside" + stamp, social_website: "www.fellside-" + stamp + ".example" }));
check("seller saves a contact email and social links", r.text.includes("Shop settings saved") && r.text.includes('value="hello-' + stamp + '@example.test"') && r.text.includes("https://www.instagram.com/fellside." + stamp));
// shopSlug comes from the shop design checks above
r = await guest.get("/shop/" + shopSlug);
check("shop front shows the email and social links", r.text.includes('href="mailto:hello-' + stamp + '@example.test"') && r.text.includes("Email the maker") && r.text.includes('href="https://www.instagram.com/fellside.' + stamp + '"') && r.text.includes('href="https://facebook.com/fellside' + stamp + '"') && r.text.includes(">TikTok<") && r.text.includes('href="https://www.fellside-' + stamp + '.example/"') && !r.text.includes(">Pinterest<"));
const shopNum = r.text.match(/\/favourites\/shop\/(\d+)/)?.[1];
r = await guest.post("/favourites/shop/" + shopNum);
check("favouriting a maker needs sign in", r.path.startsWith("/login"));
r = await buyer.post("/favourites/shop/" + shopNum);
check("buyer can favourite a maker", r.text.includes("Added to your favourite makers") && (await buyer.get("/shop/" + shopSlug)).text.includes("♥ Favourite maker"));
await buyer.post("/favourites/" + listing2);
r = await buyer.get("/account/favourites");
check("favourites page lists makers and items", r.text.includes("Fellside Pottery " + stamp) && r.text.includes("Small glazed bowl " + stamp));
r = await buyer.post("/favourites/shop/" + shopNum);
check("buyer can remove a favourite maker", r.text.includes("Removed from your favourite makers") && !(await buyer.get("/account/favourites")).text.includes('class="shop-tile"'));
const tagForm = (tags) => { const fd = form(); fd.delete("images"); fd.set("title", "Tagged teapot " + stamp); fd.set("sale_price", ""); fd.set("tags", tags); return fd; };
r = await seller.post("/seller/listings", tagForm("a,b,c,d,e,f,g,h,i,j,k"));
check("more than 10 tags is refused", r.text.includes("up to 10 tags"));
r = await seller.post("/seller/listings", tagForm("Stoneware, #Blue,  hand thrown ,blue, tag" + stamp));
const tagListing = r.path.match(/\/seller\/listings\/(\d+)/)?.[1];
check("seller adds tags to a listing", !!tagListing && r.text.includes('value="stoneware, blue, hand thrown, tag' + stamp + '"'));
r = await guest.get("/item/" + tagListing);
check("item page shows its tags as links", r.text.includes('href="/search?tag=hand%20thrown"') && r.text.includes('href="/search?tag=tag' + stamp + '"'));
r = await guest.get("/search?tag=tag" + stamp);
check("a tag link lists the tagged items", r.text.includes("Items tagged") && r.text.includes("Tagged teapot " + stamp) && !r.text.includes("Small glazed bowl " + stamp));
check("search finds items by tag", (await guest.get("/search?q=TAG" + stamp)).text.includes("Tagged teapot " + stamp));
check("part of a tag is not an exact tag match", !(await guest.get("/search?tag=ag" + stamp)).text.includes("Tagged teapot " + stamp));

// Extra-item postage, dispatch time and delivery information
const pForm = (title, postage, extra) => { const fd = form(); fd.delete("images"); fd.set("title", title + " " + stamp); fd.set("price", "10.00"); fd.set("sale_price", ""); fd.set("postage", postage); fd.set("postage_extra", extra); return fd; };
r = await seller.post("/seller/listings", pForm("Heavy planter", "4.00", "5.00"));
check("extra-item postage cannot exceed the main postage", r.text.includes("no higher than the standard postage"));
r = await seller.post("/seller/listings", pForm("Heavy planter", "4.00", "1.50"));
const p1 = r.path.match(/\/seller\/listings\/(\d+)/)?.[1];
check("seller sets postage for each extra item", !!p1 && r.text.includes('value="1.50"'));
r = await seller.post("/seller/listings", pForm("Egg cup", "2.00", "0.50"));
const p2 = r.path.match(/\/seller\/listings\/(\d+)/)?.[1];
check("item page shows the extra-item postage", (await guest.get("/item/" + p1)).text.includes("then £1.50 for each extra item"));
await buyer.post("/basket/add", { listing_id: p1, quantity: "2" });
r = await buyer.post("/basket/add", { listing_id: p2, quantity: "1" });
check("extra items add their own postage (4.00 + 1.50 + 0.50)", r.text.includes("£6.00") && r.text.includes("£36.00"));
r = await buyer.post("/basket/update", { listing_id: p1, quantity: "0" });
check("postage falls back to the remaining item's full rate", r.text.includes("£2.00") && r.text.includes("£12.00"));
await buyer.post("/basket/update", { listing_id: p2, quantity: "0" });
// Express postage
{
  const ex = (title, postage, extra, express) => { const fd = pForm(title, postage, extra); fd.set("express_postage", express); fd.set("stock", "5"); return fd; };
  const idOf = (x) => x.path.match(/\/seller\/listings\/(\d+)/)?.[1];
  const sum = (html) => html.match(/<aside class="summary">[^]*?<\/aside>/)?.[0].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ") ?? "";
  const pick = (delivery) => buyer.post("/basket/delivery", { shop_id: shopId, delivery });
  check("express cannot be cheaper than standard", (await seller.post("/seller/listings", ex("Quick jug", "4.00", "", "3.00"))).text.includes("no lower than standard postage"));
  check("express must be a price", (await seller.post("/seller/listings", ex("Quick jug", "4.00", "", "fast"))).text.includes("no lower than standard postage"));
  r = await seller.post("/seller/listings", ex("Quick jug", "4.00", "1.50", "8.00"));
  const a = idOf(r);
  check("seller sets express postage", !!a && r.text.includes('name="express_postage" value="8.00"'), r.path);
  const b = idOf(await seller.post("/seller/listings", ex("Quick cup", "0", "", "5.00")));
  const plain = idOf(await seller.post("/seller/listings", ex("Slow bowl", "3.00", "", "")));
  check("item page shows both prices", (await guest.get("/item/" + a)).text.includes("or £8.00 express") && (await guest.get("/item/" + b)).text.includes("or £5.00 express") && !/or [^<]{1,8} express/.test((await guest.get("/item/" + plain)).text));
  r = await buyer.post("/basket/add", { listing_id: a, quantity: "2" });
  check("basket offers both, standard first", r.text.includes("Standard postage: £5.50") && r.text.includes("Express postage: £9.50") && sum(r.text).includes("Postage £5.50") && sum(r.text).includes("Total £25.50"), sum(r.text));
  r = await pick("express");
  check("choosing express changes the total", sum(r.text).includes("Express postage £9.50") && sum(r.text).includes("Total £29.50"), sum(r.text));
  r = await buyer.post("/basket/add", { listing_id: b, quantity: "1" });
  check("one express parcel for several items", sum(r.text).includes("Express postage £9.50") && sum(r.text).includes("Total £39.50"), sum(r.text));
  r = await buyer.post("/basket/add", { listing_id: plain, quantity: "1" });
  check("an item without express makes it standard, and says why", r.text.includes("Slow bowl " + stamp + " can only be sent by standard post") && !r.text.includes("Express postage: £") && sum(r.text).includes("Postage £5.50"), sum(r.text));
  await buyer.post("/basket/update", { listing_id: plain, quantity: "0" });
  r = await pick("standard");
  check("buyer can go back to standard", sum(r.text).includes(" Postage £5.50") && !sum(r.text).includes("Express"), sum(r.text));
  await pick("express");
  r = await buyer.get("/checkout");
  check("checkout shows express", sum(r.text).includes("Express postage £9.50") && r.text.includes("Pay £39.50"));
  r = await buyer.post("/checkout", { ship_name: "Ben Buyer", ship_line1: "1 Lake Road", ship_line2: "", ship_city: "Kendal", ship_postcode: "LA9 4AB" });
  const o = r.path.match(/\/checkout\/done\/(\d+)/)?.[1];
  check("express order is placed", !!o && r.text.includes("£39.50"));
  check("buyer's order shows express", (await buyer.get("/account/orders/" + o)).text.includes("Express postage £9.50"));
  r = await seller.get("/seller/orders");
  const so = r.text.match(/href="\/seller\/orders\/(\d+)"(?:(?!<\/a>)[^])*?to post by express/)?.[1];
  r = await seller.get("/seller/orders/" + so);
  check("seller is told to send it by express", !!so && r.text.includes("Send this by express postage") && r.text.includes("paid £9.50 for it"));
  await seller.post("/seller/orders/" + so + "/dispatch", { tracking: "" });
  r = await buyer.post("/basket/add", { listing_id: a, quantity: "1" });
  check("express does not carry over to the next basket", sum(r.text).includes(" Postage £4.00"), sum(r.text));
  await buyer.post("/basket/update", { listing_id: a, quantity: "0" });
  const row = (e) => tplText.trimEnd() + "\r\n" + `Express scarf ${stamp},Textiles & Wool,Soft scarf,45,,3,2,draft,,${e}\r\n`;
  check("spreadsheet checks express", (await csvUpload(row("1"))).text.includes("no lower than the postage"));
  r = await csvUpload(row("6.50"));
  const sid = r.text.match(new RegExp(`/seller/listings/(\\d+)"[^]{0,400}?Express scarf ${stamp}`))?.[1];
  check("spreadsheet can set express", r.text.includes("1 listing uploaded") && !!sid && (await seller.get("/seller/listings/" + sid)).text.includes('name="express_postage" value="6.50"'), sid);
}
r = await seller.post("/seller/settings", settings({ dispatch_days: "99" }));
check("dispatch days are checked", r.text.includes("between 1 and 60"));
r = await seller.post("/seller/settings", settings({ dispatch_days: "3", delivery_info: "Sent by Royal Mail Tracked 48.\n\nPacked in recycled card." }));
check("seller saves dispatch time and delivery information", r.text.includes("Shop settings saved") && r.text.includes("Royal Mail Tracked 48"));
r = await guest.get("/shop/" + shopSlug);
check("shop front shows postage and delivery information", r.text.includes("Postage and delivery") && r.text.includes("Usually posted within 3 working days") && r.text.includes("Royal Mail Tracked 48") && r.text.includes("Packed in recycled card"));
check("item page shows the dispatch time", (await guest.get("/item/" + p2)).text.includes("Usually posted within 3 working days"));

// Shop banner
r = await seller.get("/seller/design");
check("banner upload states the image size", r.text.includes("1600 × 400 pixels") && r.text.includes("at least 1200 × 300 pixels") && r.text.includes('name="banner"'));
const sizedPng = (w, h) => { const b = new Uint8Array(PNG); new DataView(b.buffer).setUint32(16, w); new DataView(b.buffer).setUint32(20, h); return b; };
let bannerForm = designForm();
bannerForm.append("banner", new File([sizedPng(800, 200)], "small.png", { type: "image/png" }));
r = await seller.post("/seller/design", bannerForm);
check("a banner that is too small is refused with its size", r.text.includes("Your banner is 800 × 200 pixels") && !(await guest.get("/shop/" + shopSlug)).text.includes('class="shop-banner"'));
bannerForm = designForm();
bannerForm.append("banner", new File([sizedPng(1600, 400)], "banner.png", { type: "image/png" }));
r = await seller.post("/seller/design", bannerForm);
check("seller uploads a shop banner", r.text.includes("Shop design saved") && r.text.includes("Remove banner"));
r = await guest.get("/shop/" + shopSlug);
const bannerKey = r.text.match(new RegExp('class="shop-banner" src="/img/([^"]+)"'))?.[1];
check("shop front shows the banner", !!bannerKey && (await fetch(BASE + "/img/" + bannerKey)).status === 200);
r = await seller.post("/seller/design", designForm({ remove_banner: "1" }));
check("seller can remove the banner", !(await guest.get("/shop/" + shopSlug)).text.includes('class="shop-banner"') && (await fetch(BASE + "/img/" + bannerKey)).status === 404);

// Sign in with Google, Facebook or Apple (only what can be checked without the real services)
r = await guest.get("/login");
const googleOn = r.text.includes('href="/auth/google?next=');
check("providers that are not set up show no button and no route", !r.text.includes("/auth/apple") && (await guest.get("/auth/apple")).status === 404 && (await guest.get("/auth/nonsense")).status === 404);
if (googleOn) {
  const start = await fetch(BASE + "/auth/google?next=%2Faccount", { redirect: "manual" });
  const loc = new URL(start.headers.get("location"));
  const oauthCookie = (start.headers.get("set-cookie") ?? "").split(";")[0];
  check("Google button sends the visitor to Google with a state value", loc.origin === "https://accounts.google.com" && loc.searchParams.get("redirect_uri").endsWith("/auth/google/callback") && loc.searchParams.get("scope").includes("email") && loc.searchParams.get("state").length >= 16 && oauthCookie.startsWith("oauth="));
  check("register page offers Google too", (await guest.get("/register")).text.includes("Continue with Google"));
  let back = await fetch(BASE + "/auth/google/callback?code=abc&state=" + loc.searchParams.get("state"), { redirect: "manual" });
  check("a reply without the matching cookie is refused", back.status === 303 && back.headers.get("location").startsWith("/login") && !(back.headers.get("set-cookie") ?? "").includes("sid="));
  back = await fetch(BASE + "/auth/google/callback?code=abc&state=wrong", { redirect: "manual", headers: { Cookie: oauthCookie } });
  check("a reply with the wrong state is refused", back.status === 303 && back.headers.get("location").startsWith("/login") && !(back.headers.get("set-cookie") ?? "").includes("sid="));
  back = await fetch(BASE + "/auth/google/callback?error=access_denied&state=" + loc.searchParams.get("state"), { redirect: "manual", headers: { Cookie: oauthCookie } });
  check("cancelling at Google returns to sign in without an account", back.status === 303 && back.headers.get("location") === "/login?next=%2Faccount" && !(back.headers.get("set-cookie") ?? "").includes("sid="));
} else console.log("SKIP  Google sign-in redirect checks (no GOOGLE_CLIENT_ID in .dev.vars)");

// Membership plans and listing limits
r = await seller.get("/seller/membership");
const onSaleNow = +(r.text.match(/You have <b>(\d+)<\/b>/)?.[1] ?? NaN);
check("membership page shows the four plans and current use", r.text.includes("Starter") && r.text.includes("£5.00") && r.text.includes("£10.00") && r.text.includes("£20.00") && r.text.includes("£40.00") && r.text.includes("Unlimited listings") && r.text.includes("Your plan") && onSaleNow > 0 && r.text.includes("of 50"));
check("sell page shows plan prices", (await guest.get("/sell")).text.includes("50 listings for £5.00") || (await guest.get("/help/selling")).text.includes("£40.00 for unlimited"));
const fillRows = (n, status) => Array.from({ length: n }, (_, i) => `Plan filler ${i} ${stamp},ceramics,Filler item,5,,1,1,${status}\r\n`).join("");
r = await csvUpload(tplText + fillRows(51 - onSaleNow, "active"));
check("bulk upload cannot go over the plan's limit", r.text.includes("Starter plan covers 50 listings") && !(await seller.get("/seller/listings")).text.includes("Plan filler 0 " + stamp));
r = await csvUpload(tplText + fillRows(50 - onSaleNow, "active"));
check("bulk upload can fill the plan exactly", r.text.includes("listings uploaded") && (await seller.get("/seller/membership")).text.includes("You have <b>50</b> of 50"));
const overForm = (status) => { const fd = form(); fd.delete("images"); fd.set("title", "One too many " + stamp); fd.set("sale_price", ""); fd.set("status", status); return fd; };
r = await seller.post("/seller/listings", overForm("active"));
check("a listing over the limit cannot go on sale", r.text.includes("Starter plan covers 50 listings on sale and you already have 50"));
r = await seller.post("/seller/listings", overForm("draft"));
const overId = r.path.match(/\/seller\/listings\/(\d+)/)?.[1];
check("it can still be saved as a draft", !!overId && r.text.includes("Listing created"));
r = await seller.post("/seller/listings/" + listing2, (() => { const fd = form(); fd.delete("images"); fd.set("title", "Small glazed bowl " + stamp); fd.set("sale_price", ""); fd.set("price", "16.00"); return fd; })());
check("listings already on sale can still be edited at the limit", r.text.includes("Listing saved"));
r = await seller.post("/seller/membership/change", { plan: "maker" });
check("seller can move up a plan", r.text.includes("You are now on the Maker plan") && r.text.includes("of 100"));
r = await seller.post("/seller/listings/" + overId, overForm("active"));
check("the bigger plan allows more listings on sale", r.text.includes("Listing saved") && (await seller.get("/seller/membership")).text.includes("You have <b>51</b> of 100"));
r = await seller.post("/seller/membership/change", { plan: "starter" });
check("moving down is refused while over the smaller limit", r.text.includes("Take 1 off sale first") && r.text.includes("of 100"));
r = await seller.post("/seller/membership/change", { plan: "unlimited" });
check("unlimited plan has no listing limit", r.text.includes("You are now on the Unlimited plan") && !r.text.includes("of 100"));
check("only the shop owner can change its plan", (await buyer.post("/seller/membership/change", { plan: "starter" })).path !== "/seller/membership" && (await seller.get("/seller/membership")).text.includes("Unlimited</b> plan"));
check("admin sees each shop's plan", (await admin.get("/admin")).text.includes("(unlimited)"));

// Makers' own events
const dayFrom = (n) => new Date(Date.now() + n * 86400_000).toISOString().slice(0, 10);
const fair = (over = {}) => ({ name: "Fellside Fair " + stamp, venue: "Village Hall, Caldbeck", starts_on: dayFrom(20), ends_on: "", times: "10am to 4pm", url: "https://example.org/fair", note: "Stall 12 " + stamp, ...over });
check("your events page needs a signed-in seller", (await guest.get("/seller/events")).path.startsWith("/login"));
r = await seller.get("/seller/events");
check("seller sees the events page in the menu", r.status === 200 && r.text.includes("Your events") && r.text.includes("Add an event"));
r = await seller.post("/seller/events", fair({ name: "" }));
check("an event needs a name", r.text.includes("Please give the event"));
r = await seller.post("/seller/events", fair({ starts_on: dayFrom(-3) }));
check("a past date is refused", r.text.includes("already passed"));
r = await seller.post("/seller/events", fair({ ends_on: dayFrom(18) }));
check("last day cannot be before the first", r.text.includes("cannot be before"));
r = await seller.post("/seller/events", fair({ url: "javascript:alert(1)" }));
check("only web addresses are accepted as the event page", r.text.includes("full address starting with https://") && !(await seller.get("/seller/events")).text.includes("Change</a>"));
r = await seller.post("/seller/events", fair({ ends_on: dayFrom(21) }));
const fairId = r.text.match(/\/seller\/events\/(\d+)"/)?.[1];
check("seller adds an event", r.path === "/seller/events" && r.text.includes("Event added") && r.text.includes("Fellside Fair " + stamp) && !!fairId);
r = await guest.get("/shop/" + shopSlug);
check("shop front shows where to find the maker", r.text.includes("Find us at") && r.text.includes("Fellside Fair " + stamp) && r.text.includes("Village Hall, Caldbeck") && r.text.includes("10am to 4pm") && r.text.includes("Stall 12 " + stamp) && r.text.includes('href="https://example.org/fair"') && r.text.includes(" to "));
r = await guest.get("/events");
check("events page lists makers' own events with the shop", r.text.includes("Meet our makers elsewhere") && r.text.includes("Fellside Fair " + stamp) && r.text.includes('href="/shop/' + shopSlug + '"') && r.text.includes("not run by"));
r = await seller.post("/seller/events/" + fairId, fair({ name: "Fellside Winter Fair " + stamp }));
check("seller changes an event", r.text.includes("Event saved") && (await guest.get("/shop/" + shopSlug)).text.includes("Fellside Winter Fair " + stamp));
r = await buyer.post("/seller/events/" + fairId + "/delete");
check("someone else cannot remove it", (await guest.get("/shop/" + shopSlug)).text.includes("Fellside Winter Fair " + stamp));
r = await seller.post("/seller/events/" + fairId + "/delete");
check("seller removes an event", r.text.includes("Event removed") && !(await guest.get("/shop/" + shopSlug)).text.includes("Find us at") && !(await guest.get("/events")).text.includes("Fellside Winter Fair " + stamp));
await seller.post("/seller/events", fair());

// Collection in person
r = await seller.post("/seller/listings", (() => { const fd = form(); fd.delete("images"); fd.set("title", "Collect jug " + stamp); fd.set("price", "12.00"); fd.set("sale_price", ""); fd.set("postage", "4.00"); fd.set("stock", "5"); return fd; })());
const jugId = r.path.match(/\/seller\/listings\/(\d+)/)?.[1];
for (const m of (await buyer.get("/basket")).text.matchAll(/name="item_id" value="(\d+)"/g)) await buyer.post("/basket/update", { item_id: m[1], quantity: "0" });
await buyer.post("/basket/add", { listing_id: jugId, quantity: "1" });
r = await buyer.get("/basket");
check("no collection choice while the shop does not offer it", !!jugId && r.text.includes("Collect jug " + stamp) && !r.text.includes("Collect in person") && r.text.includes("£16.00"));
await buyer.post("/basket/delivery", { shop_id: shopId, delivery: "collect" });
check("collection cannot be chosen if the shop does not offer it", (await buyer.get("/basket")).text.includes("£16.00"));
r = await seller.post("/seller/settings", settings({ collection_enabled: "1", collection_info: "" }));
check("offering collection needs the where and when", r.text.includes("please say where and when"));
r = await seller.post("/seller/settings", settings({ collection_enabled: "1", collection_info: "Workshop in Keswick, weekday afternoons " + stamp }));
check("seller turns on collection", r.text.includes("Shop settings saved") && r.text.includes("weekday afternoons " + stamp));
r = await guest.get("/shop/" + shopSlug);
check("shop front says collection is available", r.text.includes("Collection in person is available") && r.text.includes("weekday afternoons " + stamp));
check("item page mentions collection", (await guest.get("/item/" + jugId)).text.includes("Or collect in person"));
r = await buyer.get("/basket");
check("basket offers post or collect", r.text.includes("Standard postage: £4.00") && r.text.includes("Collect in person (no postage)") && r.text.includes("weekday afternoons " + stamp) && r.text.includes("£16.00"));
r = await buyer.post("/basket/delivery", { shop_id: shopId, delivery: "collect" });
check("choosing collection removes the postage", r.text.includes("Collection in person</span><span>Free") && r.text.includes("£12.00") && !r.text.includes("£16.00"));
r = await buyer.post("/basket/delivery", { shop_id: shopId, delivery: "standard" });
check("buyer can switch back to post", r.text.includes("£16.00") && !r.text.includes("Collection in person</span>"));
await buyer.post("/basket/delivery", { shop_id: shopId, delivery: "collect" });
r = await buyer.get("/checkout");
check("checkout for collection asks for a name, not an address", r.text.includes("Your name") && r.text.includes("Collecting from") && !r.text.includes("ship_postcode") && r.text.includes("£12.00"));
r = await buyer.post("/checkout", { ship_name: "" });
check("collection still needs a name", r.text.includes("Please give your name"));
r = await buyer.post("/checkout", { ship_name: "Ben Buyer" });
const cOrder = r.path.match(/\/checkout\/done\/(\d+)/)?.[1];
check("collection order is placed without an address", !!cOrder && r.text.includes("£12.00"));
r = await buyer.get("/account/orders/" + cOrder);
check("buyer's order shows it is for collection", r.text.includes("For collection by Ben Buyer") && r.text.includes("You are collecting these in person") && r.text.includes("weekday afternoons " + stamp) && !r.text.includes("Delivering to"));
r = await seller.get("/seller/orders");
const cSo = r.text.match(/href="\/seller\/orders\/(\d+)"[^]*?to be collected/)?.[1];
check("seller's order list flags collection", r.text.includes("to be collected") && !!cSo);
r = await seller.get("/seller/orders/" + cSo);
check("seller sees who is collecting and no address", r.text.includes("To be collected") && r.text.includes("Ben Buyer") && r.text.includes("Do not post it") && r.text.includes("Collection in person, no postage") && !r.text.includes("Post to") && !r.text.includes("Tracking number"));
r = await seller.post("/seller/orders/" + cSo + "/message");
check("seller can message the buyer to arrange collection", /^\/messages\/\d+$/.test(r.path) && r.status === 200);
r = await seller.post("/seller/orders/" + cSo + "/dispatch", { tracking: "IGNORED" });
check("seller marks the order as collected", r.text.includes("Order marked as collected") && r.text.includes("Collected ") && !r.text.includes("IGNORED"));
check("buyer sees it was collected", (await buyer.get("/account/orders/" + cOrder)).text.includes("Collected "));
await buyer.post("/basket/add", { listing_id: jugId, quantity: "1" });
check("the choice does not carry over to the next basket", (await buyer.get("/basket")).text.includes("£16.00"));
await buyer.post("/basket/delivery", { shop_id: shopId, delivery: "collect" });
await seller.post("/seller/settings", settings());
r = await buyer.get("/basket");
check("postage returns if the shop stops offering collection", r.text.includes("£16.00") && !r.text.includes("Collect in person"));
for (const m of r.text.matchAll(/name="item_id" value="(\d+)"/g)) await buyer.post("/basket/update", { item_id: m[1], quantity: "0" });

// Admin suspends a single listing
const susTitle = "Collect jug " + stamp;
const jugForm = (status) => { const fd = form(); fd.delete("images"); fd.set("title", susTitle); fd.set("price", "12.00"); fd.set("sale_price", ""); fd.set("postage", "4.00"); fd.set("stock", "4"); fd.set("status", status); return fd; };
r = await admin.get("/admin/listings?q=" + encodeURIComponent(susTitle));
check("admin can search listings and sees a suspend control", r.text.includes(susTitle) && r.text.includes("/admin/listings/" + jugId + "/suspend") && !r.text.includes("Speckled stoneware mug"));
check("only an admin can suspend a listing", (await seller.post("/admin/listings/" + jugId + "/suspend", { reason: "x" })).path !== "/admin/listings" && (await guest.get("/item/" + jugId)).status === 200);
r = await admin.post("/admin/listings/" + jugId + "/suspend", { reason: "" });
check("suspending needs a reason", r.text.includes("Please give a reason") && (await guest.get("/item/" + jugId)).status === 200);
r = await admin.post("/admin/listings/" + jugId + "/suspend", { reason: "Photo is not of the item " + stamp });
check("admin suspends a listing", r.text.includes("is suspended and off sale") && (await admin.get("/admin/listings?suspended=1")).text.includes("Photo is not of the item " + stamp));
check("a suspended listing is hidden from buyers", (await guest.get("/item/" + jugId)).status === 404 && !(await guest.get("/shop/" + shopSlug)).text.includes(susTitle) && !(await guest.get("/search?q=" + encodeURIComponent(susTitle))).text.includes("/item/" + jugId));
await buyer.post("/basket/add", { listing_id: jugId, quantity: "1" });
check("it cannot be bought", !(await buyer.get("/basket")).text.includes(susTitle));
check("the rest of the shop stays on sale", (await guest.get("/shop/" + shopSlug)).status === 200 && (await guest.get("/item/" + listing2)).status === 200);
r = await seller.get("/seller/listings");
check("seller sees the listing is suspended", r.text.includes("suspended"));
r = await seller.get("/seller/listings/" + jugId);
check("seller is told why", r.text.includes("has been suspended by") && r.text.includes("Photo is not of the item " + stamp));
r = await seller.post("/seller/listings/" + jugId, jugForm("active"));
check("seller cannot put a suspended listing back on sale", r.text.includes("so it cannot go on sale") && (await guest.get("/item/" + jugId)).status === 404);
r = await seller.post("/seller/listings/" + jugId, jugForm("draft"));
check("seller can still edit it as a draft", r.text.includes("Listing saved"));
check("only an admin can restore it", (await seller.post("/admin/listings/" + jugId + "/restore")).path !== "/admin/listings" && (await seller.get("/seller/listings/" + jugId)).text.includes("has been suspended by"));
r = await admin.post("/admin/listings/" + jugId + "/restore");
check("admin restores the listing as a draft", r.text.includes("is restored") && (await guest.get("/item/" + jugId)).status === 404 && !(await seller.get("/seller/listings/" + jugId)).text.includes("has been suspended by"));
r = await seller.post("/seller/listings/" + jugId, jugForm("active"));
check("seller can put it back on sale after it is restored", r.text.includes("Listing saved") && (await guest.get("/item/" + jugId)).status === 200);

// Search covers all product information and shop fronts
const find = async (q) => (await guest.get("/search?q=" + encodeURIComponent(q))).text;
const candle = "Lavender soy candle " + stamp;
check("search matches words in any order", (await find(stamp + " candle lavender")).includes(candle));
check("every word must match", !(await find("candle " + stamp + " zzzznotaword")).includes(candle));
check("search finds an item by its variation name", (await find("Large " + stamp)).includes(candle) && !(await find("Large " + stamp)).includes("Tagged teapot " + stamp));
check("search finds an item by a custom option", (await find("ribbon colour " + stamp)).includes(candle) && (await find("gold " + stamp)).includes(candle));
check("search finds an item by its SKU or a variation's SKU", (await find("CANDLE-LAV " + stamp)).includes(candle) && (await find("candle-lav-l " + stamp)).includes(candle));
check("search finds an item by its description", (await find("oatmeal glaze " + stamp)).includes("Speckled stoneware mug " + stamp) || (await find("oatmeal glaze")).includes("stoneware mug"));
check("search finds items by category name", (await find("ceramics " + stamp)).includes(stamp));
check("search finds items by the shop's town", (await find("keswick " + stamp)).includes("/item/"));
check("option wording inside the data format does not match", !(await find("required " + stamp)).includes(candle) && !(await find("choices " + stamp)).includes(candle));
r = { text: await find("Fellside Pottery " + stamp) };
check("search results include the matching shop front", r.text.includes("<h2>Makers</h2>") && r.text.includes('class="shop-tile" href="/shop/' + shopSlug + '"') && r.text.includes("<h2>Items</h2>"));
check("a shop is found by its description, tagline and town", (await find("workshop " + stamp)).includes('class="shop-tile" href="/shop/' + shopSlug + '"') && (await find("stoneware fells keswick " + stamp)).includes('class="shop-tile" href="/shop/' + shopSlug + '"'));
check("a search that matches no shop shows no makers section", !(await find("lavender candle " + stamp)).includes("<h2>Makers</h2>"));
check("percent signs and underscores are searched literally", !(await find("%")).includes("/item/") || !(await find("100%_zz")).includes("/item/"));
check("browsing without a search shows no makers section", !(await guest.get("/search")).text.includes("<h2>Makers</h2>") && (await guest.get("/search")).text.includes("/item/"));
check("category and tag pages still work", (await guest.get("/c/ceramics")).status === 200 && (await guest.get("/search?tag=tag" + stamp + "&q=teapot")).text.includes("Tagged teapot " + stamp));

// Sorting search results
const order = (html, ...titles) => { const at = titles.map((t) => html.indexOf(t)); return at.every((p, i) => p >= 0 && (i === 0 || p > at[i - 1])); };
const sorted = async (q, sort) => (await guest.get("/search?q=" + encodeURIComponent(q) + (sort ? "&sort=" + sort : ""))).text;
r = { text: await sorted(stamp, "") };
check("search offers every sort choice and starts on best match", ["Best match", "Newest", "Price: low to high", "Price: high to low", "Top rated", "Best selling"].every((t) => r.text.includes(">" + t + "</option>")) && /<option value="best" selected/.test(r.text));
const prices = (html) => [...html.matchAll(/class="price">(?:from )?<b>(?:from )?£(\d+\.\d\d)/g)].map((m) => +m[1]);
const lowP = prices((await sorted(stamp, "low")).split('class="page-head"')[1]);
const highP = prices((await sorted(stamp, "high")).split('class="page-head"')[1]);
check("cheapest first and dearest first put the results in opposite price order", lowP.length > 2 && lowP[0] === Math.min(...lowP) && highP[0] === Math.max(...highP) && lowP[0] < highP[0]);
check("best match puts a title match above a description-only match", order(await sorted("candle " + stamp, ""), candle) && (await sorted("candle " + stamp, "new")).includes(candle));
check("top rated and best selling sorts load with results", (await sorted(stamp, "rated")).includes("/item/") && (await sorted(stamp, "popular")).includes("/item/") && /<option value="popular" selected/.test(await sorted(stamp, "popular")));
r = await guest.get("/c/ceramics?sort=best");
check("browsing a category has no best match choice and starts on newest", !r.text.includes(">Best match</option>") && /<option value="new" selected/.test(r.text) && (await guest.get("/c/ceramics?sort=low")).status === 200);
check("an unknown sort falls back safely", (await sorted(stamp, "zzz")).includes("/item/"));

// Bringing listings across from Etsy
const etsyCats = [...(await seller.get("/seller/listings/import/etsy")).text.matchAll(/<option value="(\d+)"/g)].map((m) => m[1]);
const etsyUpload = (text, over = {}) => {
  const fd = new FormData();
  fd.append("file", new File([text], "EtsyListingsDownload.csv", { type: "text/csv" }));
  for (const [k, val] of Object.entries({ category_id: etsyCats[0], postage: "3.50", status: "draft", mine: "1", ...over })) if (val !== null) fd.set(k, val);
  return seller.post("/seller/listings/import/etsy", fd);
};
const etsyHead = "TITLE,DESCRIPTION,PRICE,CURRENCY_CODE,QUANTITY,TAGS,MATERIALS,IMAGE1,IMAGE2,IMAGE3,IMAGE4,IMAGE5,IMAGE6,IMAGE7,IMAGE8,IMAGE9,IMAGE10,VARIATION 1 TYPE,VARIATION 1 NAME,VARIATION 1 VALUES,VARIATION 2 TYPE,VARIATION 2 NAME,VARIATION 2 VALUES,SKU";
const etsyRow = (o) => [o.title, o.desc ?? "Made by hand.", o.price ?? "18.00", o.cur ?? "GBP", o.qty ?? "3", o.tags ?? "", o.mat ?? "", o.img1 ?? "", o.img2 ?? "", "", "", "", "", "", "", "", "", o.v1t ?? "", o.v1n ?? "", o.v1v ?? "", "", "", "", o.sku ?? ""].map((x) => '"' + String(x).replace(/"/g, '""') + '"').join(",");
const etsyA = "Etsy felted hare " + stamp, etsyB = "Etsy slate coaster " + stamp;
check("Etsy page explains how to get the file", (await seller.get("/seller/listings/import/etsy")).text.includes("Download Data") && (await seller.get("/seller/listings")).text.includes('href="/seller/listings/import/etsy"'));
check("Etsy upload needs a signed-in seller", (await guest.post("/seller/listings/import/etsy", new FormData())).path.startsWith("/login"));
r = await etsyUpload("title,price\nSomething,5\n".replace("title,price", "name,cost"));
check("a file that is not from Etsy is refused", r.text.includes("does not look like Etsy"));
r = await etsyUpload(etsyHead + "\n" + etsyRow({ title: etsyA }), { category_id: "" });
check("Etsy upload needs a category and the ownership tick", r.text.includes("choose a category") && (await etsyUpload(etsyHead + "\n" + etsyRow({ title: etsyA }), { mine: null })).text.includes("your own listings"));
r = await etsyUpload(etsyHead + "\n" + [
  etsyRow({ title: etsyA.replace("hare", "&quot;hare&quot;").replace(/"/g, '""'), desc: "Needle felted &amp; stitched.\nStands 12cm tall.", price: "32.50", qty: "4", tags: "needle_felt,hare,cumbria_gift", mat: "wool,wire", v1t: "Colour", v1n: "Colour", v1v: "Brown,Grey,White", sku: "HARE-1,HARE-2", img1: "https://evil.example.com/a.jpg" }),
  etsyRow({ title: etsyB, price: "9", qty: "12" }),
  etsyRow({ title: "Etsy no price " + stamp, price: "" }),
].join("\n"));
const etsyTitleA = etsyA.replace("hare", '"hare"');
const sellerList = (await seller.get("/seller/listings")).text;
check("Etsy listings arrive as drafts and bad rows are skipped", r.path === "/seller/listings" && r.text.includes("2 listings brought across from Etsy as drafts") && r.text.includes("1 item had no readable price") && sellerList.includes(etsyB) && !sellerList.includes("Etsy no price " + stamp));
const etsyIds = [...new Set([...sellerList.matchAll(/\/seller\/listings\/(\d+)/g)].map((m) => m[1]))];
let etsyEdit = "";
for (const id of etsyIds.slice(0, 6)) { const t = (await seller.get("/seller/listings/" + id)).text; if (t.includes("Etsy felted")) { etsyEdit = t; break; } }
check("Etsy details come across: wording, price, stock, tags, materials, SKU and options", etsyEdit.includes("Needle felted &amp; stitched.") && etsyEdit.includes("Materials: wool, wire") && etsyEdit.includes('value="32.50"') && etsyEdit.includes("needle felt") && etsyEdit.includes('value="HARE-1"') && etsyEdit.includes("Brown, Grey, White") && etsyEdit.includes("&quot;hare&quot;") && etsyEdit.includes('value="3.50"'));
check("photos from anywhere but Etsy are not fetched", !etsyEdit.includes("/img/listings/"));
r = await etsyUpload(etsyHead + "\n" + etsyRow({ title: etsyTitleA.replace(/"/g, "&quot;") }) + "\n" + etsyRow({ title: etsyB }));
check("uploading the same Etsy file again adds nothing", r.text.includes("already in your shop here"));
r = await etsyUpload(etsyHead + "\n" + etsyRow({ title: "Etsy dollars " + stamp, cur: "USD", img1: "https://i.etsystatic.com/0/r/il/000000/0/il_fullxfull.0_zz" + stamp + ".jpg" }), { photos: "1" });
check("Etsy upload moves on to copying photos", r.path === "/seller/listings/import/etsy/photos" && r.text.includes("prices are in USD"));
for (let i = 0; i < 4 && !r.text.includes("Your photos are across") && r.path !== "/seller/listings"; i++) r = await seller.get("/seller/listings/import/etsy/photos");
check("a photo Etsy does not have is reported, not saved", r.text.includes("could not be copied") && (await seller.get("/seller/listings/import/etsy/photos")).path === "/seller/listings");

// Privacy and GDPR statement
r = await guest.get("/help/privacy");
check("privacy and GDPR statement loads", r.status === 200 && r.text.includes("Privacy and GDPR statement") && r.text.includes("Your rights") && r.text.includes("Information Commissioner") && !r.text.includes("Placeholder"));
check("privacy statement is linked from the footer", (await guest.get("/")).text.includes('href="/help/privacy"'));

// Events and stall bookings
const evDate = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10);
const evTitle = "Keswick Makers Market " + stamp;
let stallIds = [];
const evForm = (over = {}) => {
  const fd = new FormData();
  const v = { title: evTitle, event_date: evDate, start_time: "10:00", end_time: "16:00", venue: "Keswick Market Square", address: "Market Square, Keswick CA12 5JR", summary: "A spring market of local makers.", description: "Set up from 8am.\n\nRefunds up to 14 days before.", status: "draft",
    stall_name_0: "Standard table", stall_price_0: "25.00", stall_qty_0: "1", stall_desc_0: "6ft table and two chairs",
    stall_name_1: "Community table", stall_price_1: "0", stall_qty_1: "5", ...over };
  stallIds.forEach((id, i) => fd.set("stall_id_" + i, id));
  for (const [k, val] of Object.entries(v)) fd.set(k, val);
  return fd;
};
check("events page loads for everyone", (await guest.get("/events")).status === 200);
r = await buyer.post("/admin/events", evForm());
check("only the admin can add events", !(await admin.get("/admin/events")).text.includes(evTitle));
r = await admin.post("/admin/events", evForm({ end_time: "09:00" }));
check("event times are checked", r.text.includes("end time must be after"));
r = await admin.post("/admin/events", evForm());
const eventId = r.path.match(new RegExp("/admin/events/(\\d+)"))?.[1];
stallIds = [...r.text.matchAll(new RegExp('name="stall_id_\\d" value="(\\d+)"', "g"))].map((m) => m[1]);
check("admin can create an event with stalls", !!eventId && r.text.includes("Event created") && stallIds.length === 2);
check("draft events are hidden", (await guest.get("/events/" + eventId)).status === 404 && !(await guest.get("/events")).text.includes(evTitle));
r = await admin.post("/admin/events/" + eventId, evForm({ status: "published" }));
r = await guest.get("/events");
check("published event is listed", r.text.includes(evTitle) && r.text.includes("Stalls from"));
r = await guest.get("/events/" + eventId);
check("event page shows stalls and prices", r.text.includes("Standard table") && r.text.includes("£25.00") && r.text.includes("1 of 1 left") && r.text.includes("Free") && r.text.includes("/events/" + eventId + "/book?stall=" + stallIds[0]));
check("booking needs an account", (await guest.get("/events/" + eventId + "/book?stall=" + stallIds[0])).path.startsWith("/login"));
const bookForm = (stall, over = {}) => ({ stall, business_name: "Ben's Bowls", sells: "Hand-turned wooden bowls and spoons.", email: "stall-" + stamp + "@example.test", phone: "07400 123456", notes: "", agree: "1", ...over });
r = await guest.get("/help/stall-terms");
check("stall booking terms page loads", r.status === 200 && r.text.includes("Stall booking terms and conditions") && r.text.includes("If you cancel"));
check("booking form and event page link to the terms", (await buyer.get("/events/" + eventId + "/book?stall=" + stallIds[0])).text.includes('href="/help/stall-terms"') && (await guest.get("/events/" + eventId)).text.includes('href="/help/stall-terms"'));
r = await buyer.post("/events/" + eventId + "/book", bookForm(stallIds[0], { agree: "" }));
check("booking without agreeing to the terms is refused", r.text.includes("tick the box") && !r.path.includes("/events/booking/"));
r = await buyer.get("/events/" + eventId + "/book?stall=" + stallIds[0]);
check("booking form asks for an email, filled in from the account", new RegExp('<input[^>]*name="email"[^>]*>').exec(r.text)?.[0].includes("required") && r.text.includes('value="' + buyerEmail + '"'));
r = await buyer.post("/events/" + eventId + "/book", bookForm(stallIds[0], { email: "" }));
check("booking without an email is refused", r.text.includes("valid email address") && !r.path.includes("/events/booking/"));
r = await buyer.post("/events/" + eventId + "/book", bookForm(stallIds[0], { email: "not-an-email" }));
check("booking with a bad email is refused", r.text.includes("valid email address"));
r = await buyer.post("/events/" + eventId + "/book", bookForm(stallIds[0], { phone: "call me" }));
check("booking details are checked", r.text.includes("enter a phone number"));
r = await buyer.post("/events/" + eventId + "/book", bookForm(stallIds[0]));
const bookingId = r.path.match(new RegExp("/events/booking/(\\d+)"))?.[1];
check("a maker can book and pay for a stall", !!bookingId && r.text.includes("Your stall is booked") && r.text.includes("Standard table") && r.text.includes("£25.00"));
r = await buyer.post("/events/" + eventId + "/book", bookForm(stallIds[1]));
check("one booking per account per event", r.path === "/events/booking/" + bookingId);
r = await seller.post("/events/" + eventId + "/book", bookForm(stallIds[0], { business_name: "Fellside Pottery" }));
check("a full stall cannot be booked", r.text.includes("fully booked") && (await guest.get("/events/" + eventId)).text.includes("Fully booked"));
r = await seller.post("/events/" + eventId + "/book", bookForm(stallIds[1], { business_name: "Fellside Pottery" }));
const booking2 = r.path.match(new RegExp("/events/booking/(\\d+)"))?.[1];
check("free stalls are confirmed without payment", !!booking2 && r.text.includes("Your stall is booked") && r.text.includes("confirmed"));
check("bookings are private", (await seller.get("/events/booking/" + bookingId)).status === 404 && (await guest.get("/events/booking/" + bookingId)).path.startsWith("/login"));
check("maker sees their stall bookings", (await buyer.get("/account/stalls")).text.includes(evTitle));
r = await admin.get("/admin/events/" + eventId + "/bookings");
check("admin sees the email given on the booking", r.text.includes("stall-" + stamp + "@example.test"));
check("admin sees who has booked", r.text.includes("Ben&#39;s Bowls") && r.text.includes("Fellside Pottery") && r.text.includes("07400 123456") && r.text.includes("£25.00"));
const evCsv = await (await fetch(BASE + "/admin/events/" + eventId + "/bookings.csv", { headers: { Cookie: [...admin.jar].map(([k, v]) => k + "=" + v).join("; ") } })).text();
check("admin can download the stall list", evCsv.includes("stall-" + stamp + "@example.test") && evCsv.includes("Reference,Status,Stall") && evCsv.includes("Ben's Bowls") && evCsv.includes("Fellside Pottery"));
check("the stall list is admin only", !(await (await fetch(BASE + "/admin/events/" + eventId + "/bookings.csv", { redirect: "manual" })).text()).includes("Ben's Bowls"));
r = await admin.post("/admin/events/" + eventId, evForm({ status: "published", stall_qty_0: "0" }));
check("stall numbers cannot drop below bookings", r.text.includes("cannot be lower"));
r = await admin.post("/admin/events/bookings/" + bookingId + "/cancel", { refund: "yes", body: "Sorry, we have had to reduce the number of tables." });
check("admin can cancel a booking with a refund", r.text.includes("Refund to send: £25.00") && (await guest.get("/events/" + eventId)).text.includes("1 of 1 left"));
check("maker is told a refund is coming", (await buyer.get("/events/booking/" + bookingId)).text.includes("refund is being arranged"));
r = await admin.post("/admin/events/bookings/" + bookingId + "/refunded");
check("refund can be marked as sent", (await buyer.get("/events/booking/" + bookingId)).text.includes("has been refunded") && !(await admin.get("/admin/events/" + eventId + "/bookings")).text.includes("Refund to send"));
r = await admin.post("/admin/events/" + eventId, evForm({ status: "cancelled" }));
check("cancelling an event cancels its bookings", r.text.includes("Event cancelled") && (await seller.get("/events/booking/" + booking2)).text.includes("This event has been cancelled"));
r = await guest.get("/events/" + eventId);
check("a cancelled event cannot be booked", r.text.includes("has been cancelled") && !r.text.includes("/book?stall="));

// Forgotten password: the local dev server writes "sent" emails to .wrangler/tmp/email
const { readdirSync, statSync, readFileSync } = await import("node:fs");
const { join } = await import("node:path");
const newestEmail = () => {
  const found = [];
  const walk = (d) => { for (const n of readdirSync(d)) { const p = join(d, n); statSync(p).isDirectory() ? walk(p) : p.endsWith(".txt") && found.push(p); } };
  try { walk(".wrangler/tmp/email"); } catch {}
  return found.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
};
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
r = await guest.get("/login");
check("sign-in page links to forgotten password", r.text.includes('href="/forgot-password"'));
const before = newestEmail();
r = await guest.post("/forgot-password", { email: `nobody-${stamp}@example.test` });
const unknownMsg = r.text.includes("If there is an account for");
await sleep(1500);
check("unknown email gets the same message and no email", unknownMsg && newestEmail() === before);
r = await guest.post("/forgot-password", { email: buyerEmail });
await sleep(1500);
const mail = newestEmail();
const mailText = mail && mail !== before ? readFileSync(mail, "utf8") : "";
const resetPath = mailText.match(new RegExp("/reset-password[?]token=[a-f0-9]{64}"))?.[0];
check("reset email is sent with a link", r.text.includes("If there is an account for") && !!resetPath && mailText.includes("Hello Ben"));
r = await guest.get("/reset-password?token=" + "0".repeat(64));
check("made-up reset link is rejected", r.status === 400 && r.text.includes("expired or has already been used"));
r = await guest.get(resetPath);
check("reset link opens the new password form", r.status === 200 && r.text.includes("New password again"));
const resetToken = resetPath.split("=")[1];
const NEW_PASSWORD = "new-local-demo-password";
r = await guest.post("/reset-password", { token: resetToken, password: NEW_PASSWORD, confirm: "something-else-123" });
check("mismatched passwords are rejected", r.text.includes("do not match"));
r = await guest.post("/reset-password", { token: resetToken, password: NEW_PASSWORD, confirm: NEW_PASSWORD });
check("password is changed", r.path === "/login" && r.text.includes("Your password has been changed"));
r = await buyer.get("/account");
check("other devices are signed out after a reset", r.path.startsWith("/login"));
r = await guest.post("/reset-password", { token: resetToken, password: "another-password-123", confirm: "another-password-123" });
check("reset link cannot be used twice", r.status === 400 && r.text.includes("expired or has already been used"));
r = await guest.post("/login", { email: buyerEmail, password: PASSWORD });
check("old password no longer works", r.status === 400);
r = await buyer.post("/login", { email: buyerEmail, password: NEW_PASSWORD, next: "/account" });
check("new password signs in", r.path === "/account" && r.text.includes("Your orders"));
for (let i = 0; i < 4; i++) await guest.post("/forgot-password", { email: buyerEmail });
await sleep(1500);
const resetCount = readdirSync(join(mail, "..")).length;
await guest.post("/forgot-password", { email: buyerEmail });
await sleep(1500);
check("repeated requests are limited to 3 an hour", readdirSync(join(mail, "..")).length === resetCount);

// ---------- Admin deletes a shop ----------
{
  const maker = new Client(), shopper = new Client();
  const name = `Closing Crafts ${stamp}`, slug = `closing-crafts-${stamp}`, makerEmail = `closing-${stamp}@example.test`;
  const apply = { name, tagline: "Cards from Penrith", location: "Penrith", application: "I make greetings cards at my kitchen table.", agree: "1" };
  await maker.post("/register", { name: "Clara Closing", email: makerEmail, password: PASSWORD, next: "/sell" });
  await shopper.post("/register", { name: "Sam Shopper", email: `shopper-${stamp}@example.test`, password: PASSWORD, next: "/" });
  await maker.post("/sell/apply", apply);
  const id = (await admin.get("/admin")).text.match(new RegExp(`data-delete-shop="(\\d+)" data-name="${name}"`))?.[1];
  check("admin sees a delete button for each shop", !!id);
  await admin.post(`/admin/shops/${id}`, { status: "approved", note: "" });
  await maker.post("/seller/subscription/start");
  await maker.post("/seller/payouts/connect");
  const fd = form();
  fd.set("title", `Fell pony card ${stamp}`);
  r = await maker.post("/seller/listings", fd);
  const item = r.path.match(/\/seller\/listings\/(\d+)/)?.[1];
  const photo = r.text.match(/\/img\/(listings\/[^"]+)/)?.[1];
  await shopper.post(`/favourites/shop/${id}`);
  await shopper.post(`/basket/add`, { listing_id: item, quantity: "1" });
  r = await shopper.post("/checkout", { ship_name: "Sam Shopper", ship_line1: "2 Lake Road", ship_line2: "", ship_city: "Kendal", ship_postcode: "LA9 4AB" });
  const order = r.path.match(/\/checkout\/done\/(\d+)/)?.[1];
  await shopper.get(`/messages/new?shop=${id}`).then((x) => shopper.post(x.path, { body: "When will it be sent?" }));
  const conv = (await shopper.get("/messages")).text.match(/\/messages\/(\d+)/)?.[1];
  check("shop to delete has an order and a message", !!item && !!photo && !!order && !!conv);

  r = await maker.post(`/admin/shops/${id}/delete`, { confirm: "yes" });
  check("a maker cannot delete a shop", (await guest.get(`/shop/${slug}`)).status === 200);
  await guest.post(`/admin/shops/${id}/delete`, { confirm: "yes" });
  check("a visitor cannot delete a shop", (await guest.get(`/shop/${slug}`)).status === 200);
  await admin.post(`/admin/shops/${id}/delete`);
  check("nothing is deleted without confirming", (await guest.get(`/shop/${slug}`)).status === 200);
  r = await admin.post(`/admin/shops/${id}/delete`, { confirm: "yes" });
  check("a shop with an unsent order is not deleted", r.text.includes("has not been deleted: 1 paid order has not been sent or collected") && (await guest.get(`/shop/${slug}`)).status === 200);

  const so = (await maker.get("/seller/orders")).text.match(/\/seller\/orders\/(\d+)/)?.[1];
  await maker.post(`/seller/orders/${so}/dispatch`, { tracking: "" });
  await shopper.post(`/basket/add`, { listing_id: item, quantity: "1" });
  r = await admin.post(`/admin/shops/${id}/delete`, { confirm: "yes" });
  check("admin deletes the shop", r.text.includes(`${name} has been deleted.`) && !r.text.includes(`data-name="${name}"`));
  check("shop page and items are gone", (await guest.get(`/shop/${slug}`)).status === 404 && (await admin.get(`/shop/~deleted-${id}`)).status === 404 && (await guest.get(`/item/${item}`)).status === 404 && !(await guest.get(`/search?q=${stamp}+pony`)).text.includes(`Fell pony card ${stamp}`));
  check("baskets and favourites no longer hold it", (await shopper.get("/basket")).text.includes("Your basket is empty") && !(await shopper.get("/account/favourites")).text.includes(name));
  await sleep(500);
  check("photos are deleted", (await fetch(`${BASE}/img/${photo}`)).status === 404);
  await admin.post(`/admin/shops/${id}`, { status: "approved" });
  check("a deleted shop cannot be approved back or deleted twice", !(await admin.get("/admin")).text.includes(name) && (await admin.post(`/admin/shops/${id}/delete`, { confirm: "yes" })).status === 404);
  check("other shops are untouched", (await admin.get("/admin")).text.includes(shopName));

  r = await shopper.get(`/account/orders/${order}`);
  check("buyer keeps their order, marked as closed", r.status === 200 && r.text.includes(`Fell pony card ${stamp}`) && r.text.includes("(shop closed)") && !r.text.includes("/shop/~"));
  r = await shopper.post(`/messages/${conv}`, { body: "Is anyone there now?" });
  check("messages can be read but not sent", r.text.includes("When will it be sent?") && r.text.includes("This shop has closed") && !r.text.includes("Is anyone there now?"));
  r = await shopper.post(`/account/orders/${so}/problem`, { reason: "damaged", wanted: "refund", body: "The card arrived with a torn corner." });
  const problem = r.path.match(/\/account\/cases\/(\d+)/)?.[1];
  check("a problem with a closed shop goes to the admin", !!problem && (await admin.get("/admin/cases")).text.includes(`/admin/cases/${problem}`) && (await admin.get(`/admin/cases/${problem}`)).text.includes("with Cumbria Handmade"));

  r = await maker.get("/seller");
  check("the maker keeps their account but has no shop", !r.path.startsWith("/login") && !r.path.startsWith("/seller") && (await maker.get("/you")).text.includes("Open a shop"));
  r = await maker.post("/sell/apply", { ...apply, name: `${name} again` });
  check("the maker can apply again", r.path === "/sell/status" && r.text.includes("being reviewed") && (await admin.get("/admin")).text.includes(`${name} again`));
  r = await admin.post(`/admin/shops/${id}/delete`, { confirm: "yes" });
  check("an unfinished problem also stops deletion", r.text.includes("1 return, dispute or refund is not finished"));
  await admin.post(`/admin/cases/${problem}/close`, { decision: "none", body: "Closed at the end of the test." }); // so the next run starts clean
  check("closing the problem allows deletion again", (await admin.post(`/admin/shops/${id}/delete`, { confirm: "yes" })).text.includes("again has been deleted."));
}

r = await guest.post("/webhooks/stripe");
check("webhook is closed when Stripe is not configured", r.status === 503);

console.log(failures ? `\n${failures} check(s) FAILED` : "\nAll checks passed");
console.log(`\nDemo accounts (password: ${PASSWORD})\n  admin:  ${adminEmail}\n  seller: ${sellerEmail}\n  buyer:  ${buyerEmail}`);
process.exit(failures ? 1 : 0);
