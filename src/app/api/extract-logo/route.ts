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

function isSocialUrl(url: string): boolean {
  const h = hostOf(url);
  if (h === '') return false;
  return SOCIAL_HOSTS.some((s) => h === s || h.endsWith('.' + s));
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
//   normalize -> REMOVE BACKGROUND -> count colors (max 5) -> trim -> square / landscape canvas
// Same pipeline for Website, Facebook profile, Facebook cover and Instagram.
// ---------------------------------------------------------

// ---- color rule: MORE than MAX_LOGO_COLORS distinct colors = photo, not a logo -> skip ----
const MAX_LOGO_COLORS = 5;
const MIN_COLOR_SHARE = 0.02;     // a color only counts if it covers >= 2% of the visible pixels
const COLOR_MERGE_DISTANCE = 60;  // two shades closer than this (RGB distance) are the SAME color

// ---- background removal ----
const BG_BORDER_MATCH = 0.8;      // >= 80% of the image border must be one color to call it a solid background
const BG_MATCH_DIST = 40;         // RGB distance for "this pixel is background"
const BG_ALPHA_FLOOR = 0.1;       // below 10% ink the pixel is haze / watermark / JPEG noise -> fully transparent
const BG_SOLID_ALPHA = 0.92;      // above 92% ink the pixel is solid ink -> fully opaque
const BG_FIT_TOLERANCE = 28;      // how far a pixel may sit from the "background -> ink" line and still be an anti-aliased edge

// ---- output shape (never portrait / "mobile" shaped) ----
const OUTPUT_MAX_SIDE = 1000;     // longest side in px
const OUTPUT_PADDING = 0.06;      // empty space around the logo (6% of its longest side)
const OUTPUT_MAX_RATIO = 3;       // width:height is between 1:1 (square) and 3:1 (wide). Set to 1 to force a perfect square.

type ColorCluster = { r: number; g: number; b: number; n: number };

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

// Number of distinct colors. Transparent pixels are ignored, so run it AFTER the background was removed.
async function countDistinctColors(buffer: Buffer): Promise<number> {
  try {
    const data = await sharp(buffer)
      .resize({ width: 160, height: 160, fit: 'inside', kernel: 'nearest', withoutEnlargement: true })
      .ensureAlpha()
      .raw()
      .toBuffer();
    const { clusters, visible } = clusterColors(data);
    if (visible === 0) return Number.POSITIVE_INFINITY; // nothing visible = not a usable logo
    return clusters.filter((c) => c.n / visible >= MIN_COLOR_SHARE).length;
  } catch {
    return 0; // if we cannot measure, do not block the image
  }
}

// ---------------------------------------------------------
// BACKGROUND REMOVAL
// Works for any solid light (white / cream / grey) or dark (black) background:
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

// download -> normalize -> remove background -> color rule -> trim/pad.  Returns null when the image must be skipped.
async function prepareLogo(
  raw: Buffer,
  minShortSide: number,
  label: string
): Promise<{ buffer: Buffer; type: 'transparent' | 'bg_removed' | 'kept'; colorCount: number } | null> {
  const normalized = await normalizeLogoBuffer(raw, minShortSide);
  if (!normalized) {
    console.log(`[logo] ${label}: skipped (too small / wrong shape)`);
    return null;
  }

  const { buffer: noBg, type } = await removeBackground(normalized);

  const colorCount = await countDistinctColors(noBg);
  if (colorCount > MAX_LOGO_COLORS) {
    console.log(`[logo] ${label}: skipped (${colorCount} colors > ${MAX_LOGO_COLORS})`);
    return null;
  }

  const finalBuffer = await trimAndPad(noBg);
  if (!finalBuffer) {
    console.log(`[logo] ${label}: skipped (nothing left after background removal)`);
    return null;
  }
  return { buffer: finalBuffer, type, colorCount };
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
// 3. INTELLIGENT WEBSITE SCRAPER (SCORING ENGINE v2)
// ---------------------------------------------------------
interface LogoCandidate {
  url: string;
  score: number;
  minShortSide: number;
  reasons: string[];
}

const MIN_CANDIDATE_SCORE = 20;
const MAX_CANDIDATES_TO_TRY = 4;

// Pure function (no network) so it can be unit-tested with saved HTML
function parseLogoCandidates(html: string, baseUrl: string, domain: string): LogoCandidate[] {
  const $ = cheerio.load(html);
  const found = new Map<string, LogoCandidate>();
  const ownHosts = [stripWww(domain), hostOf(baseUrl)];
  const brand = stripWww(domain).split('.')[0].toLowerCase();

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
    if (brand.length >= 3) {
      if (alt.includes(brand)) bump(15, 'alt has brand name');
    }
    if (cls.includes('social')) bump(-40, 'class has "social"');

    // structural signals
    if (isOwnHomeLink(href, ownHosts, baseUrl)) bump(15, 'links to own homepage');
    if ($img.closest('header, nav, [role="banner"], .header, .navbar, .nav, #header, #nav').length > 0) {
      bump(20, 'inside header/nav');
    }
    if ($img.closest('footer, .footer, #footer').length > 0) bump(-30, 'inside footer');

    // declared size signals
    let w = 0;
    const wAttr = str($img.attr('width'));
    if (wAttr !== '' && !wAttr.includes('%')) {
      const p = parseInt(wAttr, 10);
      if (!isNaN(p)) w = p;
    }
    if (w === 0) {
      const mWix = src.match(/[,/]w_(\d+)/);
      const mQuery = src.match(/[?&]w(?:idth)?=(\d+)/);
      if (mWix) w = parseInt(mWix[1], 10);
      else if (mQuery) w = parseInt(mQuery[1], 10);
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
    if (w > 1400) bump(-25, 'hero-sized');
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
  const og = str($('meta[property="og:image"]').attr('content'));
  if (og !== '') add(og, 22, 200, ['og:image +22']);
  const tw = str($('meta[name="twitter:image"]').attr('content'));
  if (tw !== '') add(tw, 20, 200, ['twitter:image +20']);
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

async function extractLogoCandidates(websiteUrl: string, domain: string): Promise<{ candidates: LogoCandidate[]; pageUrl: string }> {
  try {
    let secureUrl = websiteUrl;
    if (!websiteUrl.startsWith('http')) {
      secureUrl = `https://${websiteUrl}`;
    }

    const response = await fetch(secureUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
        'Accept': 'text/html,application/xhtml+xml',
      },
      signal: AbortSignal.timeout(10000)
    });

    if (!response.ok) return { candidates: [], pageUrl: secureUrl };
    if (response.status >= 400) return { candidates: [], pageUrl: secureUrl };

    const html = await response.text();
    const htmlLower = html.toLowerCase();

    if (htmlLower.includes("dns_probe_finished_nxdomain")) return { candidates: [], pageUrl: secureUrl };
    if (htmlLower.includes("page not found")) return { candidates: [], pageUrl: secureUrl };
    if (htmlLower.includes("404 not found")) return { candidates: [], pageUrl: secureUrl };
    if (htmlLower.includes("domain expired")) return { candidates: [], pageUrl: secureUrl };

    // response.url = final URL after redirects (http -> https, non-www -> www, etc.)
    const finalUrl = response.url ? response.url : secureUrl;
    return { candidates: parseLogoCandidates(html, finalUrl, domain), pageUrl: finalUrl };

  } catch (err) {
    return { candidates: [], pageUrl: websiteUrl };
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
  let attempts = 0;
  let profileUrl = "";
  let coverUrl = "";

  while (attempts < APIFY_TOKENS.length) {
    try {
      const apifyClient = new ApifyClient({ token: APIFY_TOKENS[currentApifyIndex] });
      const run = await apifyClient.actor("apify/facebook-pages-scraper").call({ startUrls: [{ url: cleanFbUrl }], maxPosts: 0 });
      const { items } = await apifyClient.dataset(run.defaultDatasetId).listItems();

      if (items) {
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
      }
      break;
    } catch (err: any) {
      currentApifyIndex = (currentApifyIndex + 1) % APIFY_TOKENS.length;
      attempts++;
    }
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
// 4b. INSTAGRAM SCRAPER (fallback after Website + Facebook profile + Facebook cover)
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

  let attempts = 0;
  let rawImageUrl = "";

  while (attempts < APIFY_TOKENS.length) {
    try {
      const apifyClient = new ApifyClient({ token: APIFY_TOKENS[currentApifyIndex] });
      const run = await apifyClient.actor("apify/instagram-profile-scraper").call({ usernames: [username] });
      const { items } = await apifyClient.dataset(run.defaultDatasetId).listItems();

      if (items) {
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
      }
      break;
    } catch (err: any) {
      currentApifyIndex = (currentApifyIndex + 1) % APIFY_TOKENS.length;
      attempts++;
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
// Order: 1) Website  ->  2) Facebook profile  ->  3) Facebook cover  ->  4) Instagram profile
// Every source goes through the same pipeline: background removal -> max 5 colors -> trim -> square/landscape canvas.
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

    let finalCloudinaryData: any = null;
    let finalType = 'none';
    let source = 'none';
    let logoSourceUrl = '';
    let matchReasons: string[] = [];
    let finalColorCount = 0;

    // Returns null (and uploads NOTHING) when the image is skipped (too small, more than 5 colors, empty after bg removal)
    const processAndUpload = async (raw: Buffer, minShortSide: number, label: string) => {
      const prepared = await prepareLogo(raw, minShortSide, label);
      if (!prepared) return null;
      const cData = await uploadToCloudinary(prepared.buffer, `logo_${Date.now()}`);
      return { cData, type: prepared.type, colorCount: prepared.colorCount };
    };

    // 1. WEBSITE (best candidates first)
    if (typeof websiteUrl === 'string') {
      if (websiteUrl.trim() !== '') {
        try {
          let secureDomain = websiteUrl.trim();
          if (!secureDomain.startsWith('http')) secureDomain = `https://${secureDomain}`;
          const urlObj = new URL(secureDomain);
          let domain = urlObj.hostname;
          if (domain.startsWith('www.')) domain = domain.substring(4);

          const { candidates, pageUrl } = await extractLogoCandidates(websiteUrl.trim(), domain);
          const toTry = candidates.slice(0, MAX_CANDIDATES_TO_TRY);

          for (let i = 0; i < toTry.length; i++) {
            const cand = toTry[i];
            const raw = await downloadImage(cand.url, pageUrl);
            if (!raw) continue;

            const result = await processAndUpload(raw, cand.minShortSide, `website candidate ${i + 1}`);
            if (!result) continue;     // icon / more than 5 colors -> try next candidate

            if (isBadColors(result.cData.colors.primary, result.cData.colors.secondary, result.cData.colors.tertiary)) {
              continue;
            }

            finalCloudinaryData = result.cData;
            source = 'website';
            finalType = result.type;
            finalColorCount = result.colorCount;
            logoSourceUrl = cand.url;
            matchReasons = cand.reasons;
            break;
          }
        } catch (siteErr) {
          console.error("Website logo extraction failed:", siteErr);
        }
      }
    }

    // 2 + 3. FACEBOOK: profile picture first, then cover photo (one Apify run feeds both)
    if (!finalCloudinaryData) {
      if (typeof fbUrl === 'string') {
        if (fbUrl.trim() !== '') {
          const fb = await scrapeFacebookImages(fbUrl);

          if (fb.profile) {
            const result = await processAndUpload(fb.profile, 100, 'facebook profile');
            if (result) {
              finalCloudinaryData = result.cData;
              source = 'facebook';
              finalType = result.type;
              finalColorCount = result.colorCount;
            }
          }

          if (!finalCloudinaryData) {
            if (fb.cover) {
              const result = await processAndUpload(fb.cover, 100, 'facebook cover');
              if (result) {
                finalCloudinaryData = result.cData;
                source = 'facebook_cover';
                finalType = result.type;
                finalColorCount = result.colorCount;
              }
            }
          }
        }
      }
    }

    // 4. INSTAGRAM profile picture (only when Website, Facebook profile AND Facebook cover all failed)
    if (!finalCloudinaryData) {
      if (typeof igUrl === 'string') {
        if (igUrl.trim() !== '') {
          const igBuffer = await scrapeInstagramPic(igUrl);
          if (igBuffer) {
            const result = await processAndUpload(igBuffer, 100, 'instagram profile');
            if (result) {
              finalCloudinaryData = result.cData;
              source = 'instagram';
              finalType = result.type;
              finalColorCount = result.colorCount;
            }
          }
        }
      }
    }

    // 5. NO MORE TEXT LOGO GENERATION! Just skip if nothing is found.
    if (!finalCloudinaryData) {
      return NextResponse.json({
        success: true,
        sourceUsed: 'none',
        processingResult: 'skipped',
        logoUrl: '',
        logoOriginalUrl: '',
        logoSourceUrl: '',
        matchReasons: [],
        colorCount: 0,
        width: 0,
        height: 0,
        colors: { primary: null, secondary: null, tertiary: null }
      });
    }

    return NextResponse.json({
      success: true,
      sourceUsed: source,                                        // website | facebook | facebook_cover | instagram
      processingResult: finalType,                               // transparent | bg_removed | kept
      logoUrl: optimizedDeliveryUrl(finalCloudinaryData.url),   // AVIF/WebP auto-optimized
      logoOriginalUrl: finalCloudinaryData.url,                  // lossless PNG master (transparent)
      logoSourceUrl: logoSourceUrl,                              // where on the website it came from
      matchReasons: matchReasons,                                // why it won (for debugging)
      colorCount: finalColorCount,                               // distinct colors found (for tuning)
      width: finalCloudinaryData.width,                          // final canvas size (square or landscape)
      height: finalCloudinaryData.height,
      colors: finalCloudinaryData.colors
    });

  } catch (error: any) {
    console.error("Worker Error:", error);
    return NextResponse.json({ success: false, error: error.message }, { status: 500 });
  }
}