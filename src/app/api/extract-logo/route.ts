import { NextResponse } from 'next/server';
import * as cheerio from 'cheerio';
import { v2 as cloudinary } from 'cloudinary';
import { ApifyClient } from 'apify-client';
import sharp from 'sharp';
import { removeSolidBackground } from '@/lib/logoBackground';   // lib/logoBackground.ts (shared with the manual button)
import { judgeLogoCandidates, logoJudgeEnabled } from '@/lib/logoJudge';   // lib/logoJudge.ts (vision model, optional)

// ---------------------------------------------------------
// NEW CLOUDINARY CONFIG
// ---------------------------------------------------------
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});


// ---------------------------------------------------------
// APIFY TOKEN ROTATION
// ---------------------------------------------------------
const APIFY_TOKENS = [
  process.env.APIFY_TOKEN_1,
  process.env.APIFY_TOKEN_2,
  process.env.APIFY_TOKEN_3,
  process.env.APIFY_TOKEN_4,
  process.env.APIFY_TOKEN_5,
  process.env.APIFY_TOKEN_6,
  process.env.APIFY_TOKEN_7,
  process.env.APIFY_TOKEN_8,
  process.env.APIFY_TOKEN_9,
  process.env.APIFY_TOKEN_10,
  process.env.APIFY_TOKEN_11,
  process.env.APIFY_TOKEN_12,
].filter(Boolean);

let currentApifyIndex = 0;

// Runs one Apify actor and returns its dataset items. Rotates to the next token when a run fails.
// "error" says why nothing came back (all tokens failed / no token), so an empty lead can be explained.
async function runApify(actorId: string, input: Record<string, unknown>): Promise<{ items: any[]; error: string }> {
  if (APIFY_TOKENS.length === 0) return { items: [], error: 'no APIFY_TOKEN_* env variable is set' };
  let attempts = 0;
  let lastError = '';
  while (attempts < APIFY_TOKENS.length) {
    try {
      const apifyClient = new ApifyClient({ token: APIFY_TOKENS[currentApifyIndex] });
      const run = await apifyClient.actor(actorId).call(input, { waitSecs: 120 });   // never wait longer than 2 minutes for one run
      const { items } = await apifyClient.dataset(run.defaultDatasetId).listItems();
      return { items: items ? items : [], error: '' };
    } catch (err: any) {
      lastError = err && err.message ? String(err.message).slice(0, 120) : 'unknown error';
      currentApifyIndex = (currentApifyIndex + 1) % APIFY_TOKENS.length;
      attempts++;
    }
  }
  return { items: [], error: `all ${APIFY_TOKENS.length} Apify tokens failed (${lastError})` };
}

const BANNED_KEYWORDS = [
  'facebook', 'instagram', 'twitter', 'linkedin', 'tiktok', 'youtube', 'pinterest',
  'google', 'placeholder', 'spinner', 'flag',
  'sprite', 'paypal', 'trustpilot', 'tripadvisor', 'whatsapp',
];

// Any link going to one of these hosts is NEVER a business logo (it is a social/contact icon)
const SOCIAL_HOSTS = [
  'facebook.com', 'fb.com', 'instagram.com', 'twitter.com', 'x.com', 'linkedin.com',
  'tiktok.com', 'youtube.com', 'youtu.be', 'pinterest.com', 'yelp.com',
  'wa.me', 'whatsapp.com', 'snapchat.com', 'threads.net', 'google.com', 'goo.gl',
];

// "Websites" that are really a booking page / link-in-bio page. Their logo is the PLATFORM's logo or a generic page,
// not the business's own site -> skip the website step completely and go straight to Facebook.
// (e.g. https://booking.moego.pet/ol/book?name=TheMosaicDog). Add more hosts here whenever you meet one.
const NON_BUSINESS_SITE_HOSTS = [
  'moego.pet', 'fresha.com', 'vagaro.com', 'booksy.com', 'schedulicity.com',
  'calendly.com', 'acuityscheduling.com', 'setmore.com', 'squareup.com',
  'linktr.ee', 'linkin.bio', 'beacons.ai',
];

// If a dead domain redirects to one of these, it is a parked / for-sale page -> treat the website as NOT working
const PARKED_HOSTS = [
  'godaddy.com', 'sedo.com', 'sedoparking.com', 'hugedomains.com', 'dan.com',
  'afternic.com', 'bodis.com', 'parkingcrew.net',
];

// Visible page text (title + body, scripts removed) that means "this website is not working / expired / parked"
const DEAD_SITE_PHRASES = [
  'dns_probe_finished_nxdomain', 'page not found', '404 not found', 'domain expired',
  'this domain has expired', 'domain is for sale', 'buy this domain', 'domain parking',
  'account suspended', 'this site can’t be reached', "this site can't be reached",
];

// ---------------------------------------------------------
// SMALL HELPERS
// ---------------------------------------------------------
function str(v: unknown): string {
  if (typeof v === 'string') return v;
  return '';
}

// Apify fields can be a plain string OR an object like { url: "..." } / { uri: "..." }
function pickUrl(v: unknown): string {
  if (typeof v === 'string') return v;
  if (v && typeof v === 'object') {
    const o = v as any;
    if (str(o.url) !== '') return str(o.url);
    if (str(o.src) !== '') return str(o.src);
    if (str(o.uri) !== '') return str(o.uri);
  }
  return '';
}

function stripWww(host: string): string {
  const h = host.toLowerCase();
  if (h.startsWith('www.')) return h.substring(4);
  return h;
}

function hostOf(url: string): string {
  try {
    return stripWww(new URL(url).hostname);
  } catch {
    return '';
  }
}

function hostInList(url: string, list: string[]): boolean {
  const h = hostOf(url);
  if (h === '') return false;
  return list.some((s) => h === s || h.endsWith('.' + s));
}

function isSocialUrl(url: string): boolean {
  return hostInList(url, SOCIAL_HOSTS);
}

function hasBannedWord(text: string): boolean {
  const lower = text.toLowerCase();
  return BANNED_KEYWORDS.some((k) => lower.includes(k));
}

function resolveUrl(rawUrl: string, baseUrl: string): string {
  if (rawUrl.startsWith('//')) return `https:${rawUrl}`;
  if (rawUrl.startsWith('http')) return rawUrl;
  try { return new URL(rawUrl, baseUrl).href; } catch { return rawUrl; }
}

// Link that points to the business's OWN homepage (hostname must match exactly, path must be "/")
function isOwnHomeLink(href: string, ownHosts: string[], baseUrl: string): boolean {
  if (href === '') return false;
  if (href.startsWith('#')) return false;
  try {
    const u = new URL(href, baseUrl);
    const h = stripWww(u.hostname);
    if (!ownHosts.includes(h)) return false;
    if (u.pathname === '/') return true;
    if (u.pathname === '') return true;
    return /^\/(index|home)(\.html?)?\/?$/i.test(u.pathname);
  } catch {
    return false;
  }
}

