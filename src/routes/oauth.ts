import { Hono } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import type { Ctx, Env, Vars } from "../lib/util";
import { safeNext, setFlash } from "../lib/util";
import { createSession, randomToken } from "../lib/auth";

/**
 * Sign up and sign in with Google, Facebook or Apple (OAuth 2 authorisation-code flow).
 * Each provider is switched on only when its credentials are set as secrets; otherwise its button is hidden.
 * These routes sit before the CSRF and session middleware, because Apple sends its answer back as a
 * cross-site POST. They never render pages: every outcome is a redirect.
 */

const app = new Hono<{ Bindings: Env; Variables: Vars }>();

type Provider = "google" | "facebook" | "apple";
type Profile = { subject: string; email: string; verified: boolean; name: string };

const NAMES: Record<Provider, string> = { google: "Google", facebook: "Facebook", apple: "Apple" };

/** Providers switched off in wrangler.jsonc (SIGN_IN_OFF), even though their keys are still stored. */
const switchedOff = (env: Env, p: Provider) => (env.SIGN_IN_OFF ?? "").toLowerCase().split(/[s,]+/).includes(p);
const configured = (env: Env, p: Provider) =>
  switchedOff(env, p) ? false :
  p === "google" ? !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET) :
  p === "facebook" ? !!(env.FACEBOOK_APP_ID && env.FACEBOOK_APP_SECRET) :
  !!(env.APPLE_CLIENT_ID && env.APPLE_TEAM_ID && env.APPLE_KEY_ID && env.APPLE_PRIVATE_KEY);

/** The sign-in buttons to show: only providers that have been set up. */
export const socialProviders = (env: Env) => (Object.keys(NAMES) as Provider[]).filter((p) => configured(env, p)).map((p) => ({ key: p, name: NAMES[p] }));

const isProvider = (s: string): s is Provider => s in NAMES;
const callbackUrl = (c: Ctx, p: Provider) => `${new URL(c.req.url).origin}/auth/${p}/callback`;
const b64url = (data: ArrayBuffer | Uint8Array | string) => {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data as ArrayBuffer);
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const unb64url = (s: string) => atob(s.replace(/-/g, "+").replace(/_/g, "/"));

