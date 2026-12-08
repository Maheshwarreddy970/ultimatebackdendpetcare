import { NextRequest, NextResponse } from "next/server";
import { runApify } from "@/lib/apify";

export const runtime = "nodejs";
// Vercel: 60s max on Hobby, up to 300s on Pro. Remove this line if self-hosting.
export const maxDuration = 300;

type LeadInput = {
  placeId: string;
  name: string;
  address?: string;
  phone?: string;
  website?: string;
  facebook?: string;
};

// ---------- generic extractors (scan the whole result, so renamed fields still work) ----------

const URL_RE = /https?:\/\/[^\s"'<>\\)]+/g;
const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;

const allUrls = (x: unknown): string[] => JSON.stringify(x ?? "").match(URL_RE) ?? [];
const allEmails = (x: unknown): string[] => JSON.stringify(x ?? "").match(EMAIL_RE) ?? [];

const normalizeUrl = (u?: string | null): string | null => {
  if (!u?.trim()) return null;
  const t = u.trim();
  return /^https?:\/\//i.test(t) ? t : `https://${t}`;
};

const hostOf = (url: string): string | null => {
  try {
    return new URL(url).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return null;
  }
};

// ---------- email selection ----------

const JUNK_EMAIL = /\.(png|jpe?g|gif|webp|svg)$|sentry|wixpress|noreply|no-reply|example\.|domain\.com/i;
const GENERIC_LOCAL = /^(info|contact|hello|sales|office|admin|booking|appointments?)$/i;

function pickEmail(candidates: string[], website: string | null): string | null {
  const siteHost = website ? hostOf(website) : null;
  const unique = [...new Set(candidates.map((e) => e.toLowerCase()))].filter((e) => !JUNK_EMAIL.test(e));
  if (unique.length === 0) return null;

  const score = (e: string) => {
    const [local, domain] = e.split("@");
    let s = 0;
    if (siteHost && (domain === siteHost || domain.endsWith("." + siteHost))) s += 10;
    if (GENERIC_LOCAL.test(local)) s += 5;
    return s;
  };
  return unique.sort((a, b) => score(b) - score(a))[0];
}

// ---------- social link selection ----------

const FB_RESERVED = new Set([
  "sharer", "share", "dialog", "plugins", "login", "pages", "groups", "events", "watch",
  "photo", "photos", "video", "videos", "reel", "reels", "tr", "policies", "help",
  "hashtag", "people", "marketplace", "gaming",
]);

const IG_RESERVED = new Set([
  "p", "reel", "reels", "explore", "accounts", "stories", "tv", "direct", "popular", "developer", "about", "legal",
]);

function cleanFacebook(raw: string): string | null {
  try {
    const u = new URL(raw);
    if (!/(^|\.)facebook\.com$/i.test(u.hostname)) return null;
    const [first] = u.pathname.split("/").filter(Boolean);
    if (!first) return null;
    if (first === "profile.php") {
      const id = u.searchParams.get("id");
      return id ? `https://www.facebook.com/profile.php?id=${id}` : null;
    }
    if (FB_RESERVED.has(first.toLowerCase())) return null;
    return `https://www.facebook.com/${first}`;
  } catch {
    return null;
  }
}

function cleanInstagram(raw: string): { url: string; username: string } | null {
  try {
    const u = new URL(raw);
    if (!/(^|\.)instagram\.com$/i.test(u.hostname)) return null;
    const [first] = u.pathname.split("/").filter(Boolean);
    if (!first || IG_RESERVED.has(first.toLowerCase())) return null;
    if (!/^[A-Za-z0-9._]{1,30}$/.test(first)) return null;
    return { url: `https://www.instagram.com/${first}/`, username: first };
  } catch {
    return null;
  }
}

function firstFacebook(urls: string[]): string | null {
  for (const u of urls) {
    const c = cleanFacebook(u);
    if (c) return c;
  }
  return null;
}

function firstInstagram(urls: string[]): { url: string; username: string } | null {
  for (const u of urls) {
    const c = cleanInstagram(u);
    if (c) return c;
  }
  return null;
}

// ---------- endpoint ----------

export async function POST(req: NextRequest) {
  let input: Partial<LeadInput>;
  try {
    input = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const placeId = input.placeId?.trim();
  const name = input.name?.trim();
  if (!placeId || !name) {
    return NextResponse.json({ error: "placeId and name are required" }, { status: 400 });
  }
  const address = input.address?.trim() || null;
  const phone = input.phone?.trim() || null;
  const addressQuery = address ?? "";

  try {
    // 1) Facebook: use the one from the sheet if it's valid
    const fbInput = normalizeUrl(input.facebook);
    let facebook: string | null = fbInput ? cleanFacebook(fbInput) : null;

    // 2) Website: use the one from the sheet, or look it up from the Google Maps place ID
    let website = normalizeUrl(input.website);
    if (!website) {
      const maps = await runApify("compass/crawler-google-places", {
        startUrls: [{ url: `https://www.google.com/maps/place/?q=place_id:${placeId}` }],
        maxCrawledPlacesPerSearch: 1,
        language: "en",
      });
      website = normalizeUrl(maps[0]?.website);
    }

    // Some Maps listings put the Facebook page in the website field
    if (website && hostOf(website)?.endsWith("facebook.com")) {
      facebook = facebook ?? cleanFacebook(website);
      website = null;
    }

    // 3) In parallel: crawl the website for emails and socials, and search Google for socials
    const [siteItems, searchItems] = await Promise.all([
      website ? runApify("vdrmota/contact-info-scraper", { startUrls: [{ url: website }] }) : Promise.resolve([]),
      runApify("apify/google-search-scraper", {
        queries: `${name} ${addressQuery} facebook\n${name} ${addressQuery} instagram`,
        resultsPerPage: 10,
        maxPagesPerQuery: 1,
      }),
    ]);

    const siteUrls = allUrls(siteItems);
    const searchUrls = allUrls(searchItems);
    facebook = facebook ?? firstFacebook(siteUrls) ?? firstFacebook(searchUrls);
    const ig = firstInstagram(siteUrls) ?? firstInstagram(searchUrls);

    // 4) Email, in priority order: website, then Facebook page, then Instagram business email
    let email = pickEmail(allEmails(siteItems), website);
    let emailSource: "website" | "facebook" | "instagram" | null = email ? "website" : null;

    if (!email && (facebook || ig)) {
      const [fbItems, igItems] = await Promise.all([
        facebook ? runApify("apify/facebook-pages-scraper", { startUrls: [{ url: facebook }] }) : Promise.resolve([]),
        ig ? runApify("apify/instagram-profile-scraper", { usernames: [ig.username] }) : Promise.resolve([]),
      ]);

      const fbEmail = pickEmail(allEmails(fbItems), website);
      if (fbEmail) {
        email = fbEmail;
        emailSource = "facebook";
      } else {
        const igEmail = pickEmail(
          igItems.flatMap((i: any) => [i.businessEmail, ...allEmails(i.biography)]).filter(Boolean),
          website
        );
        if (igEmail) {
          email = igEmail;
          emailSource = "instagram";
        }
      }
    }

    return NextResponse.json({
      placeId,
      name,
      address,
      phone,
      website,
      email,
      emailSource,
      facebook,
      instagram: ig?.url ?? null,
    });
  } catch (err: any) {
    console.error("[enrich-lead]", placeId, err);
    return NextResponse.json({ error: "Enrichment failed", placeId }, { status: 500 });
  }
}
