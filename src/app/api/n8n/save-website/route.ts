import { NextResponse } from 'next/server';
import { v2 as cloudinary } from 'cloudinary';
import { db } from '@/lib/firebase';
import { doc, updateDoc, setDoc, getDoc } from 'firebase/firestore';

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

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

function applyCloudinaryTransform(url: string, transform: string) {
  if (!url) return "";
  if (url.includes("res.cloudinary.com") && url.includes("/upload/")) {
    return url.replace(/\/upload\/(?:[^/]+\/)?v/, `/upload/${transform}/v`);
  }
  return url;
}

async function uploadToCloudinary(
  source: string,
  publicId: string,
  transform: string
): Promise<string | null> {
  try {
    const res = await cloudinary.uploader.upload(source, {
      folder: "nexpetcare-demos",
      public_id: publicId,
      overwrite: true,
      resource_type: "image",
    });
    return applyCloudinaryTransform(res.secure_url, transform);
  } catch {
    return null;
  }
}

export async function POST(req: Request) {
  try {
    const {
      email,
      aiData,
      logoUrl,
      forcedPrimaryColor,
      heroImageBase64 = "",
      realPhotos = [],
      realReviews = [],
      lat,
      lng
    } = await req.json();

    if (!email || !aiData) {
      return NextResponse.json({ success: false, error: "Missing data" }, { status: 400 });
    }

    const docId = email.toLowerCase().trim();
    const leadDocRef = doc(db, "websites", docId);
    const leadDocSnap = await getDoc(leadDocRef);

    let realPhone = "Contact Us";
    let realFacebook = "#";
    let realInstagram = "#";
    let realAddress = aiData.address || "";
    let dbPhotos: string[] = Array.isArray(realPhotos) ? realPhotos : [];
    let dbReviews: any[] = Array.isArray(realReviews) ? realReviews : [];
    let dbLat = lat || "";
    let dbLng = lng || "";

    if (leadDocSnap.exists()) {
      const dbData = leadDocSnap.data();

      if (dbData.Phone) realPhone = dbData.Phone;
      else if (dbData.facebookphone) realPhone = dbData.facebookphone;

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
        dbPhotos = dbData.imageUrls;
      }

      if (dbReviews.length === 0 && Array.isArray(dbData.reviews)) {
        dbReviews = dbData.reviews;
      }

      if (!dbLat && dbData.latitude) dbLat = dbData.latitude;
      if (!dbLng && dbData.longitude) dbLng = dbData.longitude;
    }

    const phoneHref = realPhone !== "Contact Us" ? `tel:${realPhone.replace(/[^0-9+]/g, '')}` : "#contact";

    // Enforce contrast-safe primary color
    let pColor = (forcedPrimaryColor || aiData.primaryColor || "#0F766E").trim().toUpperCase();
    if (["#FFFFFF", "#FFFFFE", "#000000", "#010101"].includes(pColor)) {
      pColor = "#0F766E";
    }

    const darkText = "#1e0c05";
    const mutedText = "#625b5b";
    const bgLight = "#ffffff";
    const bgOffWhite = "#faf3ec";
    const btnTextColor = getContrastColor(pColor);
    const darkBgIconColor = isDarkColor(pColor) ? "#ffffff" : pColor;

    // Generate unique short slug
    const cleanName = aiData.businessName.replace(/[^a-zA-Z0-9 ]/g, "").trim().toLowerCase();
    const words = cleanName.split(/\s+/);
    let baseSlug = words.slice(0, 2).join("-") || "petcare";
    let finalSlug = baseSlug;
    let count = 1;

    while (true) {
      const slugSnap = await getDoc(doc(db, "websites", finalSlug));
      if (!slugSnap.exists()) break;
      finalSlug = `${baseSlug}-${count}`;
      count++;
    }

    // Parallel Cloudinary uploads: 1 generated AI hero + up to 6 real salon/pet photos
    const heroUploadPromise = heroImageBase64
      ? uploadToCloudinary(
          `data:image/png;base64,${heroImageBase64}`,
          `${finalSlug}-hero`,
          "f_auto,q_auto:good,c_limit,w_1600"
        )
      : Promise.resolve(null);

    const candidatePhotos = dbPhotos
      .filter((u) => typeof u === "string" && u.startsWith("http"))
      .slice(0, 6);

    const photoUploadPromises = candidatePhotos.map((url, idx) =>
      uploadToCloudinary(
        url,
        `${finalSlug}-pet-${idx + 1}`,
        "f_auto,q_auto:good,c_fill,g_auto,w_800,h_600"
      )
    );

    const [uploadedHeroUrl, ...uploadedPhotoResults] = await Promise.all([
      heroUploadPromise,
      ...photoUploadPromises,
    ]);

    const optimizedHero = uploadedHeroUrl || "https://nexpetcare.com/demowebsite/homepageimage.avif";
    const validRealPhotos = uploadedPhotoResults.filter((u): u is string => Boolean(u));

    const fallbackSlider = [
      "https://nexpetcare.com/demowebsite/1.avif",
      "https://nexpetcare.com/demowebsite/2.avif",
      "https://nexpetcare.com/demowebsite/3.avif",
      "https://nexpetcare.com/demowebsite/4.avif",
      "https://nexpetcare.com/demowebsite/5.avif",
      "https://nexpetcare.com/demowebsite/6.avif"
    ];

    const sliderItems = (validRealPhotos.length >= 3 ? validRealPhotos : fallbackSlider).map((src, idx) => ({
      image: src,
      alt: `${aiData.businessName} Pet ${idx + 1}`,
      className: ""
    }));

    const aboutPhoto = validRealPhotos[0] || "https://nexpetcare.com/demowebsite/about.avif";
    const optimizedLogo = applyCloudinaryTransform(logoUrl, "f_auto,q_auto:good,c_limit,w_400");

    // Non-blank stats even when < 10 or 0 reviews
    const statScore = aiData.rating && String(aiData.rating).trim() !== "" ? String(aiData.rating) : "1-on-1";
    const statMax = aiData.ratingMax !== undefined ? String(aiData.ratingMax) : (statScore === "1-on-1" ? "" : "/5");
    const statLabel = aiData.reviewsLabel && String(aiData.reviewsLabel).trim() !== ""
      ? String(aiData.reviewsLabel)
      : "Gentle, Cage-Free Pet Care";

    // Real Google Map Embed
    const mapQuery = dbLat && dbLng
      ? `${dbLat},${dbLng}`
      : encodeURIComponent(`${aiData.businessName} ${realAddress}`);
    const realMapEmbed = `https://maps.google.com/maps?q=${mapQuery}&z=15&output=embed`;

    // Real reviews if available, otherwise clean local fallback
    const r1 = dbReviews[0] || {
      name: "Sarah M.",
      role: "Local Pet Parent",
      text: `“So grateful we found ${aiData.businessName}! Patient, gentle handling and our pup came home looking and smelling amazing.”`
    };
    const r2 = dbReviews[1] || {
      name: "James T.",
      role: "Dog Owner",
      text: `“Calm environment with zero rushing. You can tell they genuinely care about keeping pets comfortable the entire visit.”`
    };
    const r3 = dbReviews[2] || {
      name: "Emily R.",
      role: "Pet Owner",
      text: `“Best grooming experience we've had. Clear communication, easy scheduling, and top-notch attention to detail.”`
    };

    const safeStatsHeading = aiData.statsHeading
      ? aiData.statsHeading.replace(/`/g, '')
      : "Dedicated to Calm, Gentle Pet Care";

    const websiteOneData = {
      theme: { primaryColor: pColor },
      navbar: {
        section: { bg: bgLight, className: "" },
        logo: { src: optimizedLogo, alt: `${aiData.businessName} Logo`, className: "" },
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
        image: { src: optimizedHero, className: "", imagecolor: pColor },
        mobileImage: { src: optimizedHero, className: "", imagecolor: pColor },
        cta: { label: aiData.heroCta, href: "#contact", bg: pColor, text: btnTextColor, className: "" },
        socialProof: { stars: 5, starColor: pColor, text: aiData.socialProof, textColor: darkText, className: "" }
      },
      statsBanner: {
        section: { bg: darkText, className: "" },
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
        steps: [
          { id: "01", title: "Book your appointment", titleColor: darkText, description: "Call, text, or send a quick request to grab a time that fits your schedule.", descColor: mutedText, image: "https://nexpetcare.com/demowebsite/step1.avif", className: "" },
          { id: "02", title: "Drop off your pet", titleColor: darkText, description: "Bring your pet in at your scheduled time for calm, patient one-on-one care.", descColor: mutedText, image: "https://nexpetcare.com/demowebsite/step2.avif", className: "" },
          { id: "03", title: "Pick up a happy pet", titleColor: darkText, description: "Pick up your freshly groomed companion looking and feeling their best.", descColor: mutedText, image: "https://nexpetcare.com/demowebsite/step3.avif", className: "" }
        ]
      },
      comparison: {
        section: { bg: bgLight, className: "" },
        heading: { text: aiData.comparisonHeading, color: darkText, className: "" },
        description: { text: aiData.comparisonDesc, color: mutedText, className: "" },
        vsBadge: { bg: darkText, text: "#ffffff", className: "" },
        leftColumn: { bg: bgOffWhite, textColor: mutedText, iconColor: mutedText, offers: ["Rushed, assembly-line salon scheduling", "Harsh products that irritate sensitive skin", "Loud, stressful waiting cages", "No updates during your pet's session", "One-size-fits-all cuts", "Inconsistent results from visit to visit"], className: "" },
        rightColumn: { bg: pColor, textColor: btnTextColor, iconColor: btnTextColor, offers: ["Patient, dedicated grooming attention", "Gentle, pet-safe shampoos & coat care", "Calm, welcoming, low-stress space", "Clear communication & timely pick-up", "Grooming tailored to coat & temperament", "Consistent quality every visit"], className: "" }
      },
      reviews: {
        section: { bg: bgLight, className: "" },
        heading: { text: aiData.reviewsHeading, color: darkText, className: "" },
        description: { text: aiData.reviewsDesc, color: mutedText, className: "" },
        columns: {
          col1: [
            { type: "review", name: r1.name, role: r1.role || "Pet Owner", text: r1.text, avatar: "https://nexpetcare.com/demowebsite/person1.webp", bg: bgOffWhite, textColor: mutedText, titleColor: darkText, starColor: pColor },
            { type: "stat-numeric", score: statScore, scale: statMax, subtext: statLabel, bg: pColor, scoreColor: btnTextColor, textColor: btnTextColor, starColor: btnTextColor }
          ],
          col2: [
            { type: "review", name: r2.name, role: r2.role || "Pet Owner", text: r2.text, avatar: "https://nexpetcare.com/demowebsite/person2.webp", bg: bgOffWhite, textColor: mutedText, titleColor: darkText, starColor: pColor }
          ],
          col3: [
            { type: "stat-image", image: "https://nexpetcare.com/demowebsite/reviewcard.avif", heading: "1-on-1", subtext: "Gentle, Patient Handling", bg: pColor, textColor: btnTextColor, iconColor: btnTextColor },
            { type: "review", name: r3.name, role: r3.role || "Pet Owner", text: r3.text, avatar: "https://nexpetcare.com/demowebsite/person3.webp", bg: bgOffWhite, textColor: mutedText, titleColor: darkText, starColor: pColor }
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
        logo: { src: optimizedLogo, alt: `${aiData.businessName} Logo`, className: "" },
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
          address: realAddress,
          phone: { label: realPhone, href: phoneHref },
          email: { label: email, href: `mailto:${email}` },
          mapEmbedUrl: realMapEmbed,
          storefrontImage: { src: aboutPhoto }
        },
        copyright: `Copyright © ${new Date().getFullYear()} ${aiData.businessName}. All rights reserved.`,
        socials: { facebook: realFacebook, instagram: realInstagram }
      }
    };

    const websiteDocData = {
      slug: finalSlug,
      ownerEmail: email,
      clientName: aiData.businessName,
      isDeployed: true,
      customDomain: "",
      domainStatus: "none",
      template: "websiteOne",
      lastUpdated: new Date().toISOString(),
      websiteOneData
    };

    await setDoc(doc(db, "websites", finalSlug), websiteDocData);
    await updateDoc(leadDocRef, {
      websiteSlug: finalSlug,
      websiteGeneratedAt: new Date().toISOString()
    });

    return NextResponse.json({
      success: true,
      slug: finalSlug,
      url: `https://nexpetcare.com/${finalSlug}`,
      uploadedRealPhotosCount: validRealPhotos.length,
      customHeroGenerated: Boolean(uploadedHeroUrl),
      message: "Website configured and saved successfully."
    });
  } catch (error: any) {
    return NextResponse.json({ success: false, error: error.message }, { status: 500 });
  }
}