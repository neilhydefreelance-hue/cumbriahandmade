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
