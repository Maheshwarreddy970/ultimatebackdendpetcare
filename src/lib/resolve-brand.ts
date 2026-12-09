import sharp from "sharp";

/**
 * Decides which logo + brand color a website gets.
 *
 *   0. A logo that /api/extract-logo already made (logoUrl + primary/secondary/tertiary on the
 *      lead / sheet row, hosted on Cloudinary): used as-is.
 *   1. Otherwise look for a real LOGO, in this order:
 *        Facebook profile picture -> Facebook cover photo -> Instagram profile picture
 *      "Logo" = the image has one consistent background color and flat artwork on it.
 *      The background is removed (transparent) and the logo is used as-is.
 *   2. No logo anywhere (profile pictures are people / dog photos):
 *        use the Facebook profile picture (else Instagram) with ROUNDED corners.
 *   3. No usable picture at all: /dummylogo.png + the default palette.
 *
 * The result is a small WebP data URI, so it never expires (Facebook/Instagram CDN links do).
 */

export type BrandResult = {
  logoSrc: string;
  kind: "logo" | "photo" | "dummy";
  source: "extract-logo" | "facebook-profile" | "facebook-cover" | "instagram-profile" | null;
  primary: string;
  darkSurface: string | null; // null = keep the template's default dark color
};

type Rgb = [number, number, number];
type Source = Exclude<NonNullable<BrandResult["source"]>, "extract-logo">;

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
export const DUMMY_LOGO = "/dummylogo.png";
const DUMMY_PRIMARY = "#FDD459";
const DUMMY_DARK = "#462518";

// EDIT THESE to match your Firestore field names.
// Matching ignores case, spaces, "_" and "-" (so "Facebook Profile Pic" == "facebookprofilepic").
const FIELDS = {
  fbProfile: [
    "facebookprofilepictureurl", "facebookprofilepicture", "facebookprofilepic",
    "facebookprofilephoto", "facebookprofileimage", "fbprofilepic",
    "profilepictureurl", "profilepicture"
  ],
  fbCover: [
    "facebookcoverphotourl", "facebookcoverphoto", "facebookcoverimage",
    "facebookcover", "fbcover", "coverphotourl", "coverphoto"
  ],
  igProfile: [
    "instagramprofilepicurlhd", "instagramprofilepicurl", "instagramprofilepicture",
    "instagramprofilepic", "instagramprofileimage", "igprofilepic",
    "profilepicurlhd", "profilepicurl"
  ]
};

// Tunables
const BOX = 400;            // longest side (px) of a saved logo
const PHOTO_SIZE = 320;     // size (px) of a rounded profile photo
const CORNER_RATIO = 0.25;  // corner radius of rounded images; 0.5 = full circle
const BG_TOLERANCE = 34;    // max RGB distance still counted as "the background"
const BORDER_MATCH = 0.9;   // share of border pixels that must be background for a "consistent background"
const FLAT_SHARE = 0.7;     // share of artwork pixels covered by its 8 most common colors for "logo-like"

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
const dist = (r: number, g: number, b: number, c: Rgb) => Math.hypot(r - c[0], g - c[1], b - c[2]);
const toDataUri = (buf: Buffer) => `data:image/webp;base64,${buf.toString("base64")}`;
const colorKey = (r: number, g: number, b: number) => ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);

function lum(r: number, g: number, b: number) {
  const [rs, gs, bs] = [r, g, b].map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * rs + 0.7152 * gs + 0.0722 * bs;
}

const contrastOnWhite = ([r, g, b]: number[]) => 1.05 / (lum(r, g, b) + 0.05);

function rgbToHex(rgb: number[]) {
  return "#" + rgb
    .map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
}

// Rejects near-white, near-black and gray colors
function isBrandColor([r, g, b]: number[]) {
  const mx = Math.max(r, g, b);
  const mn = Math.min(r, g, b);
  const l = (mx + mn) / 510;
  const d = (mx - mn) / 255;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  return l > 0.1 && l < 0.92 && s >= 0.14;
}