// Wix serves resized/cropped copies (…/v1/fill/w_20,h_20…). Strip that to get the ORIGINAL full-quality file.
function normalizeImageUrl(url: string): string {
  const wix = url.match(/^(https?:\/\/static\.wixstatic\.com\/media\/[^/?#]+)/);
  if (wix) return wix[1];
  return url;
}

// Picks the largest entry of a srcset (regex based, because Wix URLs contain commas)
function largestFromSrcset(srcset: string): string {
  const re = /(\S+)\s+(\d+(?:\.\d+)?)[wx]/g;
  let best = '';
  let bestVal = -1;
  let m: RegExpExecArray | null = re.exec(srcset);
  while (m !== null) {
    const val = parseFloat(m[2]);
    if (val > bestVal) {
      bestVal = val;
      best = m[1];
    }
    m = re.exec(srcset);
  }
  return best;
}

function collectLdNodes(node: any, out: any[]): void {
  if (!node) return;
  if (Array.isArray(node)) {
    node.forEach((n) => collectLdNodes(n, out));
    return;
  }
  if (typeof node === 'object') {
    out.push(node);
    if (node['@graph']) collectLdNodes(node['@graph'], out);
  }
}

function ldImageUrl(v: any): string {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return ldImageUrl(v[0]);
  if (v && typeof v === 'object') {
    if (str(v.url) !== '') return str(v.url);
    return str(v.contentUrl);
  }
  return '';
}

// ---------------------------------------------------------
// LOGO IMAGE PIPELINE
//   normalize -> REMOVE BACKGROUND (lib/logoBackground.ts) -> crop empty space -> square / landscape canvas
//
// There is NO "max N colours" gate any more. It rejected real logos (a cartoon logo has 6+ colours) and let random
// flat photos through (a grey floor "has 8 colours"). What decides "logo or not" now:
//   * website image            -> it carries an explicit logo marker (alt / class / id / src / JSON-LD says "logo")
//   * Facebook / Instagram pic -> a SOLID background could be removed with a sharp, high-contrast edge.
//     If not, it is a photo / badge: it is NOT skipped and NOT replaced by some other picture, it is made round
//     (makeRounded) and used.
// ---------------------------------------------------------

const MIN_COLOR_SHARE = 0.02;     // a color only counts if it covers >= 2% of the visible pixels
const COLOR_MERGE_DISTANCE = 60;  // two shades closer than this (RGB distance) are the SAME color

// ---- black & white rule (website logos only) ----
const BW_SATURATION_MAX = 40;     // a pixel whose (max channel - min channel) is below this is black / white / grey
const BW_MAX_SHARE = 0.9;         // >= 90% black/white/grey pixels = "a lot of black and white" -> skip, use Facebook instead
const KEEP_BW_LOGO_AS_LAST_RESORT = true; // if Facebook AND Instagram give nothing, still use the skipped black & white website logo

// ---- Square Online sites (*.square.site / editmysite.com) ----
const SQUARE_SITE_MIN_COLORS = 3; // Square Online logo with fewer colors than this (= only 1 or 2 colors) is skipped

// ---- round avatar (Facebook / Instagram picture that is NOT a logo on a solid background) ----
const PROFILE_ROUNDNESS = 0.5;    // 0.5 = perfect circle. Use e.g. 0.2 for a rounded square instead.

// ---- output shape (never portrait / "mobile" shaped) ----
const OUTPUT_MAX_SIDE = 1000;     // longest side in px
const NORMALIZE_MAX_SIDE = 1100;  // working size while processing (the output is 1000 at most, so 1600 was wasted time)
const OUTPUT_PADDING = 0.06;      // empty space around the logo (6% of its longest side)
const OUTPUT_MAX_RATIO = 3;       // width:height is between 1:1 (square) and 3:1 (wide). Set to 1 to force a perfect square.

type LogoType = 'transparent' | 'bg_removed' | 'kept' | 'rounded';
type ColorCluster = { r: number; g: number; b: number; n: number };
type PreparedLogo = { buffer: Buffer; type: LogoType; colorCount: number; bwShare: number; why: string };
type PrepareResult =
  | { ok: true; logo: PreparedLogo }
  | { ok: false; reason: string };

// Groups the visible pixels of an RGBA buffer into distinct colors (most common first)
function clusterColors(data: Buffer): { clusters: ColorCluster[]; visible: number } {
  // Step 1: coarse buckets (16 levels per channel)
  const buckets = new Map<number, { n: number; r: number; g: number; b: number }>();
  let visible = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] < 128) continue;
    visible++;
    const key = ((data[i] >> 4) << 8) | ((data[i + 1] >> 4) << 4) | (data[i + 2] >> 4);
    const bucket = buckets.get(key);
    if (bucket) {
      bucket.n++;
      bucket.r += data[i];
      bucket.g += data[i + 1];
      bucket.b += data[i + 2];
    } else {
      buckets.set(key, { n: 1, r: data[i], g: data[i + 1], b: data[i + 2] });
    }
  }

  // Step 2: merge buckets whose colors are close (soft edges / gradients are not "many colors")
  const list = Array.from(buckets.values())
    .map((x) => ({ n: x.n, r: x.r / x.n, g: x.g / x.n, b: x.b / x.n }))
    .sort((a, b) => b.n - a.n);

  const clusters: ColorCluster[] = [];
  const maxD2 = COLOR_MERGE_DISTANCE * COLOR_MERGE_DISTANCE;
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    let nearest = -1;
    let nearestD2 = Number.POSITIVE_INFINITY;
    for (let j = 0; j < clusters.length; j++) {
      const dr = clusters[j].r - item.r;
      const dg = clusters[j].g - item.g;
      const db = clusters[j].b - item.b;
      const d2 = dr * dr + dg * dg + db * db;
      if (d2 < nearestD2) {
        nearestD2 = d2;
        nearest = j;
      }
    }
    if (nearest >= 0 && nearestD2 <= maxD2) {
      clusters[nearest].n += item.n;
    } else {
      clusters.push({ r: item.r, g: item.g, b: item.b, n: item.n });
    }
  }
  clusters.sort((a, b) => b.n - a.n);
  return { clusters, visible };
}

// Number of distinct colors + how much of the logo is black / white / grey.
// Transparent pixels are ignored, so run it AFTER the background was removed.
async function analyzeColors(buffer: Buffer): Promise<{ colorCount: number; bwShare: number }> {
  try {
    const data = await sharp(buffer)
      .resize({ width: 160, height: 160, fit: 'inside', kernel: 'nearest', withoutEnlargement: true })
      .ensureAlpha()
      .raw()
      .toBuffer();
    const { clusters, visible } = clusterColors(data);
    if (visible === 0) return { colorCount: Number.POSITIVE_INFINITY, bwShare: 0 }; // nothing visible

    let grey = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < 128) continue;
      const mx = Math.max(data[i], data[i + 1], data[i + 2]);
      const mn = Math.min(data[i], data[i + 1], data[i + 2]);
      if (mx - mn < BW_SATURATION_MAX) grey++;
    }

    return {
      colorCount: clusters.filter((c) => c.n / visible >= MIN_COLOR_SHARE).length,
      bwShare: grey / visible,
    };
  } catch {
    return { colorCount: 0, bwShare: 0 }; // if we cannot measure, do not block the image
  }
}

// ---------------------------------------------------------
// CROP EMPTY SPACE (solid-color margin)
// For images whose background was NOT removed (e.g. a logo on a brand-color square with a big empty margin):
// cut the margin that is exactly the corner color. Never crops below 60px, so the logo itself is never cut.
// ---------------------------------------------------------
async function trimSolidMargin(buffer: Buffer): Promise<Buffer> {
  try {
    const trimmed = await sharp(buffer).trim({ threshold: 12 }).png({ compressionLevel: 1 }).toBuffer();
    const meta = await sharp(trimmed).metadata();
    const w = meta.width ? meta.width : 0;
    const h = meta.height ? meta.height : 0;
    if (w < 60 || h < 60) return buffer;
    return trimmed;
  } catch {
    return buffer;
  }
}

