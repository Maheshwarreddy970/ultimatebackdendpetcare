"use client";

import { useEffect, useMemo, useState } from "react";
import { generateLogoSvg, svgToPng, downloadFile } from "@/lib/generateLogo";

export default function LogoGenerator() {
  const [template, setTemplate] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    fetch("/logo-template.svg")
      .then((res) => {
        if (!res.ok) throw new Error("Could not load logo template");
        return res.text();
      })
      .then(setTemplate)
      .catch((err) => setError(err.message));
  }, []);

  const logo = useMemo(
    () => (template ? generateLogoSvg(template, name) : ""),
    [template, name]
  );

  const fileBase =
    name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "logo";

  return (
    <div className="mx-auto flex max-w-lg flex-col gap-6 p-6">
      <input
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder="Enter your business name"
        maxLength={60}
        className="rounded-lg border px-4 py-2"
      />

      {error && <p className="text-red-600">{error}</p>}

      {logo && (
        <div
          className="rounded-xl border p-4 [&_svg]:h-auto [&_svg]:w-full"
          dangerouslySetInnerHTML={{ __html: logo }}
        />
      )}

      <div className="flex gap-3">
        <button
          disabled={!logo}
          onClick={() =>
            downloadFile(
              new Blob([logo], { type: "image/svg+xml" }),
              `${fileBase}-logo.svg`
            )
          }
          className="rounded-lg bg-black px-4 py-2 text-white disabled:opacity-40"
        >
          Download SVG
        </button>

        <button
          disabled={!logo}
          onClick={async () =>
            downloadFile(await svgToPng(logo, 1024), `${fileBase}-logo.png`)
          }
          className="rounded-lg border px-4 py-2 disabled:opacity-40"
        >
          Download PNG
        </button>
      </div>
    </div>
  );
}