// First usable color, darkened until it has >= 4.5:1 contrast on white
function pickBrandColor(candidates: Rgb[]): string | null {
  for (const c of candidates) {
    if (!isBrandColor(c)) continue;
    let rgb = c;
    for (let i = 0; i < 25 && contrastOnWhite(rgb) < 4.5; i++) {
      rgb = rgb.map((v) => v * 0.93) as Rgb;
    }
    return rgbToHex(rgb);
  }
  return null;
}

function hexToRgb(value: unknown): Rgb | null {
  const m = String(value ?? "").trim().replace(/^#/, "").match(/^([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (!m) return null;
  const h = m[1].length === 3 ? m[1].split("").map((x) => x + x).join("") : m[1];
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)) as Rgb;
}

// A logo URL / path / data URI that is usable as an <img src>
const savedLogo = (v: unknown) =>
  typeof v === "string" && /^(https?:\/\/|\/|data:image\/)/i.test(v.trim()) ? v.trim() : null;

function asUrl(v: unknown): string | null {
  if (typeof v === "string") {
    const s = v.trim();
    return /^https?:\/\//i.test(s) ? s : null;
  }
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return asUrl(o.url ?? o.uri ?? o.src);
  }
  return null;
}

function pickUrl(data: Record<string, any>, keys: string[]): string | null {
  const byKey = new Map<string, unknown>();
  for (const [k, v] of Object.entries(data)) byKey.set(norm(k), v);
  for (const key of keys) {
    const url = asUrl(byKey.get(key));
    if (url) return url;
  }
  return null;
}

async function fetchImage(url: string): Promise<Buffer | null> {
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(8000),
      headers: { "User-Agent": "Mozilla/5.0 (compatible; NexPetCareBot/1.0)", Accept: "image/*" }
    });
    if (!res.ok) return null; // expired Facebook/Instagram links land here (403)
    if (/^text\//i.test(res.headers.get("content-type") || "")) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.length > 0 && buf.length < 10_000_000 ? buf : null;
  } catch {
    return null;
  }
}

async function loadRaw(buf: Buffer, maxSide: number) {
  const { data, info } = await sharp(buf, { failOn: "none" })
    .rotate()
    .resize(maxSide, maxSide, { fit: "inside", withoutEnlargement: true })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { px: data, w: info.width, h: info.height };
}

// ---------------------------------------------------------------------------
// Logo detection + background removal
// ---------------------------------------------------------------------------

// Is the outer ring of the image (almost) one color? Returns that color.
function analyzeBorder(px: Buffer, w: number, h: number): { consistent: boolean; ref: Rgb } {
  const t = Math.max(1, Math.round(Math.min(w, h) * 0.03));
  const idx: number[] = [];
  for (let y = 0; y < h; y++) {
    const edgeRow = y < t || y >= h - t;
    for (let x = 0; x < w; x++) {
      if (edgeRow || x < t || x >= w - t) idx.push(y * w + x);
    }
  }

  let transparent = 0;
  const buckets = new Map<number, [number, number, number, number]>();
  for (const i of idx) {
    const o = i * 4;
    if (px[o + 3] < 16) { transparent++; continue; }
    const key = colorKey(px[o], px[o + 1], px[o + 2]);
    const b = buckets.get(key) || [0, 0, 0, 0];
    b[0]++; b[1] += px[o]; b[2] += px[o + 1]; b[3] += px[o + 2];
    buckets.set(key, b);
  }

  if (transparent / idx.length >= BORDER_MATCH) return { consistent: true, ref: [255, 255, 255] };

  let best: [number, number, number, number] | null = null;
  for (const b of buckets.values()) if (!best || b[0] > best[0]) best = b;
  if (!best) return { consistent: false, ref: [255, 255, 255] };

  const ref: Rgb = [best[1] / best[0], best[2] / best[0], best[3] / best[0]];
  let match = transparent;
  for (const i of idx) {
    const o = i * 4;
    if (px[o + 3] >= 16 && dist(px[o], px[o + 1], px[o + 2], ref) <= BG_TOLERANCE) match++;
  }
  return { consistent: match / idx.length >= BORDER_MATCH, ref };
}