// ---------------------------------------------------------
// TRIM + SQUARE / LANDSCAPE CANVAS
// Crops the empty transparent space, adds an even margin, then centers the logo on a transparent canvas that is
// square or landscape (never portrait), capped at OUTPUT_MAX_SIDE.
// ---------------------------------------------------------
async function trimAndPad(buffer: Buffer): Promise<Buffer | null> {
  try {
    const { data, info } = await sharp(buffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const w = info.width;
    const h = info.height;

    let minX = w, minY = h, maxX = -1, maxY = -1;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (data[(y * w + x) * 4 + 3] > 20) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (maxX < 0) return null;                                  // nothing left after background removal

    const cw = maxX - minX + 1;
    const ch = maxY - minY + 1;
    const content = await sharp(buffer).extract({ left: minX, top: minY, width: cw, height: ch }).png({ compressionLevel: 1 }).toBuffer();

    const pad = Math.round(Math.max(cw, ch) * OUTPUT_PADDING);
    let canvasW = cw + pad * 2;
    let canvasH = ch + pad * 2;
    if (canvasW < canvasH) canvasW = canvasH;                                              // never portrait
    if (canvasW / canvasH > OUTPUT_MAX_RATIO) canvasH = Math.round(canvasW / OUTPUT_MAX_RATIO); // never ultra-wide

    const left = Math.round((canvasW - cw) / 2);
    const top = Math.round((canvasH - ch) / 2);

    const canvas = await sharp({
      create: { width: canvasW, height: canvasH, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
    })
      .composite([{ input: content, left, top }])
      .png({ compressionLevel: 1 })
      .toBuffer();

    return await sharp(canvas)
      .resize({ width: OUTPUT_MAX_SIDE, height: OUTPUT_MAX_SIDE, fit: 'inside', withoutEnlargement: true })
      .png({ compressionLevel: 4 })
      .toBuffer();
  } catch {
    return null;
  }
}

// ---------------------------------------------------------
// DEFAULT / BLANK PICTURE DETECTOR  (Facebook + Instagram pictures only)
// A page without a profile picture shows Facebook's default "person" silhouette. That is NOT a picture of the business:
// it is ignored (treated as "no picture"), never uploaded. Two kinds are recognised by CONTENT:
//   1) PALE / BLANK: every visible pixel is pale and colourless (white / light grey), no ink at all.
//   2) KNOWN DEFAULT PALETTES: the picture contains ONLY these two colours (+ the blends between them on anti-aliased
//      edges, + white corners). Current Facebook default: #e2e5e9 (light) and #6f7276 (dark silhouette).
//      Add another pair to PLACEHOLDER_PALETTES when Facebook / Instagram change their default.
// Real logos always have other colours. Do NOT use this on website images: a white-on-transparent logo is legitimate there.
// ---------------------------------------------------------
const PLACEHOLDER_MIN_CHANNEL = 175;   // pale rule: every channel at least this light
const PLACEHOLDER_MAX_SPREAD = 30;     // ...and the channels nearly equal (no colour)
const PLACEHOLDER_MIN_SHARE = 0.995;   // >= 99.5% plain pixels = no ink
const PLACEHOLDER_PALETTES: { light: number[]; dark: number[] }[] = [
  { light: [226, 229, 233], dark: [111, 114, 118] },   // #e2e5e9 + #6f7276
];
const PALETTE_COLOR_TOL = 26;          // a pixel this close to a palette colour IS that colour (JPEG noise)
const PALETTE_BLEND_TOL = 16;          // ...or this close to the straight line between the two (anti-aliasing)
const PALETTE_MIN_SHARE = 0.985;       // >= 98.5% of the pixels belong to the palette ("only these two colours, nothing extra")
const PALETTE_MIN_EACH = 0.03;         // both colours must really be present (>= 3% each): a grey logo on white is not a default
const PALETTE_MAX_WHITE = 0.35;        // white corners of the square around the round default picture

async function isPlaceholderAvatar(buffer: Buffer): Promise<boolean> {
  try {
    const data = await sharp(buffer)
      .resize({ width: 512, height: 512, fit: 'inside', withoutEnlargement: true })
      .ensureAlpha()
      .raw()
      .toBuffer();

    let visible = 0;
    let plain = 0;
    const counts = PLACEHOLDER_PALETTES.map(() => ({ light: 0, dark: 0, white: 0, blend: 0 }));

    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < 128) continue;
      visible++;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const mn = Math.min(r, g, b);
      const mx = Math.max(r, g, b);
      if (mn >= PLACEHOLDER_MIN_CHANNEL && mx - mn <= PLACEHOLDER_MAX_SPREAD) plain++;

      for (let k = 0; k < PLACEHOLDER_PALETTES.length; k++) {
        const L = PLACEHOLDER_PALETTES[k].light;
        const D = PLACEHOLDER_PALETTES[k].dark;
        const dl = Math.sqrt((r - L[0]) ** 2 + (g - L[1]) ** 2 + (b - L[2]) ** 2);
        if (dl <= PALETTE_COLOR_TOL) { counts[k].light++; continue; }
        const dd = Math.sqrt((r - D[0]) ** 2 + (g - D[1]) ** 2 + (b - D[2]) ** 2);
        if (dd <= PALETTE_COLOR_TOL) { counts[k].dark++; continue; }
        if (mn >= 245) { counts[k].white++; continue; }
        // anti-aliased edge: distance of the pixel to the straight line light -> dark
        const vx = D[0] - L[0], vy = D[1] - L[1], vz = D[2] - L[2];
        const len2 = vx * vx + vy * vy + vz * vz;
        let t = ((r - L[0]) * vx + (g - L[1]) * vy + (b - L[2]) * vz) / len2;
        if (t < 0) t = 0;
        if (t > 1) t = 1;
        const ex = r - (L[0] + t * vx), ey = g - (L[1] + t * vy), ez = b - (L[2] + t * vz);
        if (Math.sqrt(ex * ex + ey * ey + ez * ez) <= PALETTE_BLEND_TOL) counts[k].blend++;
      }
    }

    if (visible === 0) return true;
    if (plain / visible >= PLACEHOLDER_MIN_SHARE) return true;

    for (let k = 0; k < counts.length; k++) {
      const c = counts[k];
      const covered = (c.light + c.dark + c.white + c.blend) / visible;
      if (
        covered >= PALETTE_MIN_SHARE &&
        c.light / visible >= PALETTE_MIN_EACH &&
        c.dark / visible >= PALETTE_MIN_EACH &&
        c.white / visible <= PALETTE_MAX_WHITE
      ) return true;
    }
    return false;
  } catch {
    return false;   // cannot decode: let the normal pipeline decide
  }
}

// ---------------------------------------------------------
// ROUND AVATAR
// A Facebook / Instagram picture that is NOT a logo (a photo of a dog, a person, a shop front...) is not thrown away:
// it is center-cropped to a square and the corners are cut away (circle), like the avatar on the platform itself.
// Backgrounds are NOT removed and nothing is trimmed here, because it is a photo.
// ---------------------------------------------------------
async function makeRounded(normalized: Buffer): Promise<Buffer | null> {
  try {
    const meta = await sharp(normalized).metadata();
    const w = meta.width ? meta.width : 0;
    const h = meta.height ? meta.height : 0;
    if (w === 0 || h === 0) return null;

    const side = Math.min(w, h, OUTPUT_MAX_SIDE);
    const radius = Math.round(side * PROFILE_ROUNDNESS);
    const mask = Buffer.from(
      `<svg width="${side}" height="${side}" xmlns="http://www.w3.org/2000/svg"><rect x="0" y="0" width="${side}" height="${side}" rx="${radius}" ry="${radius}" fill="#fff"/></svg>`
    );

    return await sharp(normalized)
      .resize({ width: side, height: side, fit: 'cover', position: 'centre' })
      .ensureAlpha()
      .composite([{ input: mask, blend: 'dest-in' }])
      .png({ compressionLevel: 4 })
      .toBuffer();
  } catch {
    return null;
  }
}

async function roundedAvatar(raw: Buffer): Promise<PreparedLogo | null> {
  const normalized = await normalizeLogoBuffer(raw, 40, 40);   // a profile picture is never an "icon": accept small ones too
  if (!normalized) return null;
  const buffer = await makeRounded(normalized);
  if (!buffer) return null;
  const { colorCount, bwShare } = await analyzeColors(buffer);
  return { buffer, type: 'rounded', colorCount, bwShare, why: '' };
}

// normalize -> remove background (lib/logoBackground.ts) -> crop empty space -> trim/pad.
//   type 'transparent' = the image already had a transparent border
//   type 'bg_removed'  = a solid background was removed
//   type 'kept'        = left as it is (photo, mid-tone badge, busy background); logo.why says why.
//                        Facebook / Instagram callers turn "kept" into a ROUND picture, they never throw it away.
// No colour-count rule here. The website-only rules (black & white, Square site) use logo.bwShare / logo.colorCount.
async function prepareLogo(raw: Buffer, minShortSide: number, minLongSide: number = 120): Promise<PrepareResult> {
  const normalized = await normalizeLogoBuffer(raw, minShortSide, minLongSide);
  if (!normalized) return { ok: false, reason: 'too small / wrong shape' };

  const bg = await removeSolidBackground(normalized);
  let work = bg.buffer;
  let type: LogoType = 'kept';
  let why = '';
  if (bg.status === 'transparent') type = 'transparent';
  if (bg.status === 'removed') type = 'bg_removed';
  if (bg.status === 'kept') {
    why = bg.reason;
    work = await trimSolidMargin(work);
  }

  const { colorCount, bwShare } = await analyzeColors(work);
  const finalBuffer = await trimAndPad(work);
  if (!finalBuffer) return { ok: false, reason: 'nothing left after background removal' };
  return { ok: true, logo: { buffer: finalBuffer, type, colorCount, bwShare, why } };
}

// ---------------------------------------------------------
// 2b. DOWNLOAD + VERIFY + NORMALIZE (real pixel size is the source of truth)
// ---------------------------------------------------------
async function downloadImage(url: string, referer: string): Promise<Buffer | null> {
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
        'Referer': referer,
        'Accept': 'image/avif,image/webp,image/png,image/svg+xml,image/*,*/*;q=0.8',
      },
      signal: AbortSignal.timeout(7000),
    });
    if (!res.ok) return null;
    const ab = await res.arrayBuffer();
    if (ab.byteLength > 15 * 1024 * 1024) return null;
    return Buffer.from(ab);
  } catch {
    return null;
  }
}

// Rejects tiny icons / absurd aspect ratios using the REAL decoded size (not the HTML width attribute),
// then converts anything (jpg/webp/avif/svg/gif) to a clean PNG capped at NORMALIZE_MAX_SIDE for the background + color steps.
async function normalizeLogoBuffer(buffer: Buffer, minShortSide: number, minLongSide: number = 120): Promise<Buffer | null> {
  try {
    const meta = await sharp(buffer, { density: 300 }).metadata();
    const w = meta.width ? meta.width : 0;
    const h = meta.height ? meta.height : 0;
    if (w === 0) return null;
    if (h === 0) return null;
    if (Math.max(w, h) < minLongSide) return null;   // a 20px / 64px social icon can never be a website logo
    if (Math.min(w, h) < minShortSide) return null;
    const ratio = w / h;
    if (ratio > 8) return null;                      // banner strips
    if (ratio < 0.15) return null;

    return await sharp(buffer, { density: 300 })
      .rotate()
      .resize({ width: NORMALIZE_MAX_SIDE, height: NORMALIZE_MAX_SIDE, fit: 'inside', withoutEnlargement: true })
      .png({ compressionLevel: 1 })
      .toBuffer();
  } catch {
    return null;
  }
}

