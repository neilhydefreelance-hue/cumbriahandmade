import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import type { MiddlewareHandler } from "hono";
import type { Ctx, Env, Shop, User, Vars } from "./util";
import { setFlash, takeFlash } from "./util";
import { shopDeleted } from "./shops";

const ITERATIONS = 100_000; // Workers' WebCrypto PBKDF2 ceiling
const SESSION_DAYS = 30;

const b64 = (buf: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(buf as ArrayBuffer)));
const unb64 = (s: string) => Uint8Array.from(atob(s), (ch) => ch.charCodeAt(0));
const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

async function pbkdf2(password: string, salt: Uint8Array, iterations: number) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  return crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256);
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return `pbkdf2$${ITERATIONS}$${b64(salt)}$${b64(await pbkdf2(password, salt, ITERATIONS))}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, iter, salt, hash] = stored.split("$");
  if (scheme !== "pbkdf2" || !iter || !salt || !hash) return false;
  const got = new Uint8Array(await pbkdf2(password, unb64(salt), parseInt(iter, 10)));
  const want = unb64(hash);
  if (got.length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < got.length; i++) diff |= got[i] ^ want[i];
  return diff === 0;
}

export async function sha256Hex(s: string) {
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
}

export function randomToken(bytes = 32) {
  return hex(crypto.getRandomValues(new Uint8Array(bytes)).buffer);
}

const isHttps = (c: Ctx) => new URL(c.req.url).protocol === "https:";

export async function createSession(c: Ctx, userId: number) {
  const token = randomToken();
  const expires = new Date(Date.now() + SESSION_DAYS * 86400_000);
  await c.env.DB.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
    .bind(await sha256Hex(token), userId, expires.toISOString())
    .run();
  setCookie(c, "sid", token, { path: "/", httpOnly: true, secure: isHttps(c), sameSite: "Lax", expires });
}

export async function destroySession(c: Ctx) {
  const token = getCookie(c, "sid");
  if (token) await c.env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256Hex(token)).run();
  deleteCookie(c, "sid", { path: "/" });
}

/** Ensure the visitor has a basket id (guests can fill a basket before signing in). */
export function ensureCart(c: Ctx): string {
  let id = c.get("cartId");
  if (!id) {
    id = randomToken(16);
    setCookie(c, "cart", id, { path: "/", httpOnly: true, secure: isHttps(c), sameSite: "Lax", maxAge: 60 * 86400 });
    c.set("cartId", id);
  }
  return id;
}

/** Loads the signed-in user, their shop, basket count and any flash message for every request. */
export const loadContext: MiddlewareHandler<{ Bindings: Env; Variables: Vars }> = async (c, next) => {
  let user: User | null = null;
  let shop: Shop | null = null;
  const token = getCookie(c, "sid");
  if (token) {
    user = await c.env.DB.prepare(
      `SELECT u.id, u.email, u.name, u.role, u.address_json FROM sessions se JOIN users u ON u.id = se.user_id
       WHERE se.token_hash = ? AND se.expires_at > ?`
    )
      .bind(await sha256Hex(token), new Date().toISOString())
      .first<User>();
    if (user) shop = await c.env.DB.prepare("SELECT * FROM shops WHERE user_id = ?").bind(user.id).first<Shop>();
    if (shop && shopDeleted(shop)) shop = null;
  }
  const cartId = getCookie(c, "cart") ?? null;
  let cartCount = 0;
  if (cartId && /^[a-f0-9]{32}$/.test(cartId)) {
    const row = await c.env.DB.prepare("SELECT COALESCE(SUM(quantity), 0) AS n FROM cart_items WHERE cart_id = ?").bind(cartId).first<{ n: number }>();
    cartCount = row?.n ?? 0;
  }
  c.set("user", user);
  c.set("shop", shop);
  c.set("cartId", cartId && /^[a-f0-9]{32}$/.test(cartId) ? cartId : null);
  c.set("cartCount", cartCount);
  c.set("flash", takeFlash(c));
  await next();
};

const loginRedirect = (c: Ctx) => {
  const url = new URL(c.req.url);
  return c.redirect("/login?next=" + encodeURIComponent(url.pathname + url.search));
};

export const requireUser: MiddlewareHandler<{ Bindings: Env; Variables: Vars }> = async (c, next) => {
  if (!c.get("user")) return loginRedirect(c);
  await next();
};

/** Seller area: must be signed in with an approved shop. */
export const requireShop: MiddlewareHandler<{ Bindings: Env; Variables: Vars }> = async (c, next) => {
  if (!c.get("user")) return loginRedirect(c);
  const shop = c.get("shop");
  if (!shop) return c.redirect("/sell");
  if (shop.status !== "approved") return c.redirect("/sell/status");
  await next();
};

export const requireAdmin: MiddlewareHandler<{ Bindings: Env; Variables: Vars }> = async (c, next) => {
  const user = c.get("user");
  if (!user) return loginRedirect(c);
  if (user.role !== "admin") {
    setFlash(c, "err", "That page is for site administrators.");
    return c.redirect("/");
  }
  await next();
};
