// scripts/prepare-template.mjs
// Removes the traced "Pet Grooming" lettering and adds an editable
// <text id="business-name"> placeholder in its place.
//
// Run from the project root: node scripts/prepare-template.mjs

import { readFileSync, writeFileSync } from "node:fs";

const INPUT = process.argv[2] ?? "scripts/source-logo.svg";
const OUTPUT = process.argv[3] ?? "public/logo-template.svg";

// Area of the title on the 626 x 626 canvas. A brown shape that sits
// entirely inside this box is part of the lettering.
const TITLE_BOX = { minX: 100, maxX: 530, minY: 40, maxY: 245 };

const PLACEHOLDER =
  '<text id="business-name" x="313" y="165" text-anchor="middle" ' +
  'font-family="Arial Rounded MT Bold, Arial, sans-serif" ' +
  'font-weight="700" font-size="72" fill="#5C3025">Pet Grooming</text>';

function getTranslate(tag) {
  const m = tag.match(/transform="translate\(\s*(-?[\d.]+)[\s,]+(-?[\d.]+)\s*\)"/);
  return m ? [Number(m[1]), Number(m[2])] : [0, 0];
}

// Bounding box from absolute M/C/Z coordinates (the format VTracer writes).
// Bezier control points lie inside each curve's hull, so the box is slightly
// generous, which is fine for this check.
function getBounds(tag) {
  const d = tag.match(/\sd="([^"]+)"/)?.[1];
  if (!d) return null;
  const [tx, ty] = getTranslate(tag);
  const nums = (d.match(/-?\d*\.?\d+/g) ?? []).map(Number);

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i + 1 < nums.length; i += 2) {
    const x = nums[i] + tx;
    const y = nums[i + 1] + ty;
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
  }
  return { minX, minY, maxX, maxY };
}

// Dark brown: the colour family VTracer used for the lettering.
// Excludes the orange, cream and near-black dog shapes.
function isBrown(hex) {
  const r = parseInt(hex.slice(0, 2), 16);
  const g = parseInt(hex.slice(2, 4), 16);
  const b = parseInt(hex.slice(4, 6), 16);
  const spread = r - b;
  return r >= 40 && r <= 130 && g < r && b < g && spread >= 25 && spread <= 90;
}

function insideTitleBox(b) {
  return (
    b.minX >= TITLE_BOX.minX &&
    b.maxX <= TITLE_BOX.maxX &&
    b.minY >= TITLE_BOX.minY &&
    b.maxY <= TITLE_BOX.maxY
  );
}

const source = readFileSync(INPUT, "utf8");
let removed = 0;

let output = source.replace(/<path\b[^>]*\/>/g, (tag) => {
  const fill = tag.match(/fill="#([0-9a-fA-F]{6})"/)?.[1];
  const bounds = getBounds(tag);
  if (fill && bounds && isBrown(fill) && insideTitleBox(bounds)) {
    removed++;
    return "";
  }
  return tag;
});

output = output.replace("</svg>", `  ${PLACEHOLDER}\n</svg>`);
writeFileSync(OUTPUT, output);

console.log(`Removed ${removed} title shapes. Wrote ${OUTPUT}`);