// ---------------------------------------------------------
// 3. INTELLIGENT WEBSITE SCRAPER (SCORING ENGINE v3)
// ---------------------------------------------------------
interface LogoCandidate {
  url: string;
  score: number;
  minShortSide: number;
  reasons: string[];
  explicit: boolean;   // the page itself calls this image a logo (alt / class / id / src / JSON-LD / itemprop)
}

const EXPLICIT_LOGO_REASON = /("logo"|json-ld logo|itemprop=logo|square site logo)/;

const MIN_CANDIDATE_SCORE = 20;
// A website image is trusted FIRST only when it is explicitly marked as a logo AND scores at least this.
// Everything else (og:image, favicon, a banner that merely sits in the header) is a guess: Facebook / Instagram come
// first, the guesses are the very last resort.
const STRONG_CANDIDATE_SCORE = 50;
const MAX_CANDIDATES_TO_TRY = 4;

function isSquareSite(htmlLower: string, finalHost: string): boolean {
  if (finalHost === 'square.site' || finalHost.endsWith('.square.site')) return true;
  return htmlLower.includes('editmysite.com');   // Square Online serves every upload from *.cdnN.editmysite.com (old Weebly sites too)
}

// Pure function (no network) so it can be unit-tested with saved HTML
function parseLogoCandidates(html: string, baseUrl: string, domain: string, isSquare: boolean): LogoCandidate[] {
  const $ = cheerio.load(html);
  const found = new Map<string, LogoCandidate>();
  const ownHosts = [stripWww(domain), hostOf(baseUrl)];
  const squash = (s: string) => s.replace(/[^a-z0-9]/g, '');
  const brand = stripWww(domain).split('.')[0].toLowerCase();
  const brandSquashed = squash(brand);   // "the-pampered-paw" -> "thepamperedpaw" (alt text has spaces, domains have hyphens)

  const add = (raw: string, score: number, minShortSide: number, reasons: string[]) => {
    const trimmed = raw.trim();
    if (trimmed === '') return;
    if (trimmed.startsWith('data:')) return;
    const abs = normalizeImageUrl(resolveUrl(trimmed, baseUrl));
    if (!abs.startsWith('http')) return;
    const explicit = reasons.some((r) => EXPLICIT_LOGO_REASON.test(r));
    const existing = found.get(abs);
    if (existing) {
      if (explicit) existing.explicit = true;
      if (score > existing.score) {
        existing.score = score;
        existing.reasons = reasons;
      }
      return;
    }
    found.set(abs, { url: abs, score, minShortSide, reasons, explicit });
  };

  // ---- Strategy A: JSON-LD (Organization / LocalBusiness "logo") -> most reliable when present
  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      const data = JSON.parse($(el).html() as string);
      const nodes: any[] = [];
      collectLdNodes(data, nodes);
      nodes.forEach((n) => {
        const u = ldImageUrl(n.logo);
        if (u !== '') add(u, 90, 40, ['json-ld logo +90']);
      });
    } catch {
      // ignore broken JSON-LD
    }
  });

  // ---- Strategy B: microdata itemprop="logo"
  $('[itemprop="logo"]').each((_, el) => {
    const $el = $(el);
    let v = str($el.attr('src'));
    if (v === '') v = str($el.attr('content'));
    if (v === '') v = str($el.attr('href'));
    if (v === '') v = str($el.find('img').first().attr('src'));
    if (v !== '') add(v, 80, 40, ['itemprop=logo +80']);
  });

  // ---- Strategy C: score EVERY <img> on the page
  $('img').each((index, img) => {
    const $img = $(img);

    // best usable src (lazy-load attrs first, then srcset)
    let src = '';
    const attrs = ['data-src', 'data-lazy-src', 'data-original', 'src'];
    for (let i = 0; i < attrs.length; i++) {
      const v = str($img.attr(attrs[i])).trim();
      if (v !== '' && !v.startsWith('data:')) {
        src = v;
        break;
      }
    }
    if (src === '') {
      let ss = str($img.attr('srcset'));
      if (ss === '') ss = str($img.attr('data-srcset'));
      if (ss !== '') src = largestFromSrcset(ss);
    }
    if (src === '') return;
    if (src.startsWith('data:')) return;

    const srcLower = src.toLowerCase();
    const alt = str($img.attr('alt')).toLowerCase();
    const cls = str($img.attr('class')).toLowerCase();
    const id = str($img.attr('id')).toLowerCase();
    const nm = str($img.attr('name')).toLowerCase();

    const parentA = $img.closest('a');
    const href = str(parentA.attr('href')).trim();
    const parentCls = str(parentA.attr('class')).toLowerCase();
    const parentAria = str(parentA.attr('aria-label')).toLowerCase();
    const absHref = href === '' ? '' : resolveUrl(href, baseUrl);

    // ---- HARD REJECTS ----
    // (the Skallywags bug: instagram.com/skallywags.ca contains the business domain, so the old
    //  "href.includes(domain)" rule treated the Instagram icon as a logo)
    if (absHref !== '' && isSocialUrl(absHref)) return;
    if (href.toLowerCase().startsWith('mailto:')) return;
    if (href.toLowerCase().startsWith('tel:')) return;
    if (hasBannedWord(srcLower + ' ' + alt + ' ' + parentAria + ' ' + absHref)) return;

    let score = 0;
    const reasons: string[] = [];
    const bump = (n: number, why: string) => {
      score += n;
      reasons.push(`${why} ${n > 0 ? '+' : ''}${n}`);
    };

    // keyword signals
    if (alt.includes('logo')) bump(30, 'alt has "logo"');
    if (cls.includes('logo')) bump(20, 'class has "logo"');
    if (id.includes('logo')) bump(20, 'id has "logo"');
    if (nm.includes('logo')) bump(25, 'name has "logo"');
    if (srcLower.includes('logo')) bump(20, 'src has "logo"');
    if (parentCls.includes('logo')) bump(30, 'parent link class has "logo"');
    if (parentAria.includes('logo')) bump(20, 'parent aria-label has "logo"');
    if (brandSquashed.length >= 3) {
      if (squash(alt).includes(brandSquashed)) bump(15, 'alt has brand name');
    }
    if (cls.includes('social')) bump(-40, 'class has "social"');

    // Square Online: the real logo is an upload on the editmysite CDN whose alt text ends with "logo"
    if (isSquare) {
      if (alt.includes('logo') && /editmysite\.com\/uploads\//i.test(src)) bump(40, 'square site logo upload');
    }

    // structural signals
    if (isOwnHomeLink(href, ownHosts, baseUrl)) bump(15, 'links to own homepage');
    if ($img.closest('header, nav, [role="banner"], .header, .navbar, .nav, #header, #nav').length > 0) {
      bump(20, 'inside header/nav');
    }
    if ($img.closest('footer, .footer, #footer').length > 0) bump(-30, 'inside footer');

    // declared size signals
    let w = 0;
    let wFromQuery = false;
    const wAttr = str($img.attr('width'));
    if (wAttr !== '' && !wAttr.includes('%')) {
      const p = parseInt(wAttr, 10);
      if (!isNaN(p)) w = p;
    }
    if (w === 0) {
      const mWix = src.match(/[,/]w_(\d+)/);
      const mQuery = src.match(/[?&]w(?:idth)?=(\d+)/);
      if (mWix) {
        w = parseInt(mWix[1], 10);
      } else if (mQuery) {
        w = parseInt(mQuery[1], 10);
        wFromQuery = true;   // "?width=2400" is a REQUESTED resize (Square, Shopify, WordPress), not a hero image
      }
    }
    let h = 0;
    const hAttr = str($img.attr('height'));
    if (hAttr !== '' && !hAttr.includes('%')) {
      const p = parseInt(hAttr, 10);
      if (!isNaN(p)) h = p;
    }

    if (w > 0 && w < 50) bump(-100, `tiny width ${w}px`);
    if (h > 0 && h < 30) bump(-100, `tiny height ${h}px`);
    if (w >= 150) bump(10, 'width >= 150');
    if (w >= 300) bump(20, 'width >= 300');
    if (w > 1400 && !wFromQuery) bump(-25, 'hero-sized');
    if (w > 0 && h > 0) {
      const ratio = w / h;
      if (ratio > 8 || ratio < 0.15) bump(-30, 'odd aspect ratio');
      else if (ratio >= 0.5 && ratio <= 5) bump(5, 'logo-like aspect ratio');
    }

    // position signal: logos are almost always among the first images in the DOM
    if (index < 3) bump(12, 'one of first 3 images');
    else if (index < 8) bump(6, 'one of first 8 images');

    // score floor: a negative / weak image is NOT a candidate (old code accepted anything)
    if (score >= MIN_CANDIDATE_SCORE) {
      add(src, score, 40, reasons);
    }
  });

  // ---- Strategy D: meta + icon fallbacks (lower scores, stricter size checks after download)
  // Square Online: og:image / twitter:image is the wide "share" banner with the business name written on it -> never a logo
  if (!isSquare) {
    const og = str($('meta[property="og:image"]').attr('content'));
    if (og !== '') add(og, 22, 200, ['og:image +22']);
    const tw = str($('meta[name="twitter:image"]').attr('content'));
    if (tw !== '') add(tw, 20, 200, ['twitter:image +20']);
  }
  $('link[rel~="apple-touch-icon"], link[rel~="apple-touch-icon-precomposed"]').each((_, el) => {
    const v = str($(el).attr('href'));
    if (v !== '') add(v, 18, 120, ['apple-touch-icon +18']);
  });
  $('link[rel~="icon"]').each((_, el) => {
    const v = str($(el).attr('href'));
    if (v !== '') add(v, 12, 120, ['icon +12']);
  });

  return Array.from(found.values()).sort((a, b) => b.score - a.score);
}