async function postForm(url: string, params: Record<string, string>) {
  const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" }, body: new URLSearchParams(params) });
  const j: any = await r.json().catch(() => null);
  if (!r.ok || !j) throw new Error(`token request failed (${r.status}) ${j?.error ?? ""}`);
  return j;
}
async function getJson(url: string, token?: string) {
  const r = await fetch(url, { headers: { Accept: "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) } });
  const j: any = await r.json().catch(() => null);
  if (!r.ok || !j) throw new Error(`profile request failed (${r.status})`);
  return j;
}

/** Apple wants a short-lived token signed with the key from the developer account instead of a fixed secret. */
async function appleClientSecret(env: Env): Promise<string> {
  const pem = env.APPLE_PRIVATE_KEY!.replace(/\\n/g, "\n").replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, "");
  const key = await crypto.subtle.importKey("pkcs8", Uint8Array.from(atob(pem), (ch) => ch.charCodeAt(0)), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: "ES256", kid: env.APPLE_KEY_ID }));
  const body = b64url(JSON.stringify({ iss: env.APPLE_TEAM_ID, iat: now, exp: now + 300, aud: "https://appleid.apple.com", sub: env.APPLE_CLIENT_ID }));
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${b64url(sig)}`;
}

// ---------- Step 1: send the visitor to the provider ----------

app.get("/auth/:provider", (c) => {
  const p = c.req.param("provider");
  if (!isProvider(p) || !configured(c.env, p)) return c.notFound();
  const next = safeNext(c.req.query("next"));
  const state = randomToken(16);
  const nonce = randomToken(16);
  const https = new URL(c.req.url).protocol === "https:";
  // Remembered in a short-lived cookie and checked when the provider sends the visitor back.
  // Apple answers with a cross-site POST, which only carries cookies marked SameSite=None.
  setCookie(c, "oauth", JSON.stringify({ p, state, nonce, next }), { path: "/auth", httpOnly: true, secure: https, sameSite: p === "apple" && https ? "None" : "Lax", maxAge: 600 });
  const redirect_uri = callbackUrl(c, p);
  const url =
    p === "google" ? "https://accounts.google.com/o/oauth2/v2/auth?" + new URLSearchParams({ client_id: c.env.GOOGLE_CLIENT_ID!, redirect_uri, response_type: "code", scope: "openid email profile", state, nonce, prompt: "select_account" }) :
    p === "facebook" ? "https://www.facebook.com/dialog/oauth?" + new URLSearchParams({ client_id: c.env.FACEBOOK_APP_ID!, redirect_uri, response_type: "code", scope: "email,public_profile", state }) :
    "https://appleid.apple.com/auth/authorize?" + new URLSearchParams({ client_id: c.env.APPLE_CLIENT_ID!, redirect_uri, response_type: "code", response_mode: "form_post", scope: "name email", state, nonce });
  return c.redirect(url);
});

// ---------- Step 2: the provider sends them back ----------

async function fetchProfile(c: Ctx, p: Provider, code: string, nonce: string, appleUser?: string): Promise<Profile> {
  const redirect_uri = callbackUrl(c, p);
  if (p === "google") {
    const t = await postForm("https://oauth2.googleapis.com/token", { code, client_id: c.env.GOOGLE_CLIENT_ID!, client_secret: c.env.GOOGLE_CLIENT_SECRET!, redirect_uri, grant_type: "authorization_code" });
    const u = await getJson("https://openidconnect.googleapis.com/v1/userinfo", t.access_token);
    return { subject: String(u.sub ?? ""), email: String(u.email ?? ""), verified: u.email_verified === true || u.email_verified === "true", name: String(u.name ?? "") };
  }
  if (p === "facebook") {
    const t = await getJson("https://graph.facebook.com/oauth/access_token?" + new URLSearchParams({ code, client_id: c.env.FACEBOOK_APP_ID!, client_secret: c.env.FACEBOOK_APP_SECRET!, redirect_uri }));
    const u = await getJson("https://graph.facebook.com/me?fields=id,name,email", t.access_token);
    // Facebook only passes on an email address its owner has confirmed.
    return { subject: String(u.id ?? ""), email: String(u.email ?? ""), verified: !!u.email, name: String(u.name ?? "") };
  }
  const t = await postForm("https://appleid.apple.com/auth/token", { code, client_id: c.env.APPLE_CLIENT_ID!, client_secret: await appleClientSecret(c.env), redirect_uri, grant_type: "authorization_code" });
  // The identity token comes straight from Apple over HTTPS in exchange for our secret, so its contents can be trusted as received.
  const claims = JSON.parse(unb64url(String(t.id_token ?? "").split(".")[1] ?? "") || "{}");
  if (claims.iss !== "https://appleid.apple.com" || claims.aud !== c.env.APPLE_CLIENT_ID || claims.nonce !== nonce) throw new Error("apple identity token did not match");
  let name = "";
  try {
    // Apple gives the name once only, the first time someone signs in.
    const n = JSON.parse(appleUser || "{}")?.name;
    name = [n?.firstName, n?.lastName].filter((x) => typeof x === "string" && x).join(" ");
  } catch {}
  return { subject: String(claims.sub ?? ""), email: String(claims.email ?? ""), verified: claims.email_verified === true || claims.email_verified === "true", name };
}

async function finish(c: Ctx, p: Provider, input: { code?: string; state?: string; error?: string; user?: string }) {
  let saved: { p?: string; state?: string; nonce?: string; next?: string } = {};
  try { saved = JSON.parse(getCookie(c, "oauth") ?? "{}"); } catch {}
  deleteCookie(c, "oauth", { path: "/auth" });
  const next = safeNext(saved.next);
  const fail = (msg: string) => { setFlash(c, "err", msg); return c.redirect("/login?next=" + encodeURIComponent(next), 303); };
  if (!configured(c.env, p)) return c.notFound();
  if (input.error) return fail(`You were not signed in with ${NAMES[p]}. Please try again, or sign in another way.`);
  if (!input.code || !input.state || saved.p !== p || !saved.state || input.state !== saved.state) return fail(`Signing in with ${NAMES[p]} did not complete. Please try again.`);

  let profile: Profile;
  try {
    profile = await fetchProfile(c, p, input.code, saved.nonce ?? "", input.user);
  } catch (e) {
    console.error("social sign-in failed", p, e);
    return fail(`We could not sign you in with ${NAMES[p]} just now. Please try again, or sign in another way.`);
  }
  if (!profile.subject) return fail(`We could not sign you in with ${NAMES[p]} just now. Please try again.`);

  const db = c.env.DB;
  const known = await db.prepare("SELECT user_id FROM user_identities WHERE provider = ? AND subject = ?").bind(p, profile.subject).first<{ user_id: number }>();
  let userId = known?.user_id;
  if (!userId) {
    const email = profile.email.trim().toLowerCase().slice(0, 200);
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return fail(`${NAMES[p]} did not share an email address with us, which we need for your orders. Please allow it, or create an account with your email instead.`);
    const existing = await db.prepare("SELECT id FROM users WHERE email = ?").bind(email).first<{ id: number }>();
    if (existing) {
      // Joining an existing account is only safe when the provider vouches that the email is really theirs.
      if (!profile.verified) return fail("An account with that email address already exists. Please sign in with your password.");
      userId = existing.id;
    } else {
      const name = (profile.name.trim() || email.split("@")[0]).slice(0, 80);
      const role = profile.verified && c.env.ADMIN_EMAIL && email === c.env.ADMIN_EMAIL.toLowerCase() ? "admin" : "buyer";
      try {
        // No password: the account is opened with the provider. One can be added later with "Forgotten your password?".
        const res = await db.prepare("INSERT INTO users (email, password_hash, name, role) VALUES (?, '', ?, ?)").bind(email, name, role).run();
        userId = res.meta.last_row_id as number;
        setFlash(c, "ok", `Welcome to ${c.env.SITE_NAME}, ${name.split(" ")[0]}.`);
      } catch (e) {
        console.error("social sign-up failed", e);
        return fail("We could not create your account. Please try again.");
      }
    }
    await db.prepare("INSERT OR IGNORE INTO user_identities (provider, subject, user_id) VALUES (?, ?, ?)").bind(p, profile.subject, userId).run();
  }
  await createSession(c, userId);
  return c.redirect(next, 303);
}

app.get("/auth/:provider/callback", (c) => {
  const p = c.req.param("provider");
  if (!isProvider(p) || p === "apple") return c.notFound();
  return finish(c, p, { code: c.req.query("code"), state: c.req.query("state"), error: c.req.query("error") });
});

app.post("/auth/apple/callback", async (c) => {
  const f = await c.req.parseBody();
  const s = (v: unknown) => (typeof v === "string" ? v : undefined);
  return finish(c, "apple", { code: s(f.code), state: s(f.state), error: s(f.error), user: s(f.user) });
});

export default app;
