import sharp from 'sharp';

// =====================================================================================================================
// LOGO BACKGROUND REMOVAL  (shared by the logo route AND the manual "remove background" button)
//
// Why this replaces the old per-pixel colour keying:
//   * It removes ONLY the background that is connected to the image border (flood fill from the edge, like a magic
//     wand). White that sits INSIDE the artwork (the white bathtub, eyes, bubble highlights, letter counters) is part
//     of the logo and stays.
//   * Anti-aliased edge pixels are un-mixed against the colour of the ink NEXT to them (not against a global palette),
//     so an orange edge stays orange and a black outline stays black. No white fringe, no dark halo.
//   * Thin frame lines on the very edge of a picture (a 1px black line down the side of a Facebook profile photo) are
//     cropped first, so they can no longer break the "is the border one colour?" test.
//   * A photo is NOT cut out: the edge between background and subject must be sharp and high contrast (logo ink),
//     otherwise the image is returned untouched ("kept") and the caller can make it round instead.
// =====================================================================================================================

export type BgRemoval =
  | { status: 'transparent'; buffer: Buffer }                                           // already had a transparent border
  | { status: 'removed'; buffer: Buffer; removedShare: number; edgeStrength: number }   // solid background removed
  | { status: 'kept'; buffer: Buffer; reason: string };                                 // left untouched (reason says why)

export type RemoveOptions = {
  // force = skip the "is the border one colour / are the corners the same / light or dark only" gates. Used by the manual
  // button, where a person already decided "remove the background of THIS image". The sharp-edge test (logo vs photo)
  // always applies: a cut-out of a photo would be garbage, so the button reports an error instead.
  force?: boolean;
};

// ---- tuning ----
const TOLERANCE = 42;          // RGB distance: a pixel this close to the background colour IS background
const RING_MATCH_MIN = 0.7;    // share of the border ring that must be the background colour
const CORNER_SIZE = 0.03;      // each corner block (3% of the size) is checked; at least 3 of 4 must match
const MIN_EDGE_STRENGTH = 90;  // median contrast of the cut edge (0-441). Logos ~420, photos on a white wall ~60
const MIN_REMOVED = 0.04;      // less than 4% removed = there was no real background
const MAX_REMOVED = 0.985;     // more than 98.5% removed = nothing left
const MAX_BAND_SHARE = 0.35;   // a ragged cut (edge band > 35% of the image) is not a clean logo
const ALPHA_FLOOR = 0.1;       // below 10% ink = haze / JPEG noise -> fully transparent
const ALPHA_SOLID = 0.92;      // above 92% ink = solid ink -> fully opaque
const INK_SEARCH_RADIUS = 5;   // how far (px) an edge pixel looks for the solid ink colour next to it

type Rgb = { r: number; g: number; b: number };

function colorDist2(data: Buffer, o: number, c: Rgb): number {
  const dr = data[o] - c.r;
  const dg = data[o + 1] - c.g;
  const db = data[o + 2] - c.b;
  return dr * dr + dg * dg + db * db;
}

// Most common colour (16 levels per channel) among the given pixel offsets, averaged
function modeColor(data: Buffer, offsets: ArrayLike<number>): { c: Rgb; share: number } {
  const buckets = new Map<number, { n: number; r: number; g: number; b: number }>();
  for (let k = 0; k < offsets.length; k++) {
    const o = offsets[k];
    const key = ((data[o] >> 4) << 8) | ((data[o + 1] >> 4) << 4) | (data[o + 2] >> 4);
    const m = buckets.get(key);
    if (m) {
      m.n++;
      m.r += data[o];
      m.g += data[o + 1];
      m.b += data[o + 2];
    } else {
      buckets.set(key, { n: 1, r: data[o], g: data[o + 1], b: data[o + 2] });
    }
  }
  let top = { n: 0, r: 0, g: 0, b: 0 };
  buckets.forEach((m) => {
    if (m.n > top.n) top = m;
  });
  if (top.n === 0) return { c: { r: 255, g: 255, b: 255 }, share: 0 };
  return { c: { r: top.r / top.n, g: top.g / top.n, b: top.b / top.n }, share: top.n / offsets.length };
}