// Returns the first dead / parked phrase found in the VISIBLE text (scripts and styles are removed first,
// so a "page not found" string inside a JavaScript bundle can not mark a working site as dead).
function findDeadPhrase(html: string): string {
  try {
    const $ = cheerio.load(html);
    $('script, style, noscript, template').remove();
    const text = (str($('title').text()) + ' ' + str($('body').text())).toLowerCase();
    for (let i = 0; i < DEAD_SITE_PHRASES.length; i++) {
      if (text.includes(DEAD_SITE_PHRASES[i])) return DEAD_SITE_PHRASES[i];
    }
  } catch {
    // ignore parse errors
  }
  return '';
}

interface SiteResult {
  candidates: LogoCandidate[];
  pageUrl: string;
  isSquare: boolean;
  dead: string;      // "" = website works, otherwise the reason it is NOT working (then we use Facebook)
}

async function extractLogoCandidates(websiteUrl: string, domain: string): Promise<SiteResult> {
  let secureUrl = websiteUrl;
  if (!websiteUrl.startsWith('http')) {
    secureUrl = `https://${websiteUrl}`;
  }
  const dead = (why: string): SiteResult => ({ candidates: [], pageUrl: secureUrl, isSquare: false, dead: why });

  try {
    const response = await fetch(secureUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
        'Accept': 'text/html,application/xhtml+xml',
      },
      signal: AbortSignal.timeout(8000)
    });

    if (!response.ok) return dead(`HTTP ${response.status}`);

    // response.url = final URL after redirects (http -> https, non-www -> www, etc.)
    const finalUrl = response.url ? response.url : secureUrl;
    if (isSocialUrl(finalUrl)) return dead('redirects to a social media page');
    if (hostInList(finalUrl, PARKED_HOSTS)) return dead('redirects to a parked / for-sale page');
    if (hostInList(finalUrl, NON_BUSINESS_SITE_HOSTS)) return dead('redirects to a booking / link-in-bio platform');

    const html = await response.text();
    const phrase = findDeadPhrase(html);
    if (phrase !== '') return dead(`page says "${phrase}"`);

    const isSquare = isSquareSite(html.toLowerCase(), hostOf(finalUrl));
    return { candidates: parseLogoCandidates(html, finalUrl, domain, isSquare), pageUrl: finalUrl, isSquare, dead: '' };

  } catch (err: any) {
    // DNS failure (domain expired / typo like ".ne"), timeout, SSL error ...
    const code = err && err.cause && err.cause.code ? err.cause.code : (err && err.name ? err.name : 'error');
    return dead(`could not load (${code})`);
  }
}

// ---------------------------------------------------------
// 4. FACEBOOK SCRAPER (profile picture + cover photo, ONE Apify run for both)
// ---------------------------------------------------------
function cleanFacebookUrl(rawUrl: string): string {
  if (!rawUrl) return "";
  if (typeof rawUrl !== "string") return "";
  if (rawUrl.trim() === "") return "";

  let currentUrl = rawUrl.trim();

  if (currentUrl.includes(',')) {
    currentUrl = currentUrl.split(',')[0].trim();
  }

  if (!currentUrl.startsWith("http")) currentUrl = "https://" + currentUrl;
  try {
    const urlObj = new URL(currentUrl);
    if (urlObj.hostname.includes("facebook.com")) urlObj.hostname = "www.facebook.com";
    const segments = urlObj.pathname.split("/").filter(Boolean);
    if (segments.length > 0) {
      const first = segments[0].toLowerCase();

      if (first === "profile.php") {
        const profileId = urlObj.searchParams.get("id");
        if (profileId) return `https://www.facebook.com/profile.php?id=${profileId}`;
        return `https://www.facebook.com/`;
      }

      // New page format: facebook.com/p/Alis-Pet-Grooming-61565518620536/
      // (old code returned just "facebook.com/p", which is not a page)
      if (first === "p" && segments.length >= 2) {
        return `https://www.facebook.com/p/${segments[1]}`;
      }

      // facebook.com/people/Name/123456  and  facebook.com/pages/Name/123456
      if ((first === "people" || first === "pages") && segments.length >= 3) {
        return `https://www.facebook.com/${segments[0]}/${segments[1]}/${segments[2]}`;
      }

      return `https://www.facebook.com/${segments[0]}`;
    }
    return `https://www.facebook.com/`;
  } catch {
    return rawUrl;
  }
}

// ---- Which downloaded image is the PROFILE picture and which is the COVER? ----
// We do NOT trust the field names alone. A Facebook profile picture is always (near) square,
// a cover photo is always wide. The real pixel shape decides, so they can never be swapped.
async function imageRatio(buf: Buffer): Promise<number> {
  try {
    const m = await sharp(buf).metadata();
    const w = m.width ? m.width : 0;
    const h = m.height ? m.height : 0;
    if (w === 0 || h === 0) return 0;
    return w / h;
  } catch {
    return 0;
  }
}

async function assignFacebookImages(
  fromProfileField: Buffer | null,
  fromCoverField: Buffer | null
): Promise<{ profile: Buffer | null; cover: Buffer | null; swapped: boolean }> {
  const isSquare = (r: number) => r >= 0.75 && r <= 1.34;
  const isWide = (r: number) => r >= 1.6;

  const pr = fromProfileField ? await imageRatio(fromProfileField) : 0;
  const cr = fromCoverField ? await imageRatio(fromCoverField) : 0;

  let profile: Buffer | null = null;
  let cover: Buffer | null = null;
  let swapped = false;

  if (fromProfileField && isSquare(pr)) {
    profile = fromProfileField;
  } else if (fromCoverField && isSquare(cr)) {
    profile = fromCoverField;                                              // fields were swapped
    swapped = true;
  }

  if (fromCoverField && isWide(cr) && fromCoverField !== profile) {
    cover = fromCoverField;
  } else if (fromProfileField && isWide(pr) && fromProfileField !== profile) {
    cover = fromProfileField;                                              // fields were swapped
    swapped = true;
  }

  // The shape rule found nothing (e.g. a 1.45 : 1 profile picture): trust the field name instead of dropping the picture.
  if (!profile && fromProfileField && fromProfileField !== cover && pr < 1.6) profile = fromProfileField;
  if (!cover && fromCoverField && fromCoverField !== profile) cover = fromCoverField;

  return { profile, cover, swapped };
}

async function shortSide(buf: Buffer): Promise<number> {
  try {
    const m = await sharp(buf).metadata();
    const w = m.width ? m.width : 0;
    const h = m.height ? m.height : 0;
    return Math.min(w, h);
  } catch {
    return 0;
  }
}

// One Apify run -> returns BOTH images (so the cover photo costs nothing extra).
// Every step that can make the result empty or poor says so through note() (they end up in the "notes" of the response).
const FB_GOOD_PROFILE_SIDE = 600;   // below this the picture is a thumbnail: look for a bigger copy

