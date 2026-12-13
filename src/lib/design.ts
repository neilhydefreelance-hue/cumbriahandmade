import type { Shop } from "./util";

/** Looks a seller can choose for their shop page. Each maps to a `.shop-style-<key>` block in styles.css. */
export const SHOP_STYLES = {
  classic: { name: "Classic", blurb: "Serif headings and soft corners. Calm and traditional." },
  modern: { name: "Modern", blurb: "Clean sans-serif, square edges, bold headings." },
  rustic: { name: "Rustic", blurb: "Hand-lettered headings and bold, simple borders." },
  playful: { name: "Playful", blurb: "Rounded shapes and a friendly, chunky feel." },
} as const;
export type ShopStyle = keyof typeof SHOP_STYLES;

export const DESIGN_DEFAULTS = { style: "classic" as ShopStyle, accent: "#7b5a8e", bg: "#f7f5f2", text: "#23272a" };

/** Shop banner: shown 4 times as wide as it is tall. */
export const BANNER = { width: 1600, height: 400, minWidth: 1200, minHeight: 300, maxBytes: 5 * 1024 * 1024 };

/** Read an image's pixel size from its header (PNG, JPEG or WebP). Returns null if it cannot be worked out. */
export function imageSize(b: Uint8Array): { width: number; height: number } | null {
  const u16 = (i: number) => (b[i] << 8) | b[i + 1];
  const u32 = (i: number) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
  const le16 = (i: number) => b[i] | (b[i + 1] << 8);
  const le24 = (i: number) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16);
  if (b.length < 30) return null;
  if (b[0] === 0x89 && b[1] === 0x50) return { width: u32(16), height: u32(20) }; // PNG: IHDR
  if (b[0] === 0xff && b[1] === 0xd8) {
    // JPEG: walk the segments to the start-of-frame marker.
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      const m = b[i + 1];
      if (m === 0xff) { i++; continue; }
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { width: u16(i + 7), height: u16(i + 5) };
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
      i += 2 + u16(i + 2);
    }
    return null;
  }
  if (b[0] === 0x52 && b[8] === 0x57) {
    // WebP: three kinds of first chunk.
    const kind = String.fromCharCode(b[12], b[13], b[14], b[15]);
    if (kind === "VP8X") return { width: le24(24) + 1, height: le24(27) + 1 };
    if (kind === "VP8 ") return { width: le16(26) & 0x3fff, height: le16(28) & 0x3fff };
    if (kind === "VP8L") { const n = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24); return { width: (n & 0x3fff) + 1, height: ((n >> 14) & 0x3fff) + 1 }; }
  }
  return null;
}

export const isHex = (s: unknown): s is string => typeof s === "string" && /^#[0-9a-fA-F]{6}$/.test(s);

function luminance(hex: string): number {
  const ch = [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
}

/** WCAG contrast ratio between two #rrggbb colours (1 = identical, 21 = black on white). */
export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

export type ShopTheme = { style: ShopStyle; accent: string; bg: string; text: string; onAccent: string; cssVars: string };

/** Resolve a shop's saved design, falling back to the site defaults. Colours are validated hex, so safe to place in a style attribute. */
export function shopTheme(shop: Pick<Shop, "design_style" | "accent_color" | "bg_color" | "text_color">): ShopTheme {
  const style = shop.design_style && shop.design_style in SHOP_STYLES ? (shop.design_style as ShopStyle) : DESIGN_DEFAULTS.style;
  const accent = isHex(shop.accent_color) ? shop.accent_color.toLowerCase() : DESIGN_DEFAULTS.accent;
  const bg = isHex(shop.bg_color) ? shop.bg_color.toLowerCase() : DESIGN_DEFAULTS.bg;
  const text = isHex(shop.text_color) ? shop.text_color.toLowerCase() : DESIGN_DEFAULTS.text;
  const onAccent = contrast(accent, "#ffffff") >= contrast(accent, "#111111") ? "#ffffff" : "#111111";
  return { style, accent, bg, text, onAccent, cssVars: `--s-accent:${accent};--s-bg:${bg};--s-text:${text};--s-on-accent:${onAccent}` };
}
