import { NextResponse } from 'next/server';
import { db } from '@/lib/firebase';
import { doc, setDoc, getDoc } from 'firebase/firestore';
import { ensureLead } from '@/lib/ensure-lead';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
const SITE_ORIGIN = "https://nexpetcare.com";

// Used when the lead has no logo
const DUMMY_LOGO = "/dummylogo.png";
const DUMMY_PRIMARY = "#FDD459";
const DUMMY_SECONDARY = "#462518";

// Used only when a real logo exists but none of its colors are usable (white/black/gray)
const FALLBACK_PRIMARY = "#0F766E";

// ---------------------------------------------------------------------------
// Color helpers
// ---------------------------------------------------------------------------
function getContrastColor(hexColor: string) {
  if (!hexColor) return "#ffffff";
  const hex = hexColor.replace('#', '');
  const r = parseInt(hex.substr(0, 2), 16) || 0;
  const g = parseInt(hex.substr(2, 2), 16) || 0;
  const b = parseInt(hex.substr(4, 2), 16) || 0;
  const yiq = ((r * 299) + (g * 587) + (b * 114)) / 1000;
  return (yiq >= 128) ? "#1e0c05" : "#ffffff";
}

function isDarkColor(hexColor: string) {
  if (!hexColor) return false;
  const hex = hexColor.replace('#', '');
  const r = parseInt(hex.substr(0, 2), 16) || 0;
  const g = parseInt(hex.substr(2, 2), 16) || 0;
  const b = parseInt(hex.substr(4, 2), 16) || 0;
  const yiq = ((r * 299) + (g * 587) + (b * 114)) / 1000;
  return yiq < 128;
}

function initialsAvatar(name: string, bgHex: string) {
  const cleanBg = bgHex.replace('#', '');
  return `https://ui-avatars.com/api/?name=${encodeURIComponent(name || "Pet Owner")}&background=${cleanBg}&color=ffffff&size=128&bold=true`;
}

type RGB = [number, number, number];

function hexToRgb(value: unknown): RGB | null {
  const m = String(value ?? "").trim().replace(/^#/, "").match(/^([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (!m) return null;
  const h = m[1].length === 3 ? m[1].split("").map((x) => x + x).join("") : m[1];
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)) as RGB;
}

function rgbToHex(rgb: number[]) {
  return "#" + rgb
    .map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
}