async function scrapeFacebookImages(fbRawUrl: string, note: (m: string) => void): Promise<{ profile: Buffer | null; cover: Buffer | null }> {
  const cleanFbUrl = cleanFacebookUrl(fbRawUrl);
  let profileUrl = "";
  let coverUrl = "";

  const { items, error } = await runApify('apify/facebook-pages-scraper', { startUrls: [{ url: cleanFbUrl }], maxPosts: 0 });
  if (error !== '') {
    note(`facebook: Apify run failed - ${error}`);
  } else if (!items[0]) {
    note(`facebook: Apify returned no data for ${cleanFbUrl}`);
  } else {
    const data = items[0] as any;

    profileUrl =
      pickUrl(data.profilePictureUrl) ||
      pickUrl(data.profilePicture) ||
      pickUrl(data.profilePic) ||
      pickUrl(data.avatar);

    coverUrl =
      pickUrl(data.coverPhotoUrl) ||
      pickUrl(data.coverPhoto) ||
      pickUrl(data.coverImage) ||
      pickUrl(data.cover);

    if (profileUrl === '') note('facebook: Apify data has no profile picture URL');
  }

  // PROFILE PICTURE: the URL Apify returns is a ~200px thumbnail. Try the same URL with a bigger size in it first,
  // then the thumbnail itself. (A "graph.facebook.com/<id>/picture" lookup was removed: for these pages it returns Facebook's
  // default silhouette at 960px, which then beat the real, smaller picture.)
  const best = { buf: null as Buffer | null, size: 0, from: '' };
  const consider = async (from: string, url: string) => {
    if (url === '') return;
    const buf = await downloadImage(url, 'https://www.facebook.com/');
    if (!buf) return;
    const s = await shortSide(buf);
    if (s > best.size) {
      best.buf = buf;
      best.size = s;
      best.from = from;
    }
  };
  if (profileUrl !== '') {
    await consider('resized url', profileUrl.replace(/\d+x\d+/g, '960x960'));
    if (best.size < FB_GOOD_PROFILE_SIDE) await consider('thumbnail', profileUrl);
  }
  if (profileUrl !== '' && best.buf === null) note('facebook: the profile picture could not be downloaded');
  if (best.buf !== null) note(`facebook profile picture: ${best.size}px (${best.from})${best.size < 300 ? ' - low resolution' : ''}`);

  let fromCoverField: Buffer | null = null;
  if (coverUrl !== '') {
    fromCoverField = await downloadImage(coverUrl, 'https://www.facebook.com/');
  }

  const result = await assignFacebookImages(best.buf, fromCoverField);
  console.log(`[logo] facebook: profile=${result.profile ? 'yes' : 'no'} cover=${result.cover ? 'yes' : 'no'}${result.swapped ? ' (fields were swapped, fixed by shape)' : ''}`);
  return { profile: result.profile, cover: result.cover };
}

// ---------------------------------------------------------
// 4b. INSTAGRAM SCRAPER (after Website + Facebook)
// ---------------------------------------------------------
// First path segments on instagram.com that are NOT a profile (posts, reels, explore, etc.)
const INSTAGRAM_NON_PROFILE_PATHS = [
  'p', 'reel', 'reels', 'tv', 'explore', 'stories', 'accounts', 'direct',
  'about', 'legal', 'developer', 'share', 'web', 'challenge', 'oauth',
];

// Accepts a full Instagram URL, "instagram.com/name", "@name" or a bare "name" and returns ONLY the username.
// Returns "" when the value is not a profile (post / reel / explore link, wrong host, junk).
function extractInstagramUsername(rawUrl: string): string {
  if (typeof rawUrl !== 'string') return '';
  let current = rawUrl.trim();
  if (current === '') return '';

  if (current.includes(',')) {
    current = current.split(',')[0].trim();
  }

  const isValidName = (n: string) => /^[A-Za-z0-9._]{1,30}$/.test(n);

  if (current.startsWith('@')) {
    const name = current.substring(1);
    if (isValidName(name)) return name;
    return '';
  }

  // bare username (no slash, not a domain)
  if (!current.includes('/')) {
    if (!current.toLowerCase().includes('instagram.com')) {
      if (isValidName(current)) return current;
      return '';
    }
  }

  if (!current.startsWith('http')) current = 'https://' + current;
  try {
    const urlObj = new URL(current);
    const h = stripWww(urlObj.hostname);
    if (h !== 'instagram.com') {
      if (!h.endsWith('.instagram.com')) return '';
    }

    let segments = urlObj.pathname.split('/').filter(Boolean);
    if (segments.length > 0) {
      if (segments[0] === '_u') segments = segments.slice(1);   // instagram.com/_u/name deep links
    }
    if (segments.length === 0) return '';

    const first = segments[0];
    if (INSTAGRAM_NON_PROFILE_PATHS.includes(first.toLowerCase())) return '';
    if (isValidName(first)) return first;
    return '';
  } catch {
    return '';
  }
}

async function scrapeInstagramPic(igRawUrl: string): Promise<Buffer | null> {
  const username = extractInstagramUsername(igRawUrl);
  if (username === '') return null;

  let rawImageUrl = "";

  const { items } = await runApify('apify/instagram-profile-scraper', { usernames: [username] });
  if (items[0]) {
    const data = items[0] as any;
    // HD first, then the normal size. (Different Instagram actors spell it profilePicUrlHD / profilePicUrlHd)
    if (str(data.profilePicUrlHD) !== '') {
      rawImageUrl = data.profilePicUrlHD;
    } else if (str(data.profilePicUrlHd) !== '') {
      rawImageUrl = data.profilePicUrlHd;
    } else if (str(data.profilePicUrl) !== '') {
      rawImageUrl = data.profilePicUrl;
    }
  }

  if (rawImageUrl !== '') {
    // Instagram CDN links are signed and expire, so download immediately and do NOT edit the URL
    // (unlike Facebook, rewriting the size in the URL would break the signature and return 403).
    return await downloadImage(rawImageUrl, 'https://www.instagram.com/');
  }
  return null;
}

// ---------------------------------------------------------
// CLOUDINARY FINAL UPLOAD (RAW PUBLIC URL)
// ---------------------------------------------------------
async function uploadToCloudinary(buffer: Buffer, publicId: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const uploadStream = cloudinary.uploader.upload_stream(
      { public_id: publicId, folder: 'logos', overwrite: true, resource_type: 'auto', colors: true },
      (error: any, result: any) => {
        if (error) return reject(error);
        if (!result) return reject(new Error("No result from Cloudinary"));

        let primary = null, secondary = null, tertiary = null;
        if (result.colors) {
          if (result.colors.length > 0) {
            if (result.colors[0]) primary = result.colors[0][0];
            if (result.colors[1]) secondary = result.colors[1][0];
            if (result.colors[2]) tertiary = result.colors[2][0];
          }
        }

        resolve({ url: result.secure_url, width: result.width, height: result.height, colors: { primary, secondary, tertiary } });
      }
    );
    uploadStream.end(buffer);
  });
}

// We keep the lossless PNG as the master (colors + transparency are analysed on it),
// and DELIVER an optimized version: Cloudinary serves AVIF to browsers that support it
// (WebP/PNG otherwise) with automatic quality. No file extension in the URL = f_auto decides.
function optimizedDeliveryUrl(masterUrl: string): string {
  if (!masterUrl.includes('/upload/')) return masterUrl;
  const withTransform = masterUrl.replace('/upload/', '/upload/f_auto,q_auto/');
  return withTransform.replace(/\.(png|jpe?g|webp|avif|gif|svg)$/i, '');
}

function isBadColors(p: string | null, s: string | null, t: string | null): boolean {
  if (!p) return false;
  const primary = p.toUpperCase();
  const secondary = s ? s.toUpperCase() : "";
  const tertiary = t ? t.toUpperCase() : "";

  if (primary === "#101928" && secondary === "#FFFFFF") return true;
  if (primary === "#0987C5" && secondary === "#FFFFFE" && tertiary === "#EFFBFD") return true;
  if (primary === "#000000" && secondary === "#000000") return true;
  if (primary === "#FFFFFF" && secondary === "") return true;

  return false;
}

// ---------------------------------------------------------
// MAIN API ENDPOINT
//
// RULE: a lead only gets an EMPTY logo when there is no usable picture anywhere:
//       no website image AND no Facebook profile / cover picture (a default silhouette does not count as a picture).
//
// STAGE A - confident answers (first match wins):
//   1) Website image the page itself marks as the logo (alt / class / id / src / JSON-LD says "logo")
//   2) Facebook profile picture, then Facebook cover photo, when the border is ONE colour -> background removed
//   3) Instagram profile picture (only when Facebook gave no picture at all), same test
// STAGE B - optional vision model (lib/logoJudge.ts, needs ANTHROPIC_API_KEY): looks at the candidates and picks the logo.
// STAGE C - nothing above matched, so USE WHAT THERE IS (never skip a picture):
//   Facebook profile (rounded) -> Facebook cover (rounded) -> Instagram profile (rounded)
//   -> black & white website logo -> best website image (app icon, favicon, header image, og:image ...)
//
// "Rounded" = PROFILE_ROUNDNESS (circle by default; set 0.2 for rounded corners).
// SPEED: the Facebook scrape (slowest step, an Apify run) starts at the same moment as the website step.
// ---------------------------------------------------------
const PREFETCH_FACEBOOK = true;   // true = start the Facebook Apify run in parallel with the website step (fast, but the run is paid
                                  // even when the website already has a clear logo). false = only scrape Facebook when needed.

