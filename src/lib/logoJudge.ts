import sharp from 'sharp';

// =====================================================================================================================
// LOGO JUDGE
//
// Rules can not tell that an image with no alt text in the page header IS the logo, or that a Facebook profile picture is
// a default avatar / a photo / a promo banner. A person decides by LOOKING at the picture. This does the same: it shows the
// candidate images to a vision model and asks which one (if any) is the business's own logo.
//
//   * Only used when the normal rules were not confident (see route.ts). A clear logo is never sent to the model.
//   * Needs ANTHROPIC_API_KEY. Without it (or when the call fails) the judge returns { ok: false } and the route keeps
//     working with the normal rules, exactly as before.
//   * Model: claude-haiku-5-5 (small, cheap, reads images). Override with the LOGO_JUDGE_MODEL env variable.
// =====================================================================================================================

export type JudgeCandidate = { label: string; buffer: Buffer };
export type JudgeVerdict = { n: number; type: string; reason: string };            // n = 1-based position in the array you passed
export type JudgeResult =
  | { ok: true; best: number | null; verdicts: JudgeVerdict[] }                    // best = 1-based position of the logo, null = none is a logo
  | { ok: false; error: string };

const API_URL = 'https://api.anthropic.com/v1/messages';
const DEFAULT_MODEL = 'claude-haiku-5-5';
const MAX_IMAGES = 8;
const PREVIEW_SIDE = 448;
const TYPES = ['logo', 'photo', 'placeholder', 'banner', 'other'];

export function logoJudgeEnabled(): boolean {
  const key = process.env.ANTHROPIC_API_KEY;
  return typeof key === 'string' && key.trim() !== '';
}

// Small JPEG preview. Transparent logos are placed on a mid-grey so BOTH white and black logos stay visible.
async function preview(buf: Buffer): Promise<string | null> {
  try {
    const out = await sharp(buf)
      .rotate()
      .resize({ width: PREVIEW_SIDE, height: PREVIEW_SIDE, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#d4d4d4' })
      .jpeg({ quality: 80 })
      .toBuffer();
    return out.toString('base64');
  } catch {
    return null;
  }
}

export async function judgeLogoCandidates(
  candidates: JudgeCandidate[],
  context: { name?: string; category?: string }
): Promise<JudgeResult> {
  if (!logoJudgeEnabled()) return { ok: false, error: 'ANTHROPIC_API_KEY is not set' };

  // keep the caller's numbering: usable[k] remembers which caller candidate it is
  const usable: { callerIndex: number; b64: string; label: string }[] = [];
  for (let i = 0; i < candidates.length && usable.length < MAX_IMAGES; i++) {
    const b64 = await preview(candidates[i].buffer);
    if (b64) usable.push({ callerIndex: i, b64, label: candidates[i].label });
  }
  if (usable.length === 0) return { ok: false, error: 'no readable image' };

  const who = context.name && context.name.trim() !== '' ? ` called "${context.name.trim()}"` : '';
  const what = context.category && context.category.trim() !== '' ? ` (${context.category.trim()})` : '';
  const intro =
    `You are choosing the LOGO of a local business${who}${what}. Below are ${usable.length} candidate image(s), numbered, each with where it came from.\n\n` +
    `For each image decide its type:\n` +
    `- "logo": a brand mark, wordmark, emblem or illustrated mascot designed to identify the business (name in a designed style, an icon, a cartoon mascot with the name). It may be on white, coloured or transparent background.\n` +
    `- "photo": a photograph (animals, people, the shop, a van, before/after pictures).\n` +
    `- "placeholder": a generic default avatar, grey silhouette, blank image, or a site-builder / platform icon (Facebook, Wix, GoDaddy, WordPress...).\n` +
    `- "banner": a wide promotional or cover graphic with several lines of text, offers, prices or phone numbers.\n` +
    `- "other": anything else.\n\n` +
    `Then give "best": the number of the image that is the business's own logo, or null if none of them is a logo. If several are logos, pick the clearest one. Never pick a photo, banner or placeholder, even if it is the best of the bad options.\n\n` +
    `Answer with JSON only, no other text: {"images":[{"n":1,"type":"logo","reason":"max 8 words"}],"best":1}`;

  const content: any[] = [{ type: 'text', text: intro }];
  for (let k = 0; k < usable.length; k++) {
    content.push({ type: 'text', text: `Image ${k + 1}: ${usable[k].label}` });
    content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: usable[k].b64 } });
  }

  try {
    const res = await fetch(API_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': String(process.env.ANTHROPIC_API_KEY),
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: process.env.LOGO_JUDGE_MODEL ? process.env.LOGO_JUDGE_MODEL : DEFAULT_MODEL,
        max_tokens: 700,
        messages: [{ role: 'user', content }],
      }),
      signal: AbortSignal.timeout(25000),
    });
    if (!res.ok) {
      let detail = '';
      try { detail = (await res.text()).slice(0, 120); } catch { /* ignore */ }
      return { ok: false, error: `HTTP ${res.status} ${detail}`.trim() };
    }

    const data: any = await res.json();
    const blocks: any[] = Array.isArray(data.content) ? data.content : [];
    const text = blocks.filter((b) => b && b.type === 'text').map((b) => String(b.text)).join('');
    const m = text.match(/\{[\s\S]*\}/);
    if (!m) return { ok: false, error: 'no JSON in the answer' };
    const parsed: any = JSON.parse(m[0]);

    // map the model's 1..usable.length numbering back to the caller's numbering
    const toCaller = (n: unknown): number | null => {
      if (typeof n !== 'number' || !Number.isInteger(n)) return null;
      if (n < 1 || n > usable.length) return null;
      return usable[n - 1].callerIndex + 1;
    };

    const verdicts: JudgeVerdict[] = [];
    const list: any[] = Array.isArray(parsed.images) ? parsed.images : [];
    for (let i = 0; i < list.length; i++) {
      const callerN = toCaller(list[i] && list[i].n);
      if (callerN === null) continue;
      const type = TYPES.includes(String(list[i].type)) ? String(list[i].type) : 'other';
      verdicts.push({ n: callerN, type, reason: String(list[i].reason ? list[i].reason : '').slice(0, 80) });
    }

    let best = parsed.best === null || parsed.best === undefined ? null : toCaller(parsed.best);
    // trust "best" only when the model also called that very image a logo (guards against "least bad" picks)
    if (best !== null) {
      const v = verdicts.find((x) => x.n === best);
      if (!v || v.type !== 'logo') best = null;
    }
    return { ok: true, best, verdicts };
  } catch (err: any) {
    return { ok: false, error: err && err.message ? String(err.message).slice(0, 120) : 'request failed' };
  }
}