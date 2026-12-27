import { Hono } from "hono";
import type { Env, Vars } from "../lib/util";
import { unreadCount } from "../lib/orders";
import { page } from "../views/layout";

const app = new Hono<{ Bindings: Env; Variables: Vars }>();

type Item = [href: string, label: string, count?: number];

const Menu = ({ title, items }: { title: string; items: Item[] }) => (
  <section class="menu">
    <h2>{title}</h2>
    <div class="menu-list">
      {items.map(([href, label, count]) => (
        <a href={href}>
          <span>{label}</span>
          {!!count && <span class="badge">{count}</span>}
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5l7 7-7 7" /></svg>
        </a>
      ))}
    </div>
  </section>
);

// The You tab: everything that is not shopping (account, orders, messages, the seller's shop, admin, help) as one menu.
app.get("/you", async (c) => {
  const user = c.get("user");
  const shop = c.get("shop");
  const db = c.env.DB;

  const discover: Item[] = [
    ["/events", "Craft fairs & events"],
    ["/shops", "Our makers"],
  ];
  const help: Item[] = [
    ["/help/buying", "Delivery & returns"],
    ["/help/selling", "Seller guide & fees"],
    ["/help/how-to", "How to videos"],
    ["/help/about", "About us & contact"],
    ["/help/terms", "Terms"],
    ["/help/privacy", "Privacy"],
  ];

  if (!user) {
    return page(
      c,
      "You",
      <>
        <section class="you-head">
          <h1>Welcome</h1>
          <p>Sign in to see your orders, favourites and messages, or to run your shop.</p>
          <div class="actions">
            <a class="btn" href="/login">Sign in</a>
            <a class="btn ghost" href="/register">Create an account</a>
          </div>
        </section>
        <Menu title="Sell on Cumbria Handmade" items={[["/sell", "Open a shop"]]} />
        <Menu title="Discover" items={discover} />
        <Menu title="Help" items={help} />
      </>
    );
  }

  const [unread, buyerCases, sellerCases, reviewsWaiting] = await Promise.all([
    unreadCount(c),
    db.prepare("SELECT COUNT(*) AS n FROM cases WHERE buyer_id = ? AND status != 'closed' AND waiting_on = 'buyer'").bind(user.id).first<{ n: number }>(),
    shop?.status === "approved"
      ? db.prepare("SELECT COUNT(*) AS n FROM cases WHERE shop_id = ? AND status != 'closed' AND waiting_on = 'seller'").bind(shop.id).first<{ n: number }>()
      : null,
    shop?.status === "approved" ? db.prepare("SELECT COUNT(*) AS n FROM reviews WHERE shop_id = ? AND reply IS NULL").bind(shop.id).first<{ n: number }>() : null,
  ]);

  const shopItems: Item[] =
    shop?.status === "approved"
      ? [
          ["/seller", "Dashboard"],
          ["/seller/listings", "Listings"],
          ["/seller/orders", "Orders to send"],
          ["/seller/reviews", "Reviews", reviewsWaiting?.n],
          ["/seller/cases", "Returns & disputes", sellerCases?.n],
          ["/seller/discounts", "Discount codes"],
          ["/seller/events", "Your events"],
          ["/seller/design", "Shop design"],
          ["/seller/membership", "Membership"],
          ["/seller/settings", "Shop settings"],
          [`/shop/${shop.slug}`, "View your shop page"],
        ]
      : shop
        ? [["/sell/status", "Your shop application"]]
        : [["/sell", "Open a shop"]];

  return page(
    c,
    "You",
    <>
      <section class="you-head">
        <h1>Hello, {user.name.split(" ")[0]}</h1>
        <p class="muted">{user.email}</p>
      </section>
      <Menu
        title="Your account"
        items={[
          ["/account", "Orders"],
          ["/messages", "Messages", unread],
          ["/account/cases", "Returns & problems", buyerCases?.n],
          ["/account/stalls", "Stall bookings"],
          ["/account/favourites", "Favourites"],
          ["/account/profile", "Profile & password"],
        ]}
      />
      <Menu title={shop?.status === "approved" ? shop.name : "Sell on Cumbria Handmade"} items={shopItems} />
      {user.role === "admin" && (
        <Menu
          title="Site admin"
          items={[
            ["/admin", "Shops"],
            ["/admin/listings", "Listings"],
            ["/admin/orders", "Orders"],
            ["/admin/cases", "Returns & disputes"],
            ["/admin/events", "Events"],
            ["/admin/users", "Users"],
          ]}
        />
      )}
      <Menu title="Discover" items={discover} />
      <Menu title="Help" items={help} />
      <form method="post" action="/logout" class="you-signout">
        <button class="btn ghost block">Sign out</button>
      </form>
    </>
  );
});

export default app;