function contrastOnWhite([r, g, b]: number[]) {
  const [rs, gs, bs] = [r, g, b].map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 1.05 / (0.2126 * rs + 0.7152 * gs + 0.0722 * bs + 0.05);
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

// First usable color from the list, darkened until it has >= 4.5:1 contrast on white
function pickBrandColor(candidates: unknown[]): string | null {
  for (const c of candidates) {
    let rgb = hexToRgb(c);
    if (!rgb || !isBrandColor(rgb)) continue;
    for (let i = 0; i < 25 && contrastOnWhite(rgb) < 4.5; i++) {
      rgb = rgb.map((v) => v * 0.93) as RGB;
    }
    return rgbToHex(rgb);
  }
  return null;
}

function isUsableLogo(value: unknown): value is string {
  return typeof value === "string" && /^(https?:\/\/|\/)/i.test(value.trim());
}

// ---------------------------------------------------------------------------
// Route
// ---------------------------------------------------------------------------
export async function POST(req: Request) {
  try {
    const body = (await req.json()) ?? {};
    const {
      aiData,
      realPhotos = [],
      realReviews = [],
      hoursSummary = "",
      lat,
      lng,
      force = false // pass force: true to regenerate even if the lead already has a website
    } = body;

    const email = [
      body.email, body.FinalEmail, body.finalEmail, body.Email,
      body.leadData?.FinalEmail, body.leadData?.Email
    ].find((v) => typeof v === "string" && v.includes("@"));

    if (!email) {
      return NextResponse.json(
        { success: false, error: "Missing email", receivedKeys: Object.keys(body) },
        { status: 400 }
      );
    }
    if (!aiData || typeof aiData !== "object") {
      return NextResponse.json(
        { success: false, error: "Missing aiData", receivedKeys: Object.keys(body) },
        { status: 400 }
      );
    }

    // -----------------------------------------------------------------------
    // 1. Make sure the lead exists (push it from the sheet row if not), skip ignored leads
    // -----------------------------------------------------------------------
    // Sheet row from n8n (leadData) plus logo/colors sent at the top level
    const sheet: Record<string, any> = {
      ...(body.leadData && typeof body.leadData === "object" ? body.leadData : {}),
      ...Object.fromEntries(
        ["logoUrl", "primary", "secondary", "tertiary"]
          .filter((k) => typeof body[k] === "string" && body[k].trim() !== "")
          .map((k) => [k, body[k].trim()])
      )
    };

    const lead = await ensureLead(email, sheet);

    if (lead.status === "ignored") {
      return NextResponse.json({
        success: true,
        skipped: true,
        status: "ignored",
        reason: "Email is on the ignore list",
        email: lead.docId
      });
    }

    const docId = lead.docId;
    const leadDocRef = doc(db, "websites", docId);

    // Firestore wins, but fields it has empty (e.g. a stub doc from an earlier run) are filled from the sheet row
    const dbData: Record<string, any> = { ...lead.data };
    const filled: Record<string, any> = {};
    const isEmpty = (v: unknown) =>
      v === undefined || v === null || (typeof v === "string" && v.trim() === "");
    for (const [k, v] of Object.entries(sheet)) {
      if (isEmpty(dbData[k]) && !isEmpty(v)) {
        dbData[k] = v;
        filled[k] = v;
      }
    }

    // -----------------------------------------------------------------------
    // 1b. Logo + palette. Priority:
    //     1) logoUrl from the sheet row (n8n)  2) logoUrl already in Firestore  3) dummy logo
    //     The colors always come from the same source as the logo.
    // -----------------------------------------------------------------------
    const sheetLogo = isUsableLogo(sheet.logoUrl) ? sheet.logoUrl.trim() : null;
    const firestoreLogo = isUsableLogo(lead.data.logoUrl) ? String(lead.data.logoUrl).trim() : null;

    const hasLogo = Boolean(sheetLogo || firestoreLogo);
    const logoSource: "sheet" | "firestore" | "dummy" = sheetLogo ? "sheet" : firestoreLogo ? "firestore" : "dummy";
    const logoUrl = sheetLogo ?? firestoreLogo ?? DUMMY_LOGO;

    const colorSource: Record<string, any> = sheetLogo ? sheet : lead.data;
    const pColor = hasLogo
      ? (pickBrandColor([colorSource.primary, colorSource.secondary, colorSource.tertiary]) ?? FALLBACK_PRIMARY)
      : DUMMY_PRIMARY;

    // Keep the lead doc in sync with the logo that is actually used
    const brandFields: Record<string, any> = {};
    if (sheetLogo) {
      brandFields.logoUrl = sheetLogo;
      for (const k of ["primary", "secondary", "tertiary"]) {
        if (!isEmpty(sheet[k])) brandFields[k] = sheet[k];
      }
    }

    // Already generated -> return the existing site, unless force is true or its logo is out of date
    let reuseSlug: string | null = null;
    if (dbData.websiteSlug) {
      const existing = await getDoc(doc(db, "websites", dbData.websiteSlug));
      if (existing.exists()) {
        const currentLogo = existing.data()?.websiteOneData?.navbar?.logo?.src;
        if (!force && currentLogo === logoUrl) {
          return NextResponse.json({
            success: true,
            skipped: true,
            alreadyExists: true,
            slug: dbData.websiteSlug,
            url: `${SITE_ORIGIN}/${dbData.websiteSlug}`
          });
        }
        reuseSlug = String(dbData.websiteSlug); // regenerate the same site in place
      }
    }

    // -----------------------------------------------------------------------
    // 2. Contact / social / media data from the lead
    // -----------------------------------------------------------------------
    let realPhone = "Contact Us";
    let realFacebook = "#";
    let realInstagram = "#";
    let realAddress = aiData.address || "";
    let dbPhotos: string[] = Array.isArray(realPhotos) ? realPhotos : [];
    const dbReviews: any[] = Array.isArray(realReviews) ? realReviews : [];
    let dbLat = lat || "";
    let dbLng = lng || "";

    if (dbData.Phone) realPhone = String(dbData.Phone);
    else if (dbData.facebookphone) realPhone = String(dbData.facebookphone);

    const fbRaw = dbData.Facebook || dbData.facebookurl || dbData.aifacebook || dbData["extracted facebook"];
    if (fbRaw && fbRaw.trim() !== "") {
      realFacebook = fbRaw.startsWith("http") ? fbRaw : `https://www.facebook.com/${fbRaw}`;
    }

    const igRaw = dbData.Instagram;
    if (igRaw && igRaw.trim() !== "") {
      realInstagram = igRaw.startsWith("http") ? igRaw : `https://${igRaw}`;
    }

    if (!realAddress || realAddress.trim() === "") {
      realAddress = dbData.Address || dbData.facebookaddress || "";
    }

    if (dbPhotos.length === 0 && Array.isArray(dbData.imageUrls)) {
      dbPhotos = dbData.imageUrls.filter(
        (u: unknown) => typeof u === "string" && u.startsWith("http") && !/streetviewpixels|fbcdn\.net/i.test(u)
      );
    }

    if (!dbLat && dbData.latitude) dbLat = dbData.latitude;
    if (!dbLng && dbData.longitude) dbLng = dbData.longitude;

    const phoneHref = realPhone !== "Contact Us" ? `tel:${realPhone.replace(/[^0-9+]/g, '')}` : "#contact";

    const businessName = String(
      aiData.businessName || dbData.Name || dbData.facebookname || "Pet Care"
    ).trim();

    // -----------------------------------------------------------------------
    // 3. Auto-approve: no logoStatus gate. Lead logo if present, else dummy logo + palette
    // -----------------------------------------------------------------------
    const darkText = "#1e0c05";
    const mutedText = "#625b5b";
    const bgLight = "#ffffff";
    const bgOffWhite = "#faf3ec";

    // (logoUrl, hasLogo and pColor are resolved in step 1b above)

    // Dark surface (stats banner, VS badge): brown from the dummy palette, otherwise the default dark
    const darkSurface = hasLogo ? darkText : DUMMY_SECONDARY;

    const btnTextColor = getContrastColor(pColor);
    const darkBgIconColor = isDarkColor(pColor) ? "#ffffff" : pColor;

    // -----------------------------------------------------------------------
    // 4. Unique short slug
    // -----------------------------------------------------------------------
    const cleanName = businessName.replace(/[^a-zA-Z0-9 ]/g, "").trim().toLowerCase();
    const words = cleanName.split(/\s+/);
    const baseSlug = words.slice(0, 2).join("-") || "petcare";

    // Regenerating an existing site (force, or its logo changed) reuses its slug instead of creating "name-1"
    let finalSlug = reuseSlug ?? baseSlug;
    let count = 1;

    while (!reuseSlug) {
      const slugSnap = await getDoc(doc(db, "websites", finalSlug));
      if (!slugSnap.exists()) break;
      finalSlug = `${baseSlug}-${count}`;
      count++;
    }

    // -----------------------------------------------------------------------
    // 5. Photos, stats, map, reviews
    // -----------------------------------------------------------------------
    const fallbackSlider = [
      "https://nexpetcare.com/demowebsite/1.avif",
      "https://nexpetcare.com/demowebsite/2.avif",
      "https://nexpetcare.com/demowebsite/3.avif",
      "https://nexpetcare.com/demowebsite/4.avif",
      "https://nexpetcare.com/demowebsite/5.avif",
      "https://nexpetcare.com/demowebsite/6.avif"
    ];

    const validDirectPhotos = dbPhotos
      .filter((u) => typeof u === "string" && u.startsWith("http"))
      .slice(0, 8);

    const sliderItems = (validDirectPhotos.length >= 3 ? validDirectPhotos : fallbackSlider).map((src, idx) => ({
      image: src,
      alt: `${businessName} Pet ${idx + 1}`,
      className: ""
    }));

    const aboutPhoto = validDirectPhotos[0] || "https://nexpetcare.com/demowebsite/about.avif";

    const statScore = aiData.rating && String(aiData.rating).trim() !== "" ? String(aiData.rating) : "1-on-1";
    const statMax = aiData.ratingMax !== undefined ? String(aiData.ratingMax) : (statScore === "1-on-1" ? "" : "/5");
    const statLabel = aiData.reviewsLabel && String(aiData.reviewsLabel).trim() !== ""
      ? String(aiData.reviewsLabel)
      : "Gentle, Cage-Free Pet Care";

    const mapQuery = dbLat && dbLng
      ? `${dbLat},${dbLng}`
      : encodeURIComponent(`${businessName} ${realAddress}`);
    const realMapEmbed = `https://maps.google.com/maps?q=${mapQuery}&z=15&output=embed`;

    const r1 = dbReviews[0] || {
      name: "Sarah M.",
      role: "Local Pet Parent",
      text: `“So grateful we found ${businessName}! Patient, gentle handling and our pup came home looking and smelling amazing.”`,
      avatar: ""
    };
    const r2 = dbReviews[1] || {
      name: "James T.",
      role: "Dog Owner",
      text: `“Calm environment with zero rushing. You can tell they genuinely care about keeping pets comfortable the entire visit.”`,
      avatar: ""
    };
    const r3 = dbReviews[2] || {
      name: "Emily R.",
      role: "Pet Owner",
      text: `“Best grooming experience we've had. Clear communication, easy scheduling, and top-notch attention to detail.”`,
      avatar: ""
    };

    const safeStatsHeading = aiData.statsHeading
      ? aiData.statsHeading.replace(/`/g, '')
      : "Dedicated to Calm, Gentle Pet Care";

    const addressWithHours = hoursSummary
      ? `${realAddress} (${hoursSummary})`
      : realAddress;

    // -----------------------------------------------------------------------
    // 6. Website data
    // -----------------------------------------------------------------------
    const websiteOneData = {
      theme: { primaryColor: pColor },
      navbar: {
        section: { bg: bgLight, className: "" },
        logo: { src: logoUrl, alt: `${businessName} Logo`, className: "" },
        styling: { linkColor: mutedText, linkHoverColor: darkText },
        cta: { label: aiData.navbarCta, href: "#contact", bg: pColor, text: btnTextColor, className: "" },
        links: [
          { label: "Home", href: "#home", icon: "Home", className: "" },
          { label: "Gallery", href: "#gallery", icon: "Calendar", className: "" },
          { label: "Services", href: "#services", icon: "Briefcase", className: "" },
          { label: "Process", href: "#process", icon: "Dog", className: "" },
          { label: "Reviews", href: "#reviews", icon: "Reviews", className: "" },
          { label: "FAQ", href: "#faq", icon: "MessageSquare", className: "" }
        ]
      },
      hero: {
        section: { bg: bgLight, className: "" },
        heading: { text: aiData.heroHeading, color: darkText, className: "" },
        description: { text: aiData.heroDesc, color: darkText, className: "" },
        image: { src: "https://nexpetcare.com/demowebsite/homepageimage.avif", className: "", imagecolor: pColor },
        mobileImage: { src: "https://nexpetcare.com/demowebsite/heropageimagesmallscreen.avif", className: "", imagecolor: pColor },
        cta: { label: aiData.heroCta, href: "#contact", bg: pColor, text: btnTextColor, className: "" },
        socialProof: { stars: 5, starColor: pColor, text: aiData.socialProof, textColor: darkText, className: "" }
      },
      statsBanner: {
        section: { bg: darkSurface, className: "" },
        heading: { text: safeStatsHeading, color: "#fdfdfd", className: "" },
        rating: {
          score: statScore,
          max: statMax,
          scoreColor: "#fdfdfd",
          stars: 5,
          starColor: darkBgIconColor,
          label: statLabel,
          labelColor: bgLight,
          className: ""
        },
        experience: {
          title: "Trusted Local Salon",
          titleColor: "#fdfdfd",
          subtitle: realAddress || "Local Pet Grooming Studio",
          subColor: bgLight,
          iconColor: darkBgIconColor,
          className: ""
        }
      },
      imageSlider: {
        section: { bg: bgLight, className: "" },
        heading: { text: aiData.sliderHeading, color: darkText, className: "" },
        description: { text: aiData.sliderDesc, color: mutedText, className: "" },
        items: sliderItems
      },
      gallery: {
        section: { bg: bgLight, className: "" },
        heading: { text: aiData.galleryHeading, color: darkText, className: "" },
        description: { text: aiData.galleryDesc, color: mutedText, className: "" },
        styling: { arrowColor: pColor, badgeBg: bgOffWhite, badgeText: darkText, className: "" },
        items: [
          { id: 1, before: "https://nexpetcare.com/demowebsite/b1.avif", after: "https://nexpetcare.com/demowebsite/a1.avif", alt: "Dog grooming", className: "" },
          { id: 2, before: "https://nexpetcare.com/demowebsite/b2.avif", after: "https://nexpetcare.com/demowebsite/a2.avif", alt: "Cat grooming", className: "" },
          { id: 3, before: "https://nexpetcare.com/demowebsite/b3.avif", after: "https://nexpetcare.com/demowebsite/a3.avif", alt: "Pet styling", className: "" }
        ]
      },
      about: {
        section: { bg: bgLight, className: "" },
        heading: { text: aiData.aboutHeading, color: darkText, className: "" },
        description: { text: aiData.aboutDesc, color: mutedText, className: "" },
        image: { src: aboutPhoto, className: "", imagecolor: pColor },
        featuresList: { features: aiData.aboutFeatures, featureColor: darkText, featureIconColor: pColor, className: "" },
        cta: { label: "Book a Visit", href: "#contact", bg: pColor, text: btnTextColor, className: "" }
      },
      services: {
        section: { bg: bgOffWhite, className: "" },
        heading: { text: aiData.servicesHeading, color: darkText, className: "" },
        description: { text: aiData.servicesDesc, color: mutedText, className: "" },
        styling: { cardBg: bgLight, cardBorder: "#ece5de", iconColor: pColor, titleColor: darkText, priceColor: darkText, className: "" },
        items: [
          { title: "Full body grooming", description: "Complete pampering from head to tail—bath, dry, trim, and style all taken care of.", priceLabel: "Full Groom", iconKey: "grooming", href: "#contact", ctaLabel: "Book Now", className: "" },
          { title: "Bath & blow dry", description: "Deep cleansing bath with gentle, pet-safe shampoo and a full fluff blow-dry.", priceLabel: "Bath & Brush", iconKey: "bath", href: "#contact", ctaLabel: "Book Now", className: "" },
          { title: "Haircut & styling", description: "Custom trims and tidy-ups tailored to your pet's coat type and comfort.", priceLabel: "Breed & Custom Trim", iconKey: "scissor", href: "#contact", ctaLabel: "Book Now", className: "" },
          { title: "Nail trimming", description: "Safe, gentle nail clipping and paw tidy to keep your pet comfortable.", priceLabel: "Walk-In & Add-On", iconKey: "nail", href: "#contact", ctaLabel: "Book Now", className: "" }
        ],
        cta: { label: "Request Pricing & Availability", href: "#contact", bg: pColor, text: btnTextColor, className: "" }
      },
      process: {
        section: { bg: bgLight, className: "" },
        heading: { text: aiData.processHeading, color: darkText, className: "" },
        description: { text: aiData.processDesc, color: mutedText, className: "" },
        styling: { lineColor: pColor, className: "" },
        steps: Array.isArray(aiData.processSteps) && aiData.processSteps.length === 3
          ? [
              {
                id: "01",
                title: aiData.processSteps[0].title,
                titleColor: darkText,
                description: aiData.processSteps[0].description,
                descColor: mutedText,
                image: "https://nexpetcare.com/demowebsite/step1.avif",
                className: ""
              },
              {
                id: "02",
                title: aiData.processSteps[1].title,
                titleColor: darkText,
                description: aiData.processSteps[1].description,
                descColor: mutedText,
                image: "https://nexpetcare.com/demowebsite/step2.avif",
                className: ""
              },
              {
                id: "03",
                title: aiData.processSteps[2].title,
                titleColor: darkText,
                description: aiData.processSteps[2].description,
                descColor: mutedText,
                image: "https://nexpetcare.com/demowebsite/step3.avif",
                className: ""
              }
            ]
          : [
              { id: "01", title: "Book your appointment", titleColor: darkText, description: "Call, text, or send a quick request to grab a time that fits your schedule.", descColor: mutedText, image: "https://nexpetcare.com/demowebsite/step1.avif", className: "" },
              { id: "02", title: "Drop off your pet", titleColor: darkText, description: "Bring your pet in at your scheduled time for calm, patient one-on-one care.", descColor: mutedText, image: "https://nexpetcare.com/demowebsite/step2.avif", className: "" },
              { id: "03", title: "Pick up a happy pet", titleColor: darkText, description: "Pick up your freshly groomed companion looking and feeling their best.", descColor: mutedText, image: "https://nexpetcare.com/demowebsite/step3.avif", className: "" }
            ]
      },
      comparison: {
        section: { bg: bgLight, className: "" },
        heading: { text: aiData.comparisonHeading, color: darkText, className: "" },
        description: { text: aiData.comparisonDesc, color: mutedText, className: "" },
        vsBadge: { bg: darkSurface, text: "#ffffff", className: "" },
        leftColumn: { bg: bgOffWhite, textColor: mutedText, iconColor: mutedText, offers: ["Rushed, assembly-line salon scheduling", "Harsh products that irritate sensitive skin", "Loud, stressful waiting cages", "No updates during your pet's session", "One-size-fits-all cuts", "Inconsistent results from visit to visit"], className: "" },
        rightColumn: { bg: pColor, textColor: btnTextColor, iconColor: btnTextColor, offers: ["Patient, dedicated grooming attention", "Gentle, pet-safe shampoos & coat care", "Calm, welcoming, low-stress space", "Clear communication & timely pick-up", "Grooming tailored to coat & temperament", "Consistent quality every visit"], className: "" }
      },
      reviews: {
        section: { bg: bgLight, className: "" },
        heading: { text: aiData.reviewsHeading, color: darkText, className: "" },
        description: { text: aiData.reviewsDesc, color: mutedText, className: "" },
        columns: {
          col1: [
            {
              type: "review",
              name: r1.name,
              role: r1.role,
              text: r1.text,
              avatar: r1.avatar || initialsAvatar(r1.name, pColor),
              bg: bgOffWhite,
              textColor: mutedText,
              titleColor: darkText,
              starColor: pColor
            },
            { type: "stat-numeric", score: statScore, scale: statMax, subtext: statLabel, bg: pColor, scoreColor: btnTextColor, textColor: btnTextColor, starColor: btnTextColor }
          ],
          col2: [
            {
              type: "review",
              name: r2.name,
              role: r2.role,
              text: r2.text,
              avatar: r2.avatar || initialsAvatar(r2.name, pColor),
              bg: bgOffWhite,
              textColor: mutedText,
              titleColor: darkText,
              starColor: pColor
            }
          ],
          col3: [
            { type: "stat-image", image: "https://nexpetcare.com/demowebsite/reviewcard.avif", heading: "1-on-1", subtext: "Gentle, Patient Handling", bg: pColor, textColor: btnTextColor, iconColor: btnTextColor },
            {
              type: "review",
              name: r3.name,
              role: r3.role,
              text: r3.text,
              avatar: r3.avatar || initialsAvatar(r3.name, pColor),
              bg: bgOffWhite,
              textColor: mutedText,
              titleColor: darkText,
              starColor: pColor
            }
          ]
        }
      },
      insights: {
        section: { bg: bgLight, className: "" },
        heading: { text: aiData.insightsHeading, color: darkText, className: "" },
        description: { text: aiData.insightsDesc, color: mutedText, className: "" },
        styling: { cardBg: bgLight, cardTitle: darkText, cardDateBg: bgOffWhite, cardDateText: mutedText, className: "" },
        items: [
          { id: 1, title: "5 Signs your pet needs grooming help", date: "Care Guide", image: "https://nexpetcare.com/demowebsite/blog1.avif", className: "" },
          { id: 2, title: "How often should you groom your dog?", date: "Care Guide", image: "https://nexpetcare.com/demowebsite/blog2.avif", className: "" },
          { id: 3, title: "Keeping your pet calm during grooming", date: "Care Guide", image: "https://nexpetcare.com/demowebsite/blog3.avif", className: "" }
        ]
      },
      faq: {
        section: { bg: bgOffWhite, className: "" },
        heading: { text: aiData.faqHeading, color: darkText, className: "" },
        description: { text: aiData.faqDesc, color: mutedText, className: "" },
        styling: { questionColor: darkText, answerColor: mutedText, iconColor: pColor, dividerColor: "#ece5de", className: "" },
        items: [
          { question: "How do you handle nervous or first-time pets?", answer: "We take a patient, gentle approach with breaks and slow introductions so your pet stays relaxed and comfortable.", className: "" },
          { question: "How long does a grooming appointment take?", answer: "Most full grooming sessions take 1.5 to 3 hours depending on coat type and size—we never rush.", className: "" },
          { question: "Is your grooming safe for senior pets?", answer: "Yes. We work gently at your senior pet's pace to keep the visit calm, safe, and low-stress.", className: "" }
        ]
      },
      contactSection: {
        section: { bg: bgLight, className: "" },
        heading: { text: aiData.contactHeading, color: darkText, className: "" },
        description: { text: aiData.contactDesc, color: mutedText, className: "" },
        button: { label: "Send Message", bg: pColor, text: btnTextColor, className: "" }
      },
      ctaSection: {
        section: { bg: bgOffWhite, className: "" },
        heading: { text: aiData.finalCtaHeading, color: darkText, className: "" },
        description: { text: aiData.finalCtaDesc, color: mutedText, className: "" },
        image: { src: "https://nexpetcare.com/demowebsite/cta.avif", className: "" },
        cta: { label: "Book Appointment", href: "#contact", bg: pColor, text: btnTextColor, className: "" }
      },
      footer: {
        section: { bg: "#fdfdfd", className: "" },
        logo: { src: logoUrl, alt: `${businessName} Logo`, className: "" },
        styling: { textColor: darkText, mutedColor: mutedText, iconBg: pColor, iconText: btnTextColor },
        disclaimer: "The information provided on this website is for general informational purposes only. Please consult with our grooming team regarding your pet's specific coat and care needs.",
        quickLinks: [
          { label: "Home", href: "#home" },
          { label: "Services", href: "#services" },
          { label: "Gallery", href: "#gallery" },
          { label: "Reviews", href: "#reviews" },
          { label: "FAQ", href: "#faq" }
        ],
        legalLinks: [
          { label: "Privacy Policy", href: "#" },
          { label: "Terms of Service", href: "#" },
          { label: "Cancellation Policy", href: "#" }
        ],
        info: {
          address: addressWithHours,
          phone: { label: realPhone, href: phoneHref },
          email: { label: email, href: `mailto:${email}` },
          mapEmbedUrl: realMapEmbed,
          storefrontImage: { src: "" }
        },
        copyright: `Copyright © ${new Date().getFullYear()} ${businessName}. All rights reserved.`,
        socials: { facebook: realFacebook, instagram: realInstagram }
      }
    };

    const websiteDocData = {
      slug: finalSlug,
      ownerEmail: email,
      clientName: businessName,
      isDeployed: true,
      customDomain: "",
      domainStatus: "none",
      template: "websiteOne",
      lastUpdated: new Date().toISOString(),
      websiteOneData
    };

    // -----------------------------------------------------------------------
    // 7. Save website + mark lead as approved / generated
    // -----------------------------------------------------------------------
    await setDoc(doc(db, "websites", finalSlug), websiteDocData);
    await setDoc(
      leadDocRef,
      {
        ...filled, // repairs stub lead docs with the missing sheet fields
        ...brandFields, // the sheet logo + colors that were actually used
        logoStatus: "approved", // auto-approved
        websiteSlug: finalSlug,
        websiteGeneratedAt: new Date().toISOString()
      },
      { merge: true }
    );

    return NextResponse.json({
      success: true,
      slug: finalSlug,
      url: `${SITE_ORIGIN}/${finalSlug}`,
      usedDummyLogo: !hasLogo,
      logoSource, // "sheet" | "firestore" | "dummy"
      logoUsed: logoUrl,
      primaryColor: pColor,
      realPhotosInjected: validDirectPhotos.length,
      realReviewsInjected: dbReviews.length,
      message: "Website configured and saved successfully."
    });
  } catch (error: any) {
    return NextResponse.json({ success: false, error: error.message }, { status: 500 });
  }
}