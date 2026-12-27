import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { csrf } from "hono/csrf";
import { secureHeaders } from "hono/secure-headers";
import type { Env, Vars } from "./lib/util";
import { loadContext } from "./lib/auth";
import { page } from "./views/layout";
import webhooks from "./routes/webhooks";
import publicRoutes from "./routes/public";
import auth from "./routes/auth";
import cart from "./routes/cart";
import account from "./routes/account";
import seller from "./routes/seller";
import admin from "./routes/admin";
import design from "./routes/design";
import membership from "./routes/membership";
import appearances from "./routes/appearances";
import cases from "./routes/cases";
import events from "./routes/events";
import oauth from "./routes/oauth";
import you from "./routes/you";
import howto from "./routes/howto";

const app = new Hono<{ Bindings: Env; Variables: Vars }>();

app.use(
  secureHeaders({
    contentSecurityPolicy: {
      defaultSrc: ["'self'"],
      imgSrc: ["'self'", "data:"],
      mediaSrc: ["'self'"],
      styleSrc: ["'self'"],
      scriptSrc: ["'self'"],
      scriptSrcAttr: ["'unsafe-inline'"], // small inline onchange handlers on sort/quantity selects
      styleSrcAttr: ["'unsafe-inline'"], // per-shop colour variables on the shop page (validated hex values only)
      formAction: ["'self'", "https://checkout.stripe.com", "https://connect.stripe.com", "https://billing.stripe.com"],
      frameAncestors: ["'none'"],
    },
  })
);

// Proves to Android that the Cumbria Handmade app belongs to this site, so it opens full screen without an address bar.
app.get("/.well-known/assetlinks.json", (c) => {
  const fingerprints = (c.env.ANDROID_CERT_SHA256 ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return c.json(
    fingerprints.length
      ? [{
          relation: ["delegate_permission/common.handle_all_urls"],
          target: { namespace: "android_app", package_name: "uk.co.cumbriahandmade.app", sha256_cert_fingerprints: fingerprints },
        }]
      : []
  );
});

// Webhooks are authenticated by signature, not cookies, so they sit before CSRF and session loading.
app.route("/", webhooks);
// Social sign-in: Apple replies with a cross-site POST, which the CSRF check would refuse. A one-time state value guards it instead.
app.route("/", oauth);

app.use(csrf());
app.use(loadContext);

app.route("/", howto); // before the other help pages
app.route("/", publicRoutes);
app.route("/", you);
app.route("/", auth);
app.route("/", cart);
app.route("/", account);
app.route("/", design);
app.route("/", membership);
app.route("/", appearances);
app.route("/", cases);
app.route("/", events);
app.route("/", seller);
app.route("/", admin);

app.notFound((c) =>
  page(c as any, "Page not found", <div class="narrow center"><h1>Page not found</h1><p>Sorry, we could not find that page.</p><a class="btn" href="/">Back to the home page</a></div>, { status: 404 })
);

app.onError((err, c) => {
  if (err instanceof HTTPException) return err.getResponse();
  console.error(err);
  return c.html("<h1>Something went wrong</h1><p>Please go back and try again.</p>", 500);
});

export default app;
