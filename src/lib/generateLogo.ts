const SVG_NS = "http://www.w3.org/2000/svg";
const TEXT_ID = "business-name";

export type LogoOptions = {
  /** Baseline of the name in SVG units. Default: 93% of the height. */
  textY?: number;
  /** Maximum width the name may use, in SVG units. Default: 85% of the width. */
  maxWidth?: number;
  maxFontSize?: number;
  fontFamily?: string;
  fontWeight?: number;
  color?: string;
};

function measureText(text: string, size: number, family: string, weight: number) {
  const ctx = document.createElement("canvas").getContext("2d");
  if (!ctx) return text.length * size * 0.6; // rough fallback
  ctx.font = `${weight} ${size}px ${family}`;
  return ctx.measureText(text).width;
}

/**
 * Returns a new SVG string with the business name placed on the template.
 * Runs in the browser (uses DOMParser and canvas).
 */
export function generateLogoSvg(
  templateSvg: string,
  businessName: string,
  options: LogoOptions = {}
): string {
  const {
    maxFontSize = 64,
    fontFamily = "Arial, Helvetica, sans-serif",
    fontWeight = 600,
    color = "#262435",
  } = options;

  const doc = new DOMParser().parseFromString(templateSvg, "image/svg+xml");
  const svg = doc.documentElement;
  if (doc.querySelector("parsererror") || svg.nodeName !== "svg") {
    throw new Error("Logo template is not valid SVG");
  }

  const width = parseFloat(svg.getAttribute("width") ?? "0");
  const height = parseFloat(svg.getAttribute("height") ?? "0");
  if (!svg.getAttribute("viewBox")) {
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  }

  const name = businessName.trim();
  const existing = svg.querySelector(`#${TEXT_ID}`);

  if (existing) {
    // Placeholder already in the SVG: keep its position and style, swap the text.
    existing.textContent = name;
  } else if (name) {
    const maxWidth = options.maxWidth ?? width * 0.85;
    let size = maxFontSize;
    while (size > 12 && measureText(name, size, fontFamily, fontWeight) > maxWidth) {
      size -= 2;
    }

    const label = doc.createElementNS(SVG_NS, "text");
    label.setAttribute("id", TEXT_ID);
    label.setAttribute("x", String(width / 2));
    label.setAttribute("y", String(options.textY ?? height * 0.93));
    label.setAttribute("text-anchor", "middle");
    label.setAttribute("font-family", fontFamily);
    label.setAttribute("font-size", String(size));
    label.setAttribute("font-weight", String(fontWeight));
    label.setAttribute("fill", color);
    label.textContent = name; // DOM escapes special characters for us
    svg.appendChild(label);
  }

  return new XMLSerializer().serializeToString(doc);
}

/** Converts an SVG string to a PNG blob. */
export function svgToPng(svg: string, size = 1024): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
    const img = new Image();

    img.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = size;
      canvas.height = size;
      canvas.getContext("2d")?.drawImage(img, 0, 0, size, size);
      URL.revokeObjectURL(url);
      canvas.toBlob(
        (blob) => (blob ? resolve(blob) : reject(new Error("PNG export failed"))),
        "image/png"
      );
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Could not render SVG"));
    };
    img.src = url;
  });
}

export function downloadFile(data: Blob, filename: string) {
  const url = URL.createObjectURL(data);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}