// ---------------------------------------------------------------------------------------------------------------------
// THIN FRAME LINES
// Some pictures carry a 1-3px dark line on one or more edges (a screenshot / export artefact). Left alone it makes the
// border look "not one colour". Returns how many pixels to cut from each side (0 = nothing to cut).
// ---------------------------------------------------------------------------------------------------------------------
function findFrameInset(data: Buffer, w: number, h: number): { top: number; right: number; bottom: number; left: number } {
  const none = { top: 0, right: 0, bottom: 0, left: 0 };
  if (w < 80 || h < 80) return none;

  // reference background = most common colour of the band 10px inside the edge
  const m = 10;
  const ref: number[] = [];
  for (let x = m; x < w - m; x++) {
    ref.push((m * w + x) * 4);
    ref.push(((h - 1 - m) * w + x) * 4);
  }
  for (let y = m; y < h - m; y++) {
    ref.push((y * w + m) * 4);
    ref.push((y * w + (w - 1 - m)) * 4);
  }
  const bg = modeColor(data, ref).c;
  const far2 = 60 * 60;

  const isLine = (side: 'top' | 'bottom' | 'left' | 'right', k: number): boolean => {
    const pts: number[] = [];
    if (side === 'top' || side === 'bottom') {
      const y = side === 'top' ? k : h - 1 - k;
      for (let x = Math.round(w * 0.1); x < Math.round(w * 0.9); x++) pts.push((y * w + x) * 4);
    } else {
      const x = side === 'left' ? k : w - 1 - k;
      for (let y = Math.round(h * 0.1); y < Math.round(h * 0.9); y++) pts.push((y * w + x) * 4);
    }
    const fars = pts.filter((o) => colorDist2(data, o, bg) > far2);
    if (fars.length / pts.length < 0.9) return false;                 // line is mostly background -> no frame
    const mean = modeColor(data, fars).c;                             // …and it must be ONE colour (a line, not artwork)
    let same = 0;
    for (let i = 0; i < fars.length; i++) {
      if (colorDist2(data, fars[i], mean) <= 45 * 45) same++;
    }
    return same / fars.length >= 0.9;
  };

  const count = (side: 'top' | 'bottom' | 'left' | 'right'): number => {
    let c = 0;
    while (c < 4 && isLine(side, c)) c++;
    if (c === 0 || c >= 4) return 0;     // 4px+ solid border = part of the design, leave it
    return c + 1;                        // +1px for the anti-aliased pixel next to the line
  };

  return { top: count('top'), right: count('right'), bottom: count('bottom'), left: count('left') };
}