type PoolItem = { label: string; source: string; kind: 'website' | 'avatar' | 'cover'; raw: Buffer; cand?: LogoCandidate };
type FbImages = { profile: Buffer | null; cover: Buffer | null };

function describeCandidate(c: LogoCandidate): string {
  const r = c.reasons.join(' ');
  if (r.includes('og:image')) return 'website share image (og:image)';
  if (r.includes('twitter:image')) return 'website share image (twitter:image)';
  if (r.includes('apple-touch-icon')) return 'website app icon';
  if (r.includes('icon +12')) return 'website favicon';
  if (r.includes('inside header/nav')) return 'image in the website header';
  return 'image on the website';
}

// last-resort order for website images: the brand icons first (apple-touch-icon, favicon), then everything else by score
function lastResortOrder(list: LogoCandidate[]): LogoCandidate[] {
  const rank = (c: LogoCandidate) => {
    const r = c.reasons.join(' ');
    if (r.includes('apple-touch-icon')) return 0;
    if (r.includes('icon +12')) return 1;
    return 2;
  };
  return list.slice().sort((a, b) => rank(a) - rank(b) || b.score - a.score);
}

// width : height of an image
async function aspectOf(buf: Buffer): Promise<number> {
  try {
    const m = await sharp(buf).metadata();
    const w = m.width ? m.width : 0;
    const h = m.height ? m.height : 0;
    return h === 0 ? 0 : w / h;
  } catch {
    return 0;
  }
}

