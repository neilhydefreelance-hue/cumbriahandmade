import type { Context } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";

export type Env = {
  DB: D1Database;
  IMAGES: R2Bucket;
  ASSETS: Fetcher;
  EMAIL?: SendEmail;
  MAIL_FROM: string;
  SITE_NAME: string;
  SHOP_FEE_PENCE: string;
  TRIAL_DAYS: string;
  DEMO_PAYMENTS?: string;
  ADMIN_EMAIL?: string;
  /** Public address for privacy and data requests, shown on the privacy page. */
  CONTACT_EMAIL?: string;
  /** Legal name and postal address of the business, shown on the privacy page. */
  BUSINESS_NAME?: string;
  BUSINESS_ADDRESS?: string;
  /** Sign in with Google / Facebook / Apple. Each is offered only when its values are set (as secrets). */
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** Comma-separated sign-in providers to switch off without deleting their keys, e.g. "facebook". */
  SIGN_IN_OFF?: string;
  /** SHA-256 fingerprints of the Android app's signing keys, comma-separated, for /.well-known/assetlinks.json. */
  ANDROID_CERT_SHA256?: string;
  FACEBOOK_APP_ID?: string;
  FACEBOOK_APP_SECRET?: string;
  APPLE_CLIENT_ID?: string; // the Services ID
  APPLE_TEAM_ID?: string;
  APPLE_KEY_ID?: string;
  APPLE_PRIVATE_KEY?: string; // contents of the .p8 key file
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  /** Stripe signs events from connected (seller) accounts with a separate secret. */
  STRIPE_CONNECT_WEBHOOK_SECRET?: string;
};

export type User = { id: number; email: string; name: string; role: "buyer" | "admin"; address_json: string | null };

export type Shop = {
  id: number;
  user_id: number;
  name: string;
  slug: string;
  tagline: string;
  description: string;
  location: string;
  application: string;
  status: "pending" | "approved" | "rejected" | "suspended";
  admin_note: string;
  subscription_status: string;
  /** 1 when buyers may collect their order in person instead of having it posted. */
  collection_enabled: number;
  /** Where and when to collect, written by the seller. */
  collection_info: string;
  /** Membership plan key, see lib/plans.ts. */
  plan: string;
  trial_ends_at: string | null;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  stripe_account_id: string | null;
  payouts_ready: number;
  created_at: string;
  logo_key: string | null;
  design_style: string;
  accent_color: string | null;
  bg_color: string | null;
  text_color: string | null;
  maker_name: string;
  maker_bio: string;
  maker_photo_key: string | null;
  banner_key: string | null;
  contact_email: string;
  social_json: string;
  dispatch_days: number | null;
  delivery_info: string;
};

export type Vars = { user: User | null; shop: Shop | null; cartId: string | null; cartCount: number; flash: Flash | null };
export type Ctx = Context<{ Bindings: Env; Variables: Vars }>;
export type Flash = { kind: "ok" | "err"; text: string };

export const gbp = (pence: number) => "£" + (pence / 100).toFixed(2);

/** Parse a user-typed price such as "12.50" into pence; null when invalid. */
export function toPence(input: unknown): number | null {
  const s = String(input ?? "").trim().replace(/^£/, "");
  if (!/^\d{1,6}(\.\d{1,2})?$/.test(s)) return null;
  return Math.round(parseFloat(s) * 100);
}

export function slugify(s: string): string {
  return s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "shop";
}

export const str = (v: unknown, max = 5000) => (typeof v === "string" ? v.trim().slice(0, max) : "");
export const int = (v: unknown) => {
  const n = parseInt(String(v ?? ""), 10);
  return Number.isFinite(n) ? n : NaN;
};

export const demoMode = (env: Env) => env.DEMO_PAYMENTS === "true" && !env.STRIPE_SECRET_KEY;
export const stripeReady = (env: Env) => !!env.STRIPE_SECRET_KEY;

/** A shop's listings are visible to buyers only when all three conditions hold. */
export const SHOP_LIVE_SQL = `s.status = 'approved' AND s.subscription_status IN ('trialing','active') AND s.payouts_ready = 1`;
export const shopIsLive = (s: Shop) =>
  s.status === "approved" && ["trialing", "active"].includes(s.subscription_status) && s.payouts_ready === 1;

export function setFlash(c: Ctx, kind: Flash["kind"], text: string) {
  setCookie(c, "flash", encodeURIComponent(JSON.stringify({ kind, text })), { path: "/", httpOnly: true, sameSite: "Lax", maxAge: 60 });
}

export function takeFlash(c: Ctx): Flash | null {
  const raw = getCookie(c, "flash");
  if (!raw) return null;
  deleteCookie(c, "flash", { path: "/" });
  try {
    const f = JSON.parse(decodeURIComponent(raw));
    if ((f.kind === "ok" || f.kind === "err") && typeof f.text === "string") return f;
  } catch {}
  return null;
}

/** Only allow redirects back to paths on this site. */
export function safeNext(next: unknown, fallback = "/"): string {
  const s = typeof next === "string" ? next : "";
  return s.startsWith("/") && !s.startsWith("//") && !s.includes("\\") ? s : fallback;
}

export const orderNo = (id: number) => "CH-" + String(id).padStart(6, "0");

export function fmtDate(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso.includes("T") ? iso : iso.replace(" ", "T") + "Z");
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Europe/London" });
}
