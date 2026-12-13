// Makes the PNG icons for the installable web app and the Android app from public/logo-icon.svg.
// Run with: node scripts/make-app-icons.mjs
import sharp from "sharp";
import { mkdirSync, readFileSync } from "node:fs";

const svg = readFileSync("public/logo-icon.svg");
const CREAM = "#f7f5f2";

// Logo on a square background, the logo taking `scale` of the width (maskable icons need a safe zone).
async function icon(size, scale, background, out) {
  const inner = Math.round(size * scale);
  const logo = await sharp(svg, { density: 1200 }).resize(inner, inner).png().toBuffer();
  const base = sharp({ create: { width: size, height: size, channels: 4, background } });
  await base.composite([{ input: logo, gravity: "centre" }]).png().toFile(out);
}

mkdirSync("public/icons", { recursive: true });
await icon(192, 1, { r: 0, g: 0, b: 0, alpha: 0 }, "public/icons/icon-192.png");
await icon(512, 1, { r: 0, g: 0, b: 0, alpha: 0 }, "public/icons/icon-512.png");
await icon(512, 0.7, CREAM, "public/icons/maskable-512.png");
await icon(180, 0.82, CREAM, "public/icons/apple-touch-icon.png");

const res = "android/app/src/main/res";
const densities = { mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 };
for (const [name, k] of Object.entries(densities)) {
  mkdirSync(`${res}/mipmap-${name}`, { recursive: true });
  mkdirSync(`${res}/drawable-${name}`, { recursive: true });
  await icon(Math.round(48 * k), 0.92, { r: 0, g: 0, b: 0, alpha: 0 }, `${res}/mipmap-${name}/ic_launcher.png`);
  // Adaptive icon foreground: 108dp canvas, logo inside the 66dp safe zone.
  await icon(Math.round(108 * k), 0.6, { r: 0, g: 0, b: 0, alpha: 0 }, `${res}/mipmap-${name}/ic_launcher_foreground.png`);
  await icon(Math.round(200 * k), 1, { r: 0, g: 0, b: 0, alpha: 0 }, `${res}/drawable-${name}/splash.png`);
}
console.log("Icons written to public/icons and android/app/src/main/res");