export async function POST(req: Request) {
  try {
    const lead = await req.json();
    const websiteUrl = lead.Website;

    let fbUrl = lead.Facebook;
    if (!fbUrl) fbUrl = lead.facebookurl;
    if (!fbUrl) fbUrl = lead.aifacebook;
    if (!fbUrl) fbUrl = lead.aifacebookurl;
    if (!fbUrl) fbUrl = lead["extracted facebook"];

    // Instagram field names mirror the Facebook ones above. Rename here if your lead payload uses different keys.
    let igUrl = lead.Instagram;
    if (!igUrl) igUrl = lead.instagramurl;
    if (!igUrl) igUrl = lead.aiinstagram;
    if (!igUrl) igUrl = lead.aiinstagramurl;
    if (!igUrl) igUrl = lead["extracted instagram"];

    // Optional context for the logo judge (any of these keys; all optional)
    const businessName = str(lead.Name) || str(lead.name) || str(lead["Business Name"]) || str(lead.businessName) || str(lead.title);
    const businessCategory = str(lead.Category) || str(lead.category);

    // Every decision is collected here and returned as "notes" (and logged) so you can see WHY a source was not used
    const notes: string[] = [];
    const note = (msg: string) => {
      notes.push(msg);
      console.log(`[logo] ${msg}`);
    };

    // Facebook / Instagram show a grey silhouette when there is no picture. That is "no picture", never a logo.
    const dropPlaceholder = async (buf: Buffer | null, label: string): Promise<Buffer | null> => {
      if (!buf) return null;
      if (await isPlaceholderAvatar(buf)) {
        note(`${label}: default / blank placeholder picture (no real picture set) -> ignored`);
        return null;
      }
      return buf;
    };

    type Found = {
      cData: any;
      type: LogoType;
      colorCount: number;
      source: string;
      logoSourceUrl: string;
      matchReasons: string[];
    };
    let found = null as Found | null;

    const upload = async (logo: PreparedLogo, source: string, logoSourceUrl: string, matchReasons: string[]): Promise<Found> => {
      const cData = await uploadToCloudinary(logo.buffer, `logo_${Date.now()}`);
      return { cData, type: logo.type, colorCount: logo.colorCount, source, logoSourceUrl, matchReasons };
    };

    // ------------------------------------------------------------------
    // FACEBOOK scrape: started NOW so it runs while the website is being analysed
    // ------------------------------------------------------------------
    const hasFb = typeof fbUrl === 'string' && fbUrl.trim() !== '';
    let fbPromise = null as Promise<FbImages> | null;
    const getFacebook = (): Promise<FbImages> => {
      if (fbPromise === null) {
        fbPromise = hasFb
          ? scrapeFacebookImages(String(fbUrl), note).catch(() => ({ profile: null, cover: null }))
          : Promise.resolve({ profile: null, cover: null });
      }
      return fbPromise;
    };
    if (PREFETCH_FACEBOOK && hasFb) getFacebook();

    // ------------------------------------------------------------------
    // STAGE A1. WEBSITE (only an image the page marks as the logo)
    // ------------------------------------------------------------------
    let siteIsSquare = false;
    let siteGuesses: LogoCandidate[] = [];                                         // not marked as a logo: judged / last resort
    let siteBw: { cand: LogoCandidate; logo: PreparedLogo; raw: Buffer }[] = [];   // marked logos that are black & white
    let sitePageUrl = '';

    if (typeof websiteUrl === 'string' && websiteUrl.trim() !== '') {
      try {
        let secureDomain = websiteUrl.trim();
        if (!secureDomain.startsWith('http')) secureDomain = `https://${secureDomain}`;
        const urlObj = new URL(secureDomain);
        let domain = urlObj.hostname;
        if (domain.startsWith('www.')) domain = domain.substring(4);

        if (isSocialUrl(secureDomain)) {
          note(`website: ${domain} is a social media link, not the business's site -> skipped`);
        } else if (hostInList(secureDomain, NON_BUSINESS_SITE_HOSTS)) {
          note(`website: ${domain} is a booking / link-in-bio platform -> skipped`);
        } else {
          const site = await extractLogoCandidates(websiteUrl.trim(), domain);
          sitePageUrl = site.pageUrl;
          siteIsSquare = site.isSquare;

          if (site.dead !== '') {
            note(`website: not working (${site.dead}) -> using Facebook / Instagram`);
          } else {
            const marked = site.candidates.filter((c) => c.explicit && c.score >= STRONG_CANDIDATE_SCORE);
            siteGuesses = site.candidates.filter((c) => !(c.explicit && c.score >= STRONG_CANDIDATE_SCORE));
            if (siteIsSquare) note('website: Square Online site (og:image ignored, logos with fewer than 3 colors skipped)');
            if (marked.length === 0) note('website: no image is marked as the logo -> trying Facebook / Instagram first');

            // download all marked candidates at the same time, then judge them in score order
            const toTry = marked.slice(0, MAX_CANDIDATES_TO_TRY);
            const raws = await Promise.all(toTry.map((c) => downloadImage(c.url, site.pageUrl)));
            for (let i = 0; i < toTry.length; i++) {
              const cand = toTry[i];
              const label = `website logo ${i + 1}`;
              const raw = raws[i];
              if (!raw) {
                note(`${label}: download failed`);
                continue;
              }

              const prep = await prepareLogo(raw, cand.minShortSide);
              if (!prep.ok) {
                note(`${label}: skipped (${prep.reason})`);
                continue;
              }
              const logo = prep.logo;

              if (siteIsSquare && logo.colorCount < SQUARE_SITE_MIN_COLORS) {
                note(`${label}: skipped (Square site logo with only ${logo.colorCount} color${logo.colorCount === 1 ? '' : 's'})`);
                continue;
              }
              if (logo.bwShare >= BW_MAX_SHARE) {
                note(`${label}: skipped (${Math.round(logo.bwShare * 100)}% black & white)`);
                siteBw.push({ cand, logo, raw });
                continue;
              }

              const up = await upload(logo, 'website', cand.url, cand.reasons);
              if (isBadColors(up.cData.colors.primary, up.cData.colors.secondary, up.cData.colors.tertiary)) {
                note(`${label}: skipped (placeholder-like colors)`);
                continue;
              }
              found = up;
              break;
            }
          }
        }
      } catch (siteErr) {
        console.error("Website logo extraction failed:", siteErr);
      }
    }

    // ------------------------------------------------------------------
    // STAGE A2. FACEBOOK: border all one colour -> background removed. Profile first, then cover.
    // ------------------------------------------------------------------
    let fbProfile: Buffer | null = null;
    let fbCover: Buffer | null = null;

    if (!found && hasFb) {
      const fb = await getFacebook();
      fbProfile = await dropPlaceholder(fb.profile, 'facebook profile');
      fbCover = await dropPlaceholder(fb.cover, 'facebook cover');
      if (!fbProfile && !fbCover) note('facebook: no usable profile or cover picture');

      if (fbProfile) {
        const prep = await prepareLogo(fbProfile, 40, 40);
        if (prep.ok && prep.logo.type !== 'kept') {
          found = await upload(prep.logo, 'facebook', '', []);
        } else {
          note(`facebook profile: border is not one colour (${prep.ok ? prep.logo.why : prep.reason}) -> round picture if nothing better`);
        }
      }

      if (!found && fbCover) {
        const prep = await prepareLogo(fbCover, 100);
        // a cover is only a logo when it is compact; wide banners are promo graphics
        if (prep.ok && prep.logo.type !== 'kept' && (await aspectOf(prep.logo.buffer)) <= 2.5) {
          found = await upload(prep.logo, 'facebook_cover', '', []);
        } else {
          note(`facebook cover: not a logo (${prep.ok ? prep.logo.why || 'wide banner' : prep.reason})`);
        }
      }
    }

    // ------------------------------------------------------------------
    // STAGE A3. INSTAGRAM profile picture - only when Facebook gave no picture at all
    // ------------------------------------------------------------------
    let igBuffer: Buffer | null = null;

    if (!found && !fbProfile && !fbCover && typeof igUrl === 'string' && igUrl.trim() !== '') {
      const igRaw = await scrapeInstagramPic(igUrl);
      igBuffer = await dropPlaceholder(igRaw, 'instagram profile');
      if (!igRaw) {
        note('instagram: no profile picture');
      } else if (igBuffer) {
        const prep = await prepareLogo(igBuffer, 40, 40);
        if (prep.ok && prep.logo.type !== 'kept') {
          found = await upload(prep.logo, 'instagram', '', []);
        } else {
          note(`instagram profile: border is not one colour (${prep.ok ? prep.logo.why : prep.reason}) -> round picture if nothing better`);
        }
      }
    }

    // ------------------------------------------------------------------
    // STAGE B. THE LOGO JUDGE (optional): nothing was a confident logo, so a vision model LOOKS at the candidates
    // ------------------------------------------------------------------
    const judgedPlaceholderUrls: string[] = [];

    if (!found && logoJudgeEnabled()) {
      const pool: PoolItem[] = [];
      if (fbProfile) pool.push({ label: 'Facebook profile picture', source: 'facebook', kind: 'avatar', raw: fbProfile });
      if (igBuffer) pool.push({ label: 'Instagram profile picture', source: 'instagram', kind: 'avatar', raw: igBuffer });
      if (fbCover) pool.push({ label: 'Facebook cover photo', source: 'facebook_cover', kind: 'cover', raw: fbCover });
      for (let i = 0; i < siteBw.length; i++) {
        pool.push({ label: 'website logo image (black & white)', source: 'website', kind: 'website', raw: siteBw[i].raw, cand: siteBw[i].cand });
      }
      const guesses = siteGuesses.slice(0, 3);
      const guessRaw = await Promise.all(guesses.map((g) => downloadImage(g.url, sitePageUrl)));
      for (let i = 0; i < guesses.length; i++) {
        const gr = guessRaw[i];
        if (gr) pool.push({ label: describeCandidate(guesses[i]), source: 'website', kind: 'website', raw: gr, cand: guesses[i] });
      }

      if (pool.length > 0) {
        const verdict = await judgeLogoCandidates(
          pool.map((p) => ({ label: p.label, buffer: p.raw })),
          { name: businessName, category: businessCategory }
        );

        if (!verdict.ok) {
          note(`logo judge: not used (${verdict.error}) -> standard rules`);
        } else {
          for (let i = 0; i < verdict.verdicts.length; i++) {
            const v = verdict.verdicts[i];
            const item = pool[v.n - 1];
            if (!item) continue;
            note(`logo judge: image ${v.n} (${item.label}) = ${v.type}${v.reason !== '' ? ` - ${v.reason}` : ''}`);
            if (v.type === 'placeholder') {                       // a default picture the pixel rule did not recognise
              if (item.raw === fbProfile) fbProfile = null;
              if (item.raw === igBuffer) igBuffer = null;
              if (item.raw === fbCover) fbCover = null;
              if (item.cand) judgedPlaceholderUrls.push(item.cand.url);
            }
          }

          if (verdict.best !== null && pool[verdict.best - 1]) {
            const chosen = pool[verdict.best - 1];
            const minShort = chosen.kind === 'cover' ? 100 : 40;
            const minLong = chosen.kind === 'website' ? 60 : chosen.kind === 'cover' ? 120 : 40;
            const prep = await prepareLogo(chosen.raw, minShort, minLong);
            let logo: PreparedLogo | null = null;
            if (prep.ok) {
              logo = prep.logo;
              // a picture that is a logo but whose border is not one colour: round it, never a square
              if (chosen.kind !== 'website' && logo.type === 'kept') logo = await roundedAvatar(chosen.raw);
            }
            if (logo) {
              found = await upload(logo, `${chosen.source}_ai`, chosen.cand ? chosen.cand.url : '', chosen.cand ? chosen.cand.reasons : []);
            } else {
              note('logo judge: the chosen image could not be processed');
            }
          } else {
            note('logo judge: none of the candidates is a clear logo -> using the best picture there is');
          }
        }
      }
    }

    // ------------------------------------------------------------------
    // STAGE C. NOTHING MATCHED: USE WHAT THERE IS. A picture is never skipped.
    // ------------------------------------------------------------------
    if (!found && fbProfile) {
      const rounded = await roundedAvatar(fbProfile);
      if (rounded) found = await upload(rounded, 'facebook_rounded', '', []);
    }

    if (!found && fbCover) {
      const rounded = await roundedAvatar(fbCover);
      if (rounded) found = await upload(rounded, 'facebook_cover_rounded', '', []);
    }

    if (!found && igBuffer) {
      const rounded = await roundedAvatar(igBuffer);
      if (rounded) found = await upload(rounded, 'instagram_rounded', '', []);
    }

    if (!found) {
      // website: black & white logos first, then app icon / favicon, then the other images by score
      const order: { cand: LogoCandidate; raw: Buffer | null; source: string }[] = [];
      for (let i = 0; i < siteBw.length; i++) order.push({ cand: siteBw[i].cand, raw: siteBw[i].raw, source: 'website_bw' });
      const rest = lastResortOrder(siteGuesses.filter((c) => !judgedPlaceholderUrls.includes(c.url))).slice(0, MAX_CANDIDATES_TO_TRY);
      const restRaw = await Promise.all(rest.map((c) => downloadImage(c.url, sitePageUrl)));
      for (let i = 0; i < rest.length; i++) order.push({ cand: rest[i], raw: restRaw[i], source: 'website_guess' });

      for (let i = 0; i < order.length; i++) {
        const item = order[i];
        if (!item.raw) continue;
        const prep = await prepareLogo(item.raw, 40, 60);
        if (!prep.ok) continue;
        const up = await upload(prep.logo, item.source, item.cand.url, item.cand.reasons);
        if (isBadColors(up.cData.colors.primary, up.cData.colors.secondary, up.cData.colors.tertiary)) continue;
        found = up;
        note(`no Facebook / Instagram picture -> best website image used (${describeCandidate(item.cand)})`);
        break;
      }
    }

    // The ONLY empty case: no website image and no Facebook / Instagram picture (or only default silhouettes).
    if (!found) {
      note('no website image and no real Facebook / Instagram picture -> empty logo url');
      return NextResponse.json({
        success: true,
        sourceUsed: 'none',
        processingResult: 'skipped',
        logoUrl: '',
        logoOriginalUrl: '',
        logoSourceUrl: '',
        matchReasons: [],
        notes: notes,
        colorCount: 0,
        width: 0,
        height: 0,
        colors: { primary: null, secondary: null, tertiary: null }
      });
    }

    return NextResponse.json({
      success: true,
      // website | website_bw | website_guess | facebook | facebook_cover | facebook_rounded | facebook_cover_rounded
      // | instagram | instagram_rounded | website_ai | facebook_ai | facebook_cover_ai | instagram_ai (chosen by the logo judge)
      sourceUsed: found.source,
      processingResult: found.type,                              // transparent | bg_removed | kept | rounded
      logoUrl: optimizedDeliveryUrl(found.cData.url),            // AVIF/WebP auto-optimized
      logoOriginalUrl: found.cData.url,                          // lossless PNG master (transparent)
      logoSourceUrl: found.logoSourceUrl,                        // where on the website it came from
      matchReasons: found.matchReasons,                          // why it won (for debugging)
      notes: notes,                                              // why other sources were skipped (for debugging)
      colorCount: found.colorCount,                              // distinct colors found (for tuning)
      width: found.cData.width,                                  // final canvas size (square or landscape)
      height: found.cData.height,
      colors: found.cData.colors
    });

  } catch (error: any) {
    console.error("Worker Error:", error);
    return NextResponse.json({ success: false, error: error.message }, { status: 500 });
  }
}