function dilate(src: Uint8Array, w: number, h: number): Uint8Array {
  const out = new Uint8Array(src.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!src[y * w + x]) continue;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= w) continue;
          out[yy * w + xx] = 1;
        }
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// MAIN
// ---------------------------------------------------------------------------------------------------------------------
export async function removeSolidBackground(input: Buffer, opts: RemoveOptions = {}): Promise<BgRemoval> {
  const force = opts.force === true;
  try {
    let decoded = await sharp(input).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    let data = decoded.data;
    let w = decoded.info.width;
    let h = decoded.info.height;
    let working = input;

    // 1. cut thin frame lines
    const inset = findFrameInset(data, w, h);
    if (inset.top + inset.right + inset.bottom + inset.left > 0) {
      const cw = w - inset.left - inset.right;
      const ch = h - inset.top - inset.bottom;
      if (cw > 60 && ch > 60) {
        working = await sharp(input)
          .extract({ left: inset.left, top: inset.top, width: cw, height: ch })
          .png()
          .toBuffer();
        decoded = await sharp(working).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
        data = decoded.data;
        w = decoded.info.width;
        h = decoded.info.height;
      }
    }
    const keep = (reason: string): BgRemoval => ({ status: 'kept', buffer: working, reason });
    const total = w * h;

    // 2. border ring
    const t = Math.max(2, Math.round(Math.min(w, h) * 0.006));
    const ring: number[] = [];
    for (let y = 0; y < h; y++) {
      if (y < t || y >= h - t) {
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
    if (clear / ring.length >= 0.5) return { status: 'transparent', buffer: working };

    // 3. background colour = most common colour of the whole border, and the gates that prove it IS a solid background
    const bg = modeColor(data, ring).c;
    const tol2 = TOLERANCE * TOLERANCE;

    if (!force) {
      let matching = 0;
      for (let k = 0; k < ring.length; k++) {
        if (colorDist2(data, ring[k], bg) <= tol2) matching++;
      }
      if (matching / ring.length < RING_MATCH_MIN) return keep('border is not one solid colour');

      // the 4 corners must (at least 3 of 4) be that colour too
      const cs = Math.max(3, Math.round(Math.min(w, h) * CORNER_SIZE));
      const corners = [[0, 0], [w - cs, 0], [0, h - cs], [w - cs, h - cs]];
      let cornersOk = 0;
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
        const dr = sr / cnt - bg.r;
        const dg = sg / cnt - bg.g;
        const db = sb / cnt - bg.b;
        if (dr * dr + dg * dg + db * db <= tol2) cornersOk++;
      }
      if (cornersOk < 3) return keep('corners are not the border colour');

      // only light or dark backgrounds are removed. A mid-tone brand colour is part of the design (badge logo)
      const isLight = Math.min(bg.r, bg.g, bg.b) >= 190;
      const isDark = Math.max(bg.r, bg.g, bg.b) <= 60;
      if (!isLight && !isDark) return keep('mid-tone background colour (badge logo)');
    }

    // 4. distance of every pixel to the background colour
    const dist = new Uint16Array(total);
    for (let p = 0, o = 0; p < total; p++, o += 4) {
      dist[p] = Math.round(Math.sqrt(colorDist2(data, o, bg)));
    }
    const bgLike = (p: number): boolean => dist[p] <= TOLERANCE || data[p * 4 + 3] < 40;

    // 5. FLOOD FILL from the border: only background CONNECTED to the edge is removed
    const ext = new Uint8Array(total);
    const stack = new Int32Array(total);
    let sp = 0;
    const tryPush = (p: number) => {
      if (ext[p] === 0 && bgLike(p)) {
        ext[p] = 1;
        stack[sp++] = p;
      }
    };
    const seedDepth = Math.min(3, Math.floor(Math.min(w, h) / 4));
    for (let d = 0; d < seedDepth; d++) {
      for (let x = 0; x < w; x++) {
        tryPush(d * w + x);
        tryPush((h - 1 - d) * w + x);
      }
      for (let y = 0; y < h; y++) {
        tryPush(y * w + d);
        tryPush(y * w + (w - 1 - d));
      }
    }
    while (sp > 0) {
      const p = stack[--sp];
      const x = p % w;
      if (x > 0) tryPush(p - 1);
      if (x < w - 1) tryPush(p + 1);
      if (p >= w) tryPush(p - w);
      if (p < total - w) tryPush(p + w);
    }
    let extCount = 0;
    for (let p = 0; p < total; p++) extCount += ext[p];
    const removedShare = extCount / total;
    if (removedShare < (force ? 0.005 : MIN_REMOVED)) return keep('no solid background found');
    if (removedShare > MAX_REMOVED) return keep('nothing but background');

    // 6. is this a logo or a photo? A logo has a SHARP, HIGH-CONTRAST edge against its background
    //    (strength = most ink-like pixel within 2px of the cut edge, as colour distance from the background)
    const hist = new Uint32Array(450);
    let boundary = 0;
    for (let p = 0; p < total; p++) {
      if (ext[p]) continue;
      const x = p % w;
      const y = (p / w) | 0;
      const touches =
        (x > 0 && ext[p - 1] === 1) || (x < w - 1 && ext[p + 1] === 1) || (y > 0 && ext[p - w] === 1) || (y < h - 1 && ext[p + w] === 1);
      if (!touches) continue;
      let mx = 0;
      for (let dy = -2; dy <= 2; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -2; dx <= 2; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= w) continue;
          const d = dist[yy * w + xx];
          if (d > mx) mx = d;
        }
      }
      hist[Math.min(mx, 449)]++;
      boundary++;
    }
    if (boundary === 0) return keep('no edge between background and artwork');
    let acc = 0;
    let edgeStrength = 0;
    for (let v = 0; v < hist.length; v++) {
      acc += hist[v];
      if (acc >= boundary / 2) {
        edgeStrength = v;
        break;
      }
    }
    if (edgeStrength < MIN_EDGE_STRENGTH) return keep(`soft edges (contrast ${edgeStrength}) - looks like a photo`);   // also in force mode: a cut-out of a photo would be garbage

    // 7. EDGE BAND: the 2px next to the removed area holds the anti-aliased pixels
    const d1 = dilate(ext, w, h);
    const d2 = dilate(d1, w, h);
    let bandCount = 0;
    for (let p = 0; p < total; p++) {
      if (d2[p] === 1 && ext[p] === 0) bandCount++;
    }
    if (bandCount / total > MAX_BAND_SHARE) return keep('ragged edge');

    const out = Buffer.from(data);
    const R = INK_SEARCH_RADIUS;
    for (let p = 0; p < total; p++) {
      const o = p * 4;
      if (ext[p] === 1) {
        out[o + 3] = 0;
        continue;
      }
      if (d2[p] === 0) continue;                                  // interior: untouched (enclosed white stays)

      // edge pixel: find the solid ink colour right next to it = nearest interior pixel that is clearly NOT background
      const x = p % w;
      const y = (p / w) | 0;
      let fr = -1;
      let fg = 0;
      let fb = 0;
      let bestD = Number.POSITIVE_INFINITY;
      for (let dy = -R; dy <= R; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -R; dx <= R; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= w) continue;
          const q = yy * w + xx;
          if (d2[q] === 1 || dist[q] <= TOLERANCE) continue;
          const dd = dx * dx + dy * dy;
          if (dd < bestD) {
            bestD = dd;
            fr = data[q * 4];
            fg = data[q * 4 + 1];
            fb = data[q * 4 + 2];
          }
        }
      }
      if (fr < 0) {
        // very thin line (no interior pixel): take the most ink-like non-background pixel within 2px
        let bestDist = -1;
        for (let dy = -2; dy <= 2; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= h) continue;
          for (let dx = -2; dx <= 2; dx++) {
            const xx = x + dx;
            if (xx < 0 || xx >= w) continue;
            const q = yy * w + xx;
            if (ext[q] === 1) continue;
            if (dist[q] > bestDist) {
              bestDist = dist[q];
              fr = data[q * 4];
              fg = data[q * 4 + 1];
              fb = data[q * 4 + 2];
            }
          }
        }
      }

      const dr = fr - bg.r;
      const dg = fg - bg.g;
      const db = fb - bg.b;
      const f2 = dr * dr + dg * dg + db * db;
      let a = f2 < 1 ? 1 : ((data[o] - bg.r) * dr + (data[o + 1] - bg.g) * dg + (data[o + 2] - bg.b) * db) / f2;
      if (a > 1) a = 1;
      if (a < 0) a = 0;

      const origA = data[o + 3];
      if (a < ALPHA_FLOOR) {
        out[o + 3] = 0;                                           // haze
      } else if (a < ALPHA_SOLID) {
        out[o] = fr;                                              // anti-aliased edge: ink colour with partial opacity
        out[o + 1] = fg;
        out[o + 2] = fb;
        out[o + 3] = Math.round(a * origA);
      }
    }

    const cleaned = await sharp(out, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
    return { status: 'removed', buffer: cleaned, removedShare, edgeStrength };
  } catch (err: any) {
    return { status: 'kept', buffer: input, reason: `error: ${err && err.message ? err.message : 'unknown'}` };
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// DROP-IN for the manual button:   const processedBuffer = await removeLogoBackground(buffer);
// Transparent PNG, cropped to the artwork. Throws (so the button can show the message) when there is no solid
// background to remove, which is the case for photos with a busy background.
// ---------------------------------------------------------------------------------------------------------------------
export async function removeLogoBackground(input: Buffer): Promise<Buffer> {
  const r = await removeSolidBackground(input, { force: true });
  if (r.status === 'kept') throw new Error(`No solid background to remove (${r.reason})`);
  try {
    return await sharp(r.buffer).trim().png().toBuffer();
  } catch {
    return r.buffer;
  }
}