// Flood-fills the background from the edges. Holes inside letters (e.g. the middle of an "O") stay opaque.
function removeBackground(px: Buffer, w: number, h: number, ref: Rgb) {
  const n = w * h;
  const bg = new Uint8Array(n);
  const stack: number[] = [];
  const isBg = (i: number) =>
    px[i * 4 + 3] < 16 || dist(px[i * 4], px[i * 4 + 1], px[i * 4 + 2], ref) <= BG_TOLERANCE;
  const push = (i: number) => {
    if (!bg[i] && isBg(i)) { bg[i] = 1; stack.push(i); }
  };

  for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x); }
  for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
  while (stack.length) {
    const i = stack.pop()!;
    const x = i % w;
    const y = (i / w) | 0;
    if (x > 0) push(i - 1);
    if (x < w - 1) push(i + 1);
    if (y > 0) push(i - w);
    if (y < h - 1) push(i + w);
  }

  const alpha = Buffer.alloc(n);
  let opaque = 0;
  for (let i = 0; i < n; i++) if (!bg[i]) { alpha[i] = 255; opaque++; }
  return { alpha, opaqueShare: opaque / n };
}

// Logos use a handful of flat colors; photos use hundreds of shades.
function flatness(px: Buffer, alpha: Buffer) {
  const counts = new Map<number, number>();
  let total = 0;
  for (let i = 0; i < alpha.length; i++) {
    if (!alpha[i]) continue;
    const o = i * 4;
    const key = colorKey(px[o], px[o + 1], px[o + 2]);
    counts.set(key, (counts.get(key) || 0) + 1);
    total++;
  }
  if (!total) return 0;
  const top = [...counts.values()].sort((a, b) => b - a).slice(0, 8);
  return top.reduce((a, b) => a + b, 0) / total;
}

// Most common brand-like color of the artwork
function artworkPrimary(rgba: Buffer, w: number, h: number): string | null {
  const buckets = new Map<number, [number, number, number, number]>();
  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    if (rgba[o + 3] < 200) continue;
    const key = colorKey(rgba[o], rgba[o + 1], rgba[o + 2]);
    const b = buckets.get(key) || [0, 0, 0, 0];
    b[0]++; b[1] += rgba[o]; b[2] += rgba[o + 1]; b[3] += rgba[o + 2];
    buckets.set(key, b);
  }
  const ranked = [...buckets.values()]
    .sort((a, b) => b[0] - a[0])
    .slice(0, 8)
    .map(([n, r, g, b]) => [r / n, g / n, b / n] as Rgb);
  return pickBrandColor(ranked);
}

async function roundedSquare(buf: Buffer, size: number): Promise<string> {
  const radius = Math.round(size * CORNER_RATIO);
  const mask = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"><rect width="${size}" height="${size}" rx="${radius}" ry="${radius}"/></svg>`
  );
  const out = await sharp(buf, { failOn: "none" })
    .rotate()
    .resize(size, size, { fit: "cover" })
    .ensureAlpha()
    .composite([{ input: mask, blend: "dest-in" }])
    .webp({ quality: 85 })
    .toBuffer();
  return toDataUri(out);
}

