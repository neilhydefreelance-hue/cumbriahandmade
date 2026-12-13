/** Social media links on a shop front, and tags on listings. */

type Platform = { key: string; name: string; hosts: string[]; handle?: (h: string) => string; placeholder: string };

export const SOCIAL_PLATFORMS: Platform[] = [
  { key: "facebook", name: "Facebook", hosts: ["facebook.com", "fb.com"], handle: (h) => `https://www.facebook.com/${h}`, placeholder: "facebook.com/yourshop" },
  { key: "instagram", name: "Instagram", hosts: ["instagram.com"], handle: (h) => `https://www.instagram.com/${h}`, placeholder: "@yourshop" },
  { key: "tiktok", name: "TikTok", hosts: ["tiktok.com"], handle: (h) => `https://www.tiktok.com/@${h}`, placeholder: "@yourshop" },
  { key: "pinterest", name: "Pinterest", hosts: ["pinterest.com", "pinterest.co.uk"], handle: (h) => `https://www.pinterest.co.uk/${h}`, placeholder: "pinterest.co.uk/yourshop" },
  { key: "youtube", name: "YouTube", hosts: ["youtube.com", "youtu.be"], handle: (h) => `https://www.youtube.com/@${h}`, placeholder: "@yourshop" },
  { key: "x", name: "X (Twitter)", hosts: ["x.com", "twitter.com"], handle: (h) => `https://x.com/${h}`, placeholder: "@yourshop" },
  { key: "website", name: "Your own website", hosts: [], placeholder: "www.yourshop.co.uk" },
];

/**
 * Turn what a seller typed (a full link, or just their @name) into a safe https link for that platform.
 * Returns "" for nothing entered and null when it is not a link to that platform.
 */
export function socialUrl(p: Platform, raw: string): string | null {
  const s = raw.trim();
  if (!s) return "";
  if (p.handle && /^@?[A-Za-z0-9._-]{1,60}$/.test(s) && !p.hosts.some((h) => s.toLowerCase().includes(h))) return p.handle(s.replace(/^@/, ""));
  let u: URL;
  try {
    u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  const host = u.hostname.toLowerCase();
  if (!host.includes(".") || u.username || u.password) return null;
  if (p.hosts.length && !p.hosts.some((h) => host === h || host.endsWith("." + h))) return null;
  u.protocol = "https:";
  return u.toString().slice(0, 300);
}

/** The links a shop has saved, in display order, re-checked on the way out. */
export function shopSocials(json: string | null | undefined): { key: string; name: string; url: string }[] {
  let saved: Record<string, unknown> = {};
  try {
    saved = JSON.parse(json || "{}") ?? {};
  } catch {}
  const out: { key: string; name: string; url: string }[] = [];
  for (const p of SOCIAL_PLATFORMS) {
    const url = typeof saved[p.key] === "string" ? socialUrl(p, saved[p.key] as string) : "";
    if (url) out.push({ key: p.key, name: p.key === "website" ? "Website" : p.name, url });
  }
  return out;
}

export const MAX_TAGS = 10;
export const MAX_TAG_LENGTH = 30;

/** Tags as typed ("Wool, hand-dyed, #Blue") to a clean list: lower case, no duplicates. */
export function cleanTags(raw: string): string[] {
  const seen = new Set<string>();
  for (const part of raw.split(/[,\n;]/)) {
    const t = part.trim().replace(/^#+/, "").replace(/[<>"%_\\]/g, "").replace(/\s+/g, " ").trim().toLowerCase().slice(0, MAX_TAG_LENGTH).trim();
    if (t) seen.add(t);
  }
  return [...seen];
}

/** Stored with a comma either side of every tag (",wool,blue,") so one tag can be matched exactly. */
export const storeTags = (tags: string[]) => (tags.length ? `,${tags.join(",")},` : "");
export const listTags = (stored: string | null | undefined) => (stored ?? "").split(",").map((t) => t.trim()).filter(Boolean);
