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

// Admin suspension hides the shop
await admin.post(`/admin/shops/${shopId}`, { status: "suspended", note: "" });
r = await guest.get(`/item/${listingId}`);
check("suspending a shop hides its items", r.status === 404);
await admin.post(`/admin/shops/${shopId}`, { status: "approved", note: "" });
r = await guest.get(`/item/${listingId}`);
check("reinstating a shop restores its items", r.status === 200);

r = await guest.post("/webhooks/stripe");
check("webhook is closed when Stripe is not configured", r.status === 503);

console.log(failures ? `\n${failures} check(s) FAILED` : "\nAll checks passed");
console.log(`\nDemo accounts (password: ${PASSWORD})\n  admin:  ${adminEmail}\n  seller: ${sellerEmail}\n  buyer:  ${buyerEmail}`);
process.exit(failures ? 1 : 0);