// Returns null when the image is not a logo.
export async function extractLogo(buf: Buffer): Promise<{ src: string; primary: string | null } | null> {
  const { px, w, h } = await loadRaw(buf, BOX);

  const { consistent, ref } = analyzeBorder(px, w, h);
  if (!consistent) return null;

  const { alpha, opaqueShare } = removeBackground(px, w, h, ref);
  if (opaqueShare < 0.02 || flatness(px, alpha) < FLAT_SHARE) return null;

  // Full-bleed colored tile with light artwork (e.g. white letters on a green square):
  // removing the background would leave white-on-white, so keep the tile and round it instead.
  let sum = 0;
  let cnt = 0;
  for (let i = 0; i < alpha.length; i++) {
    if (!alpha[i]) continue;
    sum += lum(px[i * 4], px[i * 4 + 1], px[i * 4 + 2]);
    cnt++;
  }
  const fgContrast = 1.05 / (sum / cnt + 0.05);
  if (lum(ref[0], ref[1], ref[2]) < 0.6 && fgContrast < 2) {
    if (Math.abs(w / h - 1) > 0.15) return null; // a wide cover banner can't become a tile
    return { src: await roundedSquare(buf, PHOTO_SIZE), primary: pickBrandColor([ref]) };
  }

  // Cut the logo out onto a transparent background and trim the empty margin
  const rgba = Buffer.alloc(w * h * 4);
  let minX = w, minY = h, maxX = -1, maxY = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const o = i * 4;
      rgba[o] = px[o]; rgba[o + 1] = px[o + 1]; rgba[o + 2] = px[o + 2];
      rgba[o + 3] = alpha[i] ? px[o + 3] : 0;
      if (rgba[o + 3] > 16) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return null;

  const pad = Math.round(Math.max(w, h) * 0.01);
  const left = Math.max(0, minX - pad);
  const top = Math.max(0, minY - pad);
  const width = Math.min(w, maxX + pad + 1) - left;
  const height = Math.min(h, maxY + pad + 1) - top;

  const out = await sharp(rgba, { raw: { width: w, height: h, channels: 4 } })
    .extract({ left, top, width, height })
    .resize(BOX, BOX, { fit: "inside", withoutEnlargement: true })
    .webp({ quality: 90, alphaQuality: 100 })
    .toBuffer();

  return { src: toDataUri(out), primary: artworkPrimary(rgba, w, h) };
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------
const palette = (primary: string | null) =>
  primary
    ? { primary, darkSurface: null as string | null }
    : { primary: DUMMY_PRIMARY, darkSurface: DUMMY_DARK as string | null };

export async function resolveBrand(data: Record<string, any>): Promise<BrandResult> {
  // 0) The logo /api/extract-logo already produced (hosted, background removed) + its colors
  const saved = savedLogo(data.logoUrl);
  if (saved) {
    const colors = [data.primary, data.secondary, data.tertiary]
      .map(hexToRgb)
      .filter((c): c is Rgb => c !== null);
    return { logoSrc: saved, kind: "logo", source: "extract-logo", ...palette(pickBrandColor(colors)) };
  }

  const sources: { source: Source; url: string | null }[] = [
    { source: "facebook-profile", url: pickUrl(data, FIELDS.fbProfile) },
    { source: "facebook-cover", url: pickUrl(data, FIELDS.fbCover) },
    { source: "instagram-profile", url: pickUrl(data, FIELDS.igProfile) }
  ];
  const images = await Promise.all(sources.map((s) => (s.url ? fetchImage(s.url) : Promise.resolve(null))));

  // 1) A real logo: Facebook profile -> Facebook cover -> Instagram profile
  for (let i = 0; i < sources.length; i++) {
    const buf = images[i];
    if (!buf) continue;
    try {
      const logo = await extractLogo(buf);
      if (logo) {
        return { logoSrc: logo.src, kind: "logo", source: sources[i].source, ...palette(logo.primary) };
      }
    } catch (e) {
      console.warn(`Logo check failed for ${sources[i].source}:`, e);
    }
  }

  // 2) No logo anywhere: the profile picture itself, rounded (Facebook first, then Instagram)
  for (let i = 0; i < sources.length; i++) {
    const buf = images[i];
    if (!buf || sources[i].source === "facebook-cover") continue;
    try {
      return { logoSrc: await roundedSquare(buf, PHOTO_SIZE), kind: "photo", source: sources[i].source, ...palette(null) };
    } catch (e) {
      console.warn(`Rounding failed for ${sources[i].source}:`, e);
    }
  }

  // 3) Nothing usable
  return { logoSrc: DUMMY_LOGO, kind: "dummy", source: null, ...palette(null) };
}