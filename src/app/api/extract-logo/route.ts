import { NextResponse } from 'next/server';
import * as cheerio from 'cheerio';
import { v2 as cloudinary } from 'cloudinary';
import { ApifyClient } from 'apify-client';
import sharp from 'sharp';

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
// (One helper for all three actors: Facebook page, Facebook photos, Instagram.)
async function runApify(actorId: string, input: Record<string, unknown>): Promise<any[]> {
  let attempts = 0;
  while (attempts < APIFY_TOKENS.length) {
    try {
      const apifyClient = new ApifyClient({ token: APIFY_TOKENS[currentApifyIndex] });
      const run = await apifyClient.actor(actorId).call(input);
      const { items } = await apifyClient.dataset(run.defaultDatasetId).listItems();
      return items ? items : [];
    } catch (err: any) {
      currentApifyIndex = (currentApifyIndex + 1) % APIFY_TOKENS.length;
      attempts++;
    }
  }
  return [];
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
//   normalize -> REMOVE BACKGROUND (only if the whole border + all 4 corners are one color)
//   -> crop empty space -> count colors (max 5) -> square / landscape canvas
// Same pipeline for Website, Facebook profile, Facebook cover, Facebook photos and Instagram.
// An image that is NOT a logo (a photo) is never skipped on social media: it is made round and used (see makeRounded).
// ---------------------------------------------------------

// ---- color rule: MORE than MAX_LOGO_COLORS distinct colors = photo, not a logo ----
const MAX_LOGO_COLORS = 5;
const LOGO_CLOSE_MAX_COLORS = 8;  // Facebook photo search: up to 8 colors counts as "close to a logo" when no real logo exists
const MIN_COLOR_SHARE = 0.02;     // a color only counts if it covers >= 2% of the visible pixels
const COLOR_MERGE_DISTANCE = 60;  // two shades closer than this (RGB distance) are the SAME color

// ---- black & white rule (website logos only) ----
const BW_SATURATION_MAX = 40;     // a pixel whose (max channel - min channel) is below this is black / white / grey
const BW_MAX_SHARE = 0.9;         // >= 90% black/white/grey pixels = "a lot of black and white" -> skip, use Facebook instead
const KEEP_BW_LOGO_AS_LAST_RESORT = true; // if Facebook AND Instagram give nothing, still use the skipped black & white website logo

// ---- Square Online sites (*.square.site / editmysite.com) ----
const SQUARE_SITE_MIN_COLORS = 3; // Square Online logo with fewer colors than this (= only 1 or 2 colors) is skipped

// ---- background removal ----
const BG_BORDER_MATCH = 0.8;      // >= 80% of the image border must be one color to call it a solid background
const BG_CORNER_SIZE = 0.03;      // each of the 4 corners (3% of the image size) must ALSO be that same color
const BG_MATCH_DIST = 40;         // RGB distance for "this pixel is background"
const BG_ALPHA_FLOOR = 0.1;       // below 10% ink the pixel is haze / watermark / JPEG noise -> fully transparent
const BG_SOLID_ALPHA = 0.92;      // above 92% ink the pixel is solid ink -> fully opaque
const BG_FIT_TOLERANCE = 28;      // how far a pixel may sit from the "background -> ink" line and still be an anti-aliased edge

// ---- round avatar (Facebook / Instagram picture that is NOT a logo) ----
const PROFILE_ROUNDNESS = 0.5;    // 0.5 = perfect circle. Use e.g. 0.2 for a rounded square instead.

// ---- output shape (never portrait / "mobile" shaped) ----
const OUTPUT_MAX_SIDE = 1000;     // longest side in px
const OUTPUT_PADDING = 0.06;      // empty space around the logo (6% of its longest side)
const OUTPUT_MAX_RATIO = 3;       // width:height is between 1:1 (square) and 3:1 (wide). Set to 1 to force a perfect square.

type LogoType = 'transparent' | 'bg_removed' | 'kept' | 'rounded';
type ColorCluster = { r: number; g: number; b: number; n: number };
type PreparedLogo = { buffer: Buffer; type: LogoType; colorCount: number; bwShare: number };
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
    if (visible === 0) return { colorCount: Number.POSITIVE_INFINITY, bwShare: 0 }; // nothing visible = not a usable logo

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
// BACKGROUND REMOVAL
// Only runs when the WHOLE border is one color AND all 4 corners are that same color.
// Anything else (busy background, photo, gradient) is left untouched.
//  1. find the background color from the image border
//  2. learn the logo's real ink colors (palette)
//  3. every pixel is either background (-> transparent), solid ink (-> opaque), or an anti-aliased edge between
//     background and an ink color (-> that ink color with partial opacity = clean edge on ANY page color)
// Faint haze such as stock-photo watermarks is removed too.
// ---------------------------------------------------------
async function removeBackground(buffer: Buffer): Promise<{ buffer: Buffer; type: 'transparent' | 'bg_removed' | 'kept' }> {
  try {
    const { data, info } = await sharp(buffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const w = info.width;
    const h = info.height;

    // --- border ring (pixel offsets) ---
    const t = Math.max(2, Math.round(Math.min(w, h) * 0.006));
    const ring: number[] = [];
    for (let y = 0; y < h; y++) {
      const edgeRow = y < t || y >= h - t;
      if (edgeRow) {
        for (let x = 0; x < w; x++) ring.push((y * w + x) * 4);
      } else {
        for (let x = 0; x < t; x++) ring.push((y * w + x) * 4);
        for (let x = w - t; x < w; x++) ring.push((y * w + x) * 4);
      }
    }

    // already transparent (PNG / SVG logo)?
    let clear = 0;
    for (let k = 0; k < ring.length; k++) {
      if (data[ring[k] + 3] < 128) clear++;
    }
    if (clear / ring.length >= 0.5) return { buffer, type: 'transparent' };

    // --- background color = most common border color ---
    const modes = new Map<number, { n: number; r: number; g: number; b: number }>();
    for (let k = 0; k < ring.length; k++) {
      const o = ring[k];
      const key = ((data[o] >> 4) << 8) | ((data[o + 1] >> 4) << 4) | (data[o + 2] >> 4);
      const m = modes.get(key);
      if (m) {
        m.n++;
        m.r += data[o];
        m.g += data[o + 1];
        m.b += data[o + 2];
      } else {
        modes.set(key, { n: 1, r: data[o], g: data[o + 1], b: data[o + 2] });
      }
    }
    let top = { n: 0, r: 0, g: 0, b: 0 };
    modes.forEach((m) => {
      if (m.n > top.n) top = m;
    });
    const bg = [top.r / top.n, top.g / top.n, top.b / top.n];

    // is the border really ONE solid color?
    let matching = 0;
    const matchD2 = BG_MATCH_DIST * BG_MATCH_DIST;
    for (let k = 0; k < ring.length; k++) {
      const o = ring[k];
      const dr = data[o] - bg[0];
      const dg = data[o + 1] - bg[1];
      const db = data[o + 2] - bg[2];
      if (dr * dr + dg * dg + db * db <= matchD2) matching++;
    }
    if (matching / ring.length < BG_BORDER_MATCH) return { buffer, type: 'kept' };   // busy / gradient background

    // all 4 CORNERS must be that same color too (a photo that only has a plain frame is not a logo on a solid background)
    const cs = Math.max(3, Math.round(Math.min(w, h) * BG_CORNER_SIZE));
    const corners = [[0, 0], [w - cs, 0], [0, h - cs], [w - cs, h - cs]];
    for (let c = 0; c < corners.length; c++) {
      let sr = 0;
      let sg = 0;
      let sb = 0;
      let cnt = 0;
      for (let y = corners[c][1]; y < corners[c][1] + cs; y++) {
        for (let x = corners[c][0]; x < corners[c][0] + cs; x++) {
          const o = (y * w + x) * 4;
          sr += data[o];
          sg += data[o + 1];
          sb += data[o + 2];
          cnt++;
        }
      }
      const dr = sr / cnt - bg[0];
      const dg = sg / cnt - bg[1];
      const db = sb / cnt - bg[2];
      if (dr * dr + dg * dg + db * db > matchD2) return { buffer, type: 'kept' };
    }

    // only light or dark backgrounds are removed. A mid-tone brand color is part of the design (badge logo) -> keep
    const isLight = Math.min(bg[0], bg[1], bg[2]) >= 190;
    const isDark = Math.max(bg[0], bg[1], bg[2]) <= 60;
    if (!isLight && !isDark) return { buffer, type: 'kept' };

    // --- palette: the logo's real ink colors (everything that is not background) ---
    const small = await sharp(buffer)
      .resize({ width: 200, height: 200, fit: 'inside', kernel: 'nearest', withoutEnlargement: true })
      .ensureAlpha()
      .raw()
      .toBuffer();
    const { clusters, visible } = clusterColors(small);
    const palette = clusters
      .filter((c) => {
        const dr = c.r - bg[0];
        const dg = c.g - bg[1];
        const db = c.b - bg[2];
        const farFromBg = dr * dr + dg * dg + db * db > COLOR_MERGE_DISTANCE * COLOR_MERGE_DISTANCE;
        return farFromBg && c.n / visible >= 0.003;
      })
      .slice(0, 8)                                   // already sorted: most common ink first
      .map((c) => {
        const dr = c.r - bg[0];
        const dg = c.g - bg[1];
        const db = c.b - bg[2];
        return { r: Math.round(c.r), g: Math.round(c.g), b: Math.round(c.b), dr, dg, db, len2: dr * dr + dg * dg + db * db };
      });

    // --- per pixel ---
    const out = Buffer.from(data);
    for (let i = 0; i < out.length; i += 4) {
      const origA = data[i + 3];
      if (origA === 0) continue;
      const cr = data[i] - bg[0];
      const cg = data[i + 1] - bg[1];
      const cb = data[i + 2] - bg[2];

      let fit = -1;
      let fitA = 0;
      for (let k = 0; k < palette.length; k++) {
        const p = palette[k];
        let a = (cr * p.dr + cg * p.dg + cb * p.db) / p.len2;   // how much of this ink is in the pixel
        if (a > 1) a = 1;
        if (a < 0) a = 0;
        const er = cr - a * p.dr;
        const eg = cg - a * p.dg;
        const eb = cb - a * p.db;
        if (Math.sqrt(er * er + eg * eg + eb * eb) <= BG_FIT_TOLERANCE) {
          fit = k;
          fitA = a;
          break;                                                // palette is sorted, so the most common ink that explains the pixel wins
        }
      }

      if (fit >= 0) {
        if (fitA < BG_ALPHA_FLOOR) {
          out[i + 3] = 0;                                       // background / haze
        } else {
          const p = palette[fit];
          out[i] = p.r;
          out[i + 1] = p.g;
          out[i + 2] = p.b;
          out[i + 3] = fitA >= BG_SOLID_ALPHA ? origA : Math.round(fitA * origA);
        }
      } else if (cr * cr + cg * cg + cb * cb <= matchD2) {
        out[i + 3] = 0;                                         // near-background pixel that matches no ink
      }
    }

    const cleaned = await sharp(out, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
    return { buffer: cleaned, type: 'bg_removed' };
  } catch {
    return { buffer, type: 'kept' };
  }
}

// ---------------------------------------------------------
// CROP EMPTY SPACE (solid-color margin)
// For images whose background was NOT removed (e.g. a logo on a brand-color square with a big empty margin):
// cut the margin that is exactly the corner color. Never crops below 60px, so the logo itself is never cut.
// ---------------------------------------------------------
async function trimSolidMargin(buffer: Buffer): Promise<Buffer> {
  try {
    const trimmed = await sharp(buffer).trim({ threshold: 12 }).png().toBuffer();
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
    const content = await sharp(buffer).extract({ left: minX, top: minY, width: cw, height: ch }).png().toBuffer();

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
      .png()
      .toBuffer();

    return await sharp(canvas)
      .resize({ width: OUTPUT_MAX_SIDE, height: OUTPUT_MAX_SIDE, fit: 'inside', withoutEnlargement: true })
      .png()
      .toBuffer();
  } catch {
    return null;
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
      .png()
      .toBuffer();
  } catch {
    return null;
  }
}

async function roundedAvatar(raw: Buffer): Promise<PreparedLogo | null> {
  const normalized = await normalizeLogoBuffer(raw, 100);
  if (!normalized) return null;
  const buffer = await makeRounded(normalized);
  if (!buffer) return null;
  const { colorCount, bwShare } = await analyzeColors(buffer);
  return { buffer, type: 'rounded', colorCount, bwShare };
}

// download -> normalize -> remove background -> crop empty space -> color rule -> trim/pad.
// Returns { ok: false } when the image is not a logo (too small, too many colors, empty after background removal).
// It does NOT apply the website-only rules (black & white, Square site): the caller decides with logo.bwShare / logo.colorCount.
async function prepareLogo(raw: Buffer, minShortSide: number, maxColors: number = MAX_LOGO_COLORS): Promise<PrepareResult> {
  const normalized = await normalizeLogoBuffer(raw, minShortSide);
  if (!normalized) return { ok: false, reason: 'too small / wrong shape' };

  const bgResult = await removeBackground(normalized);
  let work = bgResult.buffer;
  if (bgResult.type === 'kept') work = await trimSolidMargin(work);

  const { colorCount, bwShare } = await analyzeColors(work);
  if (colorCount > maxColors) return { ok: false, reason: `${colorCount} colors > ${maxColors}` };

  const finalBuffer = await trimAndPad(work);
  if (!finalBuffer) return { ok: false, reason: 'nothing left after background removal' };
  return { ok: true, logo: { buffer: finalBuffer, type: bgResult.type, colorCount, bwShare } };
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
      signal: AbortSignal.timeout(10000),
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
// then converts anything (jpg/webp/avif/svg/gif) to a clean PNG capped at 1600px for the background + color steps.
async function normalizeLogoBuffer(buffer: Buffer, minShortSide: number): Promise<Buffer | null> {
  try {
    const meta = await sharp(buffer, { density: 300 }).metadata();
    const w = meta.width ? meta.width : 0;
    const h = meta.height ? meta.height : 0;
    if (w === 0) return null;
    if (h === 0) return null;
    if (Math.max(w, h) < 120) return null;           // a 20px / 64px social icon can never be a logo
    if (Math.min(w, h) < minShortSide) return null;
    const ratio = w / h;
    if (ratio > 8) return null;                      // banner strips
    if (ratio < 0.15) return null;

    return await sharp(buffer, { density: 300 })
      .rotate()
      .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
      .png()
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
}

const MIN_CANDIDATE_SCORE = 20;
// Below this the website result is "confusing" (only a weak guess like og:image / favicon / an image with no logo hints).
// Weak candidates are NOT tried first: Facebook / Instagram come first, the weak ones are the very last resort.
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
    const existing = found.get(abs);
    if (existing) {
      if (score > existing.score) {
        existing.score = score;
        existing.reasons = reasons;
      }
      return;
    }
    found.set(abs, { url: abs, score, minShortSide, reasons });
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
      signal: AbortSignal.timeout(10000)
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

  if (fromCoverField && isWide(cr)) {
    cover = fromCoverField;
  } else if (fromProfileField && isWide(pr)) {
    cover = fromProfileField;                                              // fields were swapped
    swapped = true;
  }

  return { profile, cover, swapped };
}

// One Apify run -> returns BOTH images (so the cover photo costs nothing extra)
async function scrapeFacebookImages(fbRawUrl: string): Promise<{ profile: Buffer | null; cover: Buffer | null }> {
  const cleanFbUrl = cleanFacebookUrl(fbRawUrl);
  let profileUrl = "";
  let coverUrl = "";

  const items = await runApify('apify/facebook-pages-scraper', { startUrls: [{ url: cleanFbUrl }], maxPosts: 0 });
  if (items[0]) {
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
  }

  let fromProfileField: Buffer | null = null;
  if (profileUrl !== '') {
    const highResUrl = profileUrl.replace(/\d+x\d+/g, '960x960');
    fromProfileField = await downloadImage(highResUrl, 'https://www.facebook.com/');
    if (!fromProfileField) {
      fromProfileField = await downloadImage(profileUrl, 'https://www.facebook.com/');
    }
  }

  let fromCoverField: Buffer | null = null;
  if (coverUrl !== '') {
    fromCoverField = await downloadImage(coverUrl, 'https://www.facebook.com/');
  }

  const result = await assignFacebookImages(fromProfileField, fromCoverField);
  console.log(`[logo] facebook: profile=${result.profile ? 'yes' : 'no'} cover=${result.cover ? 'yes' : 'no'}${result.swapped ? ' (fields were swapped, fixed by shape)' : ''}`);
  return { profile: result.profile, cover: result.cover };
}

// ---------------------------------------------------------
// 4a. FACEBOOK PHOTOS (…/photos_by) -> look for the real logo among the page's own photos
// ---------------------------------------------------------
const FB_PHOTOS_TO_CHECK = 12;

function facebookPhotosByUrl(cleanFbUrl: string): string {
  if (cleanFbUrl.includes('profile.php')) return `${cleanFbUrl}&sk=photos_by`;   // facebook.com/profile.php?id=123&sk=photos_by
  return `${cleanFbUrl.replace(/\/+$/, '')}/photos_by`;                           // facebook.com/petgroomingbyrobbin/photos_by
}

// One Apify run (apify/facebook-photos-scraper) -> downloads the first FB_PHOTOS_TO_CHECK photos
async function scrapeFacebookPhotos(fbRawUrl: string): Promise<Buffer[]> {
  const cleanFbUrl = cleanFacebookUrl(fbRawUrl);
  if (cleanFbUrl === '' || cleanFbUrl === 'https://www.facebook.com/') return [];

  const items = await runApify('apify/facebook-photos-scraper', {
    startUrls: [{ url: facebookPhotosByUrl(cleanFbUrl) }],
    resultsLimit: FB_PHOTOS_TO_CHECK,
  });

  const urls: string[] = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i] as any;
    // official actor returns the full size file in "image"; other actors use imageUrl / thumbnail
    const u = pickUrl(it.image) || pickUrl(it.imageUrl) || pickUrl(it.thumbnail);
    if (u !== '' && !urls.includes(u)) urls.push(u);
    if (urls.length >= FB_PHOTOS_TO_CHECK) break;
  }

  const downloaded = await Promise.all(urls.map((u) => downloadImage(u, 'https://www.facebook.com/')));
  return downloaded.filter((b): b is Buffer => b !== null);
}

// Runs every photo through the logo pipeline.
//   strict = a real logo (<= 5 colors, clean solid background removed or already transparent)
//   close  = the closest thing to a logo (<= 8 colors) - only used when NO strict logo exists anywhere
async function findLogoInPhotos(photos: Buffer[]): Promise<{ strict: PreparedLogo | null; close: PreparedLogo | null }> {
  let strict: PreparedLogo | null = null;
  let close: PreparedLogo | null = null;
  let strictRank = Number.NEGATIVE_INFINITY;
  let closeRank = Number.NEGATIVE_INFINITY;

  for (let i = 0; i < photos.length; i++) {
    const res = await prepareLogo(photos[i], 100, LOGO_CLOSE_MAX_COLORS);
    if (!res.ok) continue;
    const logo = res.logo;

    // fewer colors = more logo-like; a removed / transparent background is a strong logo signal
    const rank = (100 - logo.colorCount * 10) + (logo.type !== 'kept' ? 15 : 0);
    // a photo whose background could NOT be removed only counts as a real logo when it is very flat (<= 3 colors)
    const isStrict = logo.colorCount <= MAX_LOGO_COLORS && (logo.type !== 'kept' || logo.colorCount <= 3);

    if (isStrict) {
      if (rank > strictRank) {
        strict = logo;
        strictRank = rank;
      }
    } else if (rank > closeRank) {
      close = logo;
      closeRank = rank;
    }
  }
  return { strict, close };
}

// ---------------------------------------------------------
// 4b. INSTAGRAM SCRAPER (fallback after Website + Facebook)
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

  const items = await runApify('apify/instagram-profile-scraper', { usernames: [username] });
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
// 1) Website (only a CONFIDENT logo; booking pages, dead / expired domains and "confusing" pages are skipped)
// 2) Facebook profile picture (real logo)
// 3) Facebook /photos_by -> real logo among the page's photos
// 4) Facebook cover photo (real logo)
// 5) Instagram profile picture (real logo)
// 6) Last resorts, in this order:
//      closest-to-a-logo Facebook photo -> Facebook profile as ROUND avatar -> Instagram profile as ROUND avatar
//      -> black & white website logo -> weak website guess (og:image / favicon)
// Every source goes through the same pipeline: background removal (only when border + 4 corners are one color)
// -> crop empty space -> max 5 colors -> square/landscape canvas.
// ---------------------------------------------------------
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

    // Every skip decision is collected here and returned as "notes" (and logged) so you can see WHY a source was not used
    const notes: string[] = [];
    const note = (msg: string) => {
      notes.push(msg);
      console.log(`[logo] ${msg}`);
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
    // 1. WEBSITE
    // ------------------------------------------------------------------
    let siteIsSquare = false;
    let siteWeak: LogoCandidate[] = [];
    let siteBw: { cand: LogoCandidate; logo: PreparedLogo }[] = [];   // black & white logos, kept as a last resort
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
            const strong = site.candidates.filter((c) => c.score >= STRONG_CANDIDATE_SCORE);
            siteWeak = site.candidates.filter((c) => c.score < STRONG_CANDIDATE_SCORE);
            if (siteIsSquare) note('website: Square Online site (og:image ignored, logos with fewer than 3 colors skipped)');
            if (strong.length === 0) note('website: no confident logo on the page -> trying Facebook / Instagram first');

            const toTry = strong.slice(0, MAX_CANDIDATES_TO_TRY);
            for (let i = 0; i < toTry.length; i++) {
              const cand = toTry[i];
              const label = `website candidate ${i + 1}`;
              const raw = await downloadImage(cand.url, site.pageUrl);
              if (!raw) continue;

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
                siteBw.push({ cand, logo });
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
    // 2 + 3 + 4. FACEBOOK: profile picture -> /photos_by (real logo) -> cover photo
    // ------------------------------------------------------------------
    let fbProfile: Buffer | null = null;
    let fbClose: PreparedLogo | null = null;

    if (!found && typeof fbUrl === 'string' && fbUrl.trim() !== '') {
      const fb = await scrapeFacebookImages(fbUrl);
      fbProfile = fb.profile;

      if (fb.profile) {
        const prep = await prepareLogo(fb.profile, 100);
        if (prep.ok) {
          found = await upload(prep.logo, 'facebook', '', []);
        } else {
          note(`facebook profile: not a logo (${prep.reason})`);
        }
      }

      if (!found) {
        const photos = await scrapeFacebookPhotos(fbUrl);
        note(`facebook photos_by: ${photos.length} photo(s) checked`);
        if (photos.length > 0) {
          const best = await findLogoInPhotos(photos);
          if (best.strict) {
            found = await upload(best.strict, 'facebook_photo', '', []);
          } else if (best.close) {
            fbClose = best.close;
            note('facebook photos_by: no real logo, closest logo-like photo kept as a fallback');
          } else {
            note('facebook photos_by: no logo-like photo');
          }
        }
      }

      if (!found && fb.cover) {
        const prep = await prepareLogo(fb.cover, 100);
        if (prep.ok) {
          found = await upload(prep.logo, 'facebook_cover', '', []);
        } else {
          note(`facebook cover: not a logo (${prep.reason})`);
        }
      }
    }

    // ------------------------------------------------------------------
    // 5. INSTAGRAM profile picture
    // ------------------------------------------------------------------
    let igBuffer: Buffer | null = null;

    if (!found && typeof igUrl === 'string' && igUrl.trim() !== '') {
      igBuffer = await scrapeInstagramPic(igUrl);
      if (igBuffer) {
        const prep = await prepareLogo(igBuffer, 100);
        if (prep.ok) {
          found = await upload(prep.logo, 'instagram', '', []);
        } else {
          note(`instagram profile: not a logo (${prep.reason})`);
        }
      }
    }

    // ------------------------------------------------------------------
    // 6. LAST RESORTS (nothing above was a real logo)
    // ------------------------------------------------------------------
    if (!found && fbClose) {
      found = await upload(fbClose, 'facebook_photo_close', '', []);
    }

    if (!found && fbProfile) {
      const rounded = await roundedAvatar(fbProfile);
      if (rounded) {
        note('facebook profile is a photo, not a logo -> used as a round avatar');
        found = await upload(rounded, 'facebook_rounded', '', []);
      }
    }

    if (!found && igBuffer) {
      const rounded = await roundedAvatar(igBuffer);
      if (rounded) {
        note('instagram profile is a photo, not a logo -> used as a round avatar');
        found = await upload(rounded, 'instagram_rounded', '', []);
      }
    }

    if (!found && KEEP_BW_LOGO_AS_LAST_RESORT && siteBw.length > 0) {
      const best = siteBw[0];
      note('no Facebook / Instagram image -> using the black & white website logo after all');
      found = await upload(best.logo, 'website_bw', best.cand.url, best.cand.reasons);
    }

    if (!found && siteWeak.length > 0) {
      const weak = siteWeak.slice(0, MAX_CANDIDATES_TO_TRY);
      for (let i = 0; i < weak.length; i++) {
        const cand = weak[i];
        const raw = await downloadImage(cand.url, sitePageUrl);
        if (!raw) continue;
        const prep = await prepareLogo(raw, cand.minShortSide);
        if (!prep.ok) continue;
        if (siteIsSquare && prep.logo.colorCount < SQUARE_SITE_MIN_COLORS) continue;
        const up = await upload(prep.logo, 'website_fallback', cand.url, cand.reasons);
        if (isBadColors(up.cData.colors.primary, up.cData.colors.secondary, up.cData.colors.tertiary)) continue;
        found = up;
        note('weak website guess used as the very last resort');
        break;
      }
    }

    // NO MORE TEXT LOGO GENERATION! Just skip if nothing is found.
    if (!found) {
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
      // website | website_bw | website_fallback | facebook | facebook_photo | facebook_photo_close
      // | facebook_cover | facebook_rounded | instagram | instagram_rounded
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