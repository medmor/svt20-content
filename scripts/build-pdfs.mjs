#!/usr/bin/env node
/**
 * Build print-ready A4 PDFs for svt20-content (courses, fiches pédagogiques,
 * and figure planches) using headless Chrome/Chromium via CDP — zero npm
 * dependencies required.
 *
 * Usage:
 *   node scripts/build-pdfs.mjs [options]
 *
 * Options:
 *   --out <dir>          Output directory (default: .pdf-build)
 *   --manifest <file>    Existing manifest.json for incremental builds
 *   --filter <text>      Only process targets whose key contains <text>
 *   --force              Rebuild all matching targets even if hash unchanged
 *   --release-tag <tag>  Release tag recorded in manifest.json (default: pdfs-latest)
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

const GENERATOR_VERSION = "1.0.0";
const CDN_PREFIX = "https://medmor.github.io/svt20-content/";

const LEVEL_LABELS = {
  tc: "Tronc Commun",
  "1-bac": "1ère Année Bac",
  "2-bac": "2ème Année Bac",
};

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

function parseArgs(argv) {
  const opts = {
    outDir: path.join(REPO_ROOT, ".pdf-build"),
    manifestPath: null,
    filter: null,
    force: false,
    releaseTag: "pdfs-latest",
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--out" && argv[i + 1]) {
      opts.outDir = path.resolve(argv[++i]);
    } else if (arg === "--manifest" && argv[i + 1]) {
      opts.manifestPath = path.resolve(argv[++i]);
    } else if (arg === "--filter" && argv[i + 1]) {
      opts.filter = argv[++i];
    } else if (arg === "--force") {
      opts.force = true;
    } else if (arg === "--release-tag" && argv[i + 1]) {
      opts.releaseTag = argv[++i];
    }
  }
  return opts;
}

function escapeHtml(str = "") {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function prettifySlug(slug) {
  return slug
    .replace(/-/g, " ")
    .replace(/^\w/, (c) => c.toUpperCase());
}

function formatSubtitle(level, unitName) {
  const parts = [];
  if (level) parts.push(LEVEL_LABELS[level] || level);
  if (unitName) parts.push(unitName);
  return parts.join(" • ");
}

function buildAssetFilename(type, level, unit, slug) {
  const prefix =
    type === "course"
      ? "SVT20-Cours"
      : type === "fiche"
        ? "SVT20-Fiche"
        : "SVT20-Figures";
  const safe = `${prefix}-${level}-${unit}-${slug}`
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/-+/g, "-");
  return `${safe}.pdf`;
}

function hashFileIfExists(filePath) {
  if (!fs.existsSync(filePath)) return "missing";
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function extractLocalImagePathsFromHtml(html) {
  const paths = new Set();
  const regex = /src=["']([^"']+)["']/gi;
  let match;
  while ((match = regex.exec(html)) !== null) {
    const src = match[1];
    if (src.startsWith(CDN_PREFIX)) {
      paths.add(decodeURIComponent(src.slice(CDN_PREFIX.length)));
    } else if (src.startsWith("/svt20-content/")) {
      paths.add(decodeURIComponent(src.slice("/svt20-content/".length)));
    } else if (src.startsWith("images/")) {
      paths.add(decodeURIComponent(src));
    }
  }
  return Array.from(paths).sort();
}

function computeTargetHash(parts) {
  const hash = crypto.createHash("sha256");
  hash.update(`v=${GENERATOR_VERSION}\n`);
  for (const part of parts) {
    hash.update(String(part));
    hash.update("\n");
  }
  return hash.digest("hex").slice(0, 24);
}

function loadChapterMetadata() {
  const metaPath = path.join(REPO_ROOT, "chapters", "metadata.json");
  if (!fs.existsSync(metaPath)) return {};
  return JSON.parse(fs.readFileSync(metaPath, "utf8"));
}

function discoverTargets(metadata) {
  const chaptersRoot = path.join(REPO_ROOT, "chapters");
  const targets = [];

  const levels = fs
    .readdirSync(chaptersRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();

  for (const level of levels) {
    const levelDir = path.join(chaptersRoot, level);
    const units = fs
      .readdirSync(levelDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();

    for (const unit of units) {
      const unitDir = path.join(levelDir, unit);
      const entries = fs.readdirSync(unitDir, { withFileTypes: true });
      const defaultUnitLabel = unit.replace(/^unit-(\d+)$/, "Unité $1");

      for (const entry of entries) {
        if (!entry.isFile()) continue;

        if (entry.name.endsWith(".fiche.html")) {
          const slug = entry.name.slice(0, -".fiche.html".length);
          const metaKey = `${level}/${unit}/${slug}`;
          const meta = metadata[metaKey] || {};
          const filePath = path.join(unitDir, entry.name);
          const rawHtml = fs.readFileSync(filePath, "utf8");
          const imgRelPaths = extractLocalImagePathsFromHtml(rawHtml);
          const imgHashes = imgRelPaths.map(
            (rel) => `${rel}:${hashFileIfExists(path.join(REPO_ROOT, rel))}`
          );

          const title = meta.title || prettifySlug(slug);
          const unitName = meta.unitName || defaultUnitLabel;
          const key = `fiche/${level}/${unit}/${slug}`;

          targets.push({
            key,
            type: "fiche",
            level,
            unit,
            slug,
            title,
            subtitle: formatSubtitle(level, unitName),
            asset: buildAssetFilename("fiche", level, unit, slug),
            rawHtml,
            hash: computeTargetHash(["fiche", title, unitName, rawHtml, ...imgHashes]),
          });
        } else if (entry.name.endsWith(".html")) {
          const slug = entry.name.slice(0, -".html".length);
          const metaKey = `${level}/${unit}/${slug}`;
          const meta = metadata[metaKey] || {};
          const filePath = path.join(unitDir, entry.name);
          const rawHtml = fs.readFileSync(filePath, "utf8");
          const imgRelPaths = extractLocalImagePathsFromHtml(rawHtml);
          const imgHashes = imgRelPaths.map(
            (rel) => `${rel}:${hashFileIfExists(path.join(REPO_ROOT, rel))}`
          );

          const title = meta.title || prettifySlug(slug);
          const unitName = meta.unitName || defaultUnitLabel;
          const key = `course/${level}/${unit}/${slug}`;

          targets.push({
            key,
            type: "course",
            level,
            unit,
            slug,
            title,
            subtitle: formatSubtitle(level, unitName),
            asset: buildAssetFilename("course", level, unit, slug),
            rawHtml,
            hash: computeTargetHash(["course", title, unitName, rawHtml, ...imgHashes]),
          });
        } else if (entry.name === "figures.json") {
          const figuresData = JSON.parse(
            fs.readFileSync(path.join(unitDir, entry.name), "utf8")
          );
          for (const [slug, figList] of Object.entries(figuresData)) {
            if (!Array.isArray(figList) || figList.length === 0) continue;
            const validFigs = figList.filter((f) => f && f.figureUrl);
            if (validFigs.length === 0) continue;

            const metaKey = `${level}/${unit}/${slug}`;
            const meta = metadata[metaKey] || {};
            const title = meta.title || prettifySlug(slug);
            const unitName = meta.unitName || defaultUnitLabel;
            const key = `figures/${level}/${unit}/${slug}`;

            const imgHashes = validFigs.map((f) => {
              const url = f.figureUrl;
              if (url.startsWith(CDN_PREFIX)) {
                const rel = decodeURIComponent(url.slice(CDN_PREFIX.length));
                return `${rel}:${hashFileIfExists(path.join(REPO_ROOT, rel))}`;
              }
              return url;
            });

            targets.push({
              key,
              type: "figures",
              level,
              unit,
              slug,
              title,
              subtitle: formatSubtitle(level, unitName),
              asset: buildAssetFilename("figures", level, unit, slug),
              figures: validFigs,
              hash: computeTargetHash([
                "figures",
                title,
                unitName,
                JSON.stringify(validFigs),
                ...imgHashes,
              ]),
            });
          }
        }
      }
    }
  }

  return targets.sort((a, b) => a.key.localeCompare(b.key));
}

const BASE_PRINT_CSS = `
  @page {
    size: A4 portrait;
    margin: 14mm 14mm 16mm 14mm;
    @bottom-left {
      content: "SVT20.com";
      font-family: "Segoe UI", "DejaVu Sans", Arial, sans-serif;
      font-size: 8.5pt;
      color: #6b7280;
    }
    @bottom-right {
      content: "Page " counter(page) " / " counter(pages);
      font-family: "Segoe UI", "DejaVu Sans", Arial, sans-serif;
      font-size: 8.5pt;
      color: #6b7280;
    }
  }

  * {
    box-sizing: border-box;
    -webkit-print-color-adjust: exact !important;
    print-color-adjust: exact !important;
  }

  html, body {
    margin: 0;
    padding: 0;
    background: #ffffff !important;
    color: #111827 !important;
    font-family: "Segoe UI", Roboto, "DejaVu Sans", "Helvetica Neue", Arial, sans-serif;
    font-size: 10.5pt;
    line-height: 1.55;
  }

  .pdf-header {
    border-bottom: 2px solid #059669;
    padding-bottom: 10px;
    margin-bottom: 16px;
    break-after: avoid;
    page-break-after: avoid;
  }

  .pdf-header-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin-bottom: 4px;
    font-size: 8.5pt;
    color: #4b5563;
  }

  .pdf-brand {
    font-weight: 700;
    color: #059669;
    letter-spacing: 0.02em;
  }

  .pdf-badge {
    display: inline-block;
    padding: 2px 8px;
    border-radius: 999px;
    background: #ecfdf5;
    color: #047857;
    border: 1px solid #a7f3d0;
    font-weight: 600;
    font-size: 8pt;
  }

  .pdf-title {
    margin: 4px 0 0 0;
    font-size: 17pt;
    line-height: 1.25;
    font-weight: 700;
    color: #111827;
  }

  .pdf-content h1,
  .pdf-content h2 {
    font-size: 13.5pt;
    font-weight: 700;
    color: #dc2626;
    margin: 16px 0 6px 0;
    padding-bottom: 2px;
    border-bottom: 1px solid #fecaca;
    break-after: avoid;
    page-break-after: avoid;
    break-inside: avoid;
    page-break-inside: avoid;
  }

  .pdf-content h3 {
    font-size: 11.5pt;
    font-weight: 700;
    color: #15803d;
    margin: 13px 0 5px 0;
    break-after: avoid;
    page-break-after: avoid;
    break-inside: avoid;
    page-break-inside: avoid;
  }

  .pdf-content h4,
  .pdf-content h5,
  .pdf-content h6 {
    font-size: 10.5pt;
    font-weight: 700;
    color: #1d4ed8;
    margin: 10px 0 4px 0;
    break-after: avoid;
    page-break-after: avoid;
    break-inside: avoid;
    page-break-inside: avoid;
  }

  .pdf-content p {
    margin: 0 0 7px 0;
    orphans: 3;
    widows: 3;
    text-align: justify;
  }

  .pdf-content p.keep-with-next {
    break-after: avoid;
    page-break-after: avoid;
  }

  .pdf-content ul,
  .pdf-content ol {
    margin: 4px 0 8px 0;
    padding-left: 20px;
  }

  .pdf-content ul {
    list-style-type: disc;
  }

  .pdf-content ol {
    list-style-type: decimal;
  }

  .pdf-content li {
    margin-bottom: 4px;
    orphans: 2;
    widows: 2;
  }

  .pdf-content li > p {
    margin: 0;
    text-align: left;
  }

  .pdf-content figure,
  .pdf-content .image {
    margin: 10px auto;
    text-align: center;
    break-inside: avoid;
    page-break-inside: avoid;
  }

  .pdf-content img {
    display: block;
    max-width: 100% !important;
    max-height: 215mm !important;
    height: auto !important;
    margin: 8px auto;
    border: 1px solid #d1d5db;
    border-radius: 4px;
    break-inside: avoid;
    page-break-inside: avoid;
  }

  .pdf-content .print-unwrapped,
  .pdf-content .overflow-scroll {
    overflow: visible !important;
    width: 100% !important;
    max-width: 100% !important;
  }

  .pdf-content table {
    width: 100% !important;
    max-width: 100% !important;
    border-collapse: collapse;
    margin: 10px 0 12px 0;
    font-size: 9.5pt;
    line-height: 1.4;
    table-layout: auto;
  }

  .pdf-content table.table-compact {
    font-size: 8.5pt;
  }

  .pdf-content table.table-keep {
    break-inside: avoid;
    page-break-inside: avoid;
  }

  .pdf-content table thead {
    display: table-header-group;
  }

  .pdf-content table thead td,
  .pdf-content table thead th {
    background-color: #f3f4f6 !important;
    font-weight: 700;
  }

  .pdf-content table tr {
    break-inside: avoid;
    page-break-inside: avoid;
  }

  .pdf-content table td,
  .pdf-content table th {
    border: 1px solid #374151;
    padding: 5px 7px;
    vertical-align: top;
    word-wrap: break-word;
    overflow-wrap: break-word;
  }

  .pdf-content table.table-compact td,
  .pdf-content table.table-compact th {
    padding: 3px 4px;
    text-align: center;
  }

  .pdf-content table td p,
  .pdf-content table th p {
    margin: 0 0 4px 0;
    text-align: left;
  }

  .pdf-content table td p:last-child,
  .pdf-content table th p:last-child {
    margin-bottom: 0;
  }

  .pdf-content table ul,
  .pdf-content table ol {
    margin: 2px 0;
    padding-left: 16px;
  }

  .pdf-content a {
    color: #1d4ed8;
    text-decoration: none;
  }

  .pdf-content blockquote {
    margin: 8px 0;
    padding: 6px 12px;
    border-left: 3px solid #059669;
    background: #f9fafb;
    break-inside: avoid;
    page-break-inside: avoid;
  }
`;

const CLIENT_DOM_ENHANCER_SCRIPT = `
  (function () {
    const root = document.querySelector(".pdf-content");
    if (root) {
      root.querySelectorAll("script, style, iframe, noscript, ins.adsbygoogle, .adsbygoogle, [data-ad-slot]").forEach((el) => el.remove());

      root.querySelectorAll("img[onerror]").forEach((img) => {
        const next = img.nextElementSibling;
        if (next && next.tagName === "DIV" && /indisponible/i.test(next.textContent || "")) {
          next.remove();
        }
        img.removeAttribute("onerror");
      });

      root.querySelectorAll(".overflow-scroll, .overflow-x-auto, .overflow-auto").forEach((el) => {
        el.classList.add("print-unwrapped");
      });

      root.querySelectorAll("table").forEach((table) => {
        table.removeAttribute("width");
        if (table.style.minWidth) table.style.minWidth = "";
        if (table.style.width && /px$/i.test(table.style.width)) table.style.width = "";

        table.querySelectorAll("col").forEach((col) => {
          col.removeAttribute("width");
          if (col.style.minWidth) col.style.minWidth = "";
          if (col.style.width && /px$/i.test(col.style.width)) col.style.width = "";
        });

        table.querySelectorAll("td, th").forEach((cell) => {
          cell.removeAttribute("width");
          if (cell.style.width && /px$/i.test(cell.style.width)) cell.style.width = "";
          if (cell.style.minWidth) cell.style.minWidth = "";
        });

        const rows = Array.from(table.querySelectorAll("tr"));
        const maxCols = rows.reduce((max, row) => {
          const colCount = Array.from(row.cells).reduce(
            (sum, cell) => sum + (parseInt(cell.getAttribute("colspan") || "1", 10) || 1),
            0
          );
          return Math.max(max, colCount);
        }, 0);

        if (maxCols >= 8) table.classList.add("table-compact");

        if (rows.length <= 6) {
          table.classList.add("table-keep");
        } else {
          table.classList.add("table-split");
          const existingThead = table.querySelector("thead");
          const tbody = table.querySelector("tbody");
          const firstRow = rows[0];
          if (!existingThead && tbody && firstRow && firstRow.parentElement === tbody) {
            const cells = Array.from(firstRow.cells);
            const hasRowspan = cells.some(
              (cell) => (parseInt(cell.getAttribute("rowspan") || "1", 10) || 1) > 1
            );
            const nonEmptyCells = cells.filter(
              (cell) => cell.textContent.replace(/\\u00a0/g, "").trim().length > 0
            );
            const looksLikeHeader =
              cells.length >= 2 &&
              nonEmptyCells.length >= 2 &&
              !hasRowspan &&
              nonEmptyCells.every((cell) => cell.tagName === "TH" || Boolean(cell.querySelector("strong, b")));
            if (looksLikeHeader) {
              const thead = document.createElement("thead");
              thead.appendChild(firstRow);
              table.insertBefore(thead, tbody);
            }
          }
        }
      });

      root.querySelectorAll("p").forEach((p) => {
        const next = p.nextElementSibling;
        if (!next) return;
        const isMediaNext =
          next.tagName === "IMG" ||
          next.tagName === "FIGURE" ||
          next.tagName === "TABLE" ||
          Boolean(next.querySelector(":scope > table, :scope > img, :scope > figure"));
        if (!isMediaNext) return;
        const text = (p.textContent || "").trim();
        if (text.length > 0 && (text.length <= 160 || text.endsWith(":"))) {
          p.classList.add("keep-with-next");
        }
      });
    }

    window.__waitForPdfReady = async function () {
      const imgs = Array.from(document.images || []);
      await Promise.race([
        Promise.all(
          imgs.map(
            (img) =>
              new Promise((resolve) => {
                if (img.complete) return resolve();
                img.addEventListener("load", resolve, { once: true });
                img.addEventListener("error", resolve, { once: true });
              })
          )
        ),
        new Promise((resolve) => setTimeout(resolve, 15000)),
      ]);
      if (document.fonts && document.fonts.ready) {
        await document.fonts.ready;
      }
      return imgs.length;
    };
  })();
`;

function rewriteCdnToLocal(html, localOrigin) {
  return html
    .replaceAll(CDN_PREFIX, `${localOrigin}/`)
    .replaceAll('src="/svt20-content/', `src="${localOrigin}/`)
    .replaceAll("src='/svt20-content/", `src='${localOrigin}/`);
}

function buildHtmlForTarget(target, localOrigin) {
  const safeTitle = escapeHtml(target.title);
  const safeSubtitle = escapeHtml(target.subtitle);

  if (target.type === "figures") {
    const pagesHtml = target.figures
      .map((fig, index) => {
        const figTitle = escapeHtml(fig.title || `Planche ${index + 1}`);
        const figUrl = escapeHtml(rewriteCdnToLocal(fig.figureUrl, localOrigin));
        const isLast = index === target.figures.length - 1;
        return `
          <section class="planche-page${isLast ? " is-last" : ""}">
            <div class="planche-header">
              <span class="planche-meta">SVT20.com${safeSubtitle ? ` · ${safeSubtitle}` : ""} — ${safeTitle}</span>
              <span class="planche-num">${figTitle} (${index + 1}/${target.figures.length})</span>
            </div>
            <div class="planche-img-wrap">
              <img src="${figUrl}" alt="${figTitle}" loading="eager" />
            </div>
          </section>
        `;
      })
      .join("\n");

    return `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="utf-8" />
  <title>SVT20 - Figures - ${safeTitle}</title>
  <style>
    @page { size: A4 portrait; margin: 6mm; }
    * { box-sizing: border-box; -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }
    html, body { margin: 0; padding: 0; background: #ffffff !important; color: #111827 !important; font-family: "Segoe UI", Roboto, "DejaVu Sans", Arial, sans-serif; }
    .planche-page { width: 100%; height: 283mm; display: flex; flex-direction: column; break-after: page; page-break-after: always; break-inside: avoid; page-break-inside: avoid; }
    .planche-page.is-last { break-after: auto; page-break-after: auto; }
    .planche-header { display: flex; justify-content: space-between; align-items: center; gap: 8px; padding: 0 2mm 2mm 2mm; border-bottom: 1px solid #e5e7eb; font-size: 8pt; color: #4b5563; flex: 0 0 auto; }
    .planche-num { font-weight: 600; color: #059669; white-space: nowrap; }
    .planche-img-wrap { flex: 1 1 auto; min-height: 0; display: flex; align-items: center; justify-content: center; padding-top: 2mm; }
    .planche-img-wrap img { max-width: 100%; max-height: 100%; width: auto; height: auto; object-fit: contain; display: block; }
  </style>
</head>
<body>
  ${pagesHtml}
  <script>${CLIENT_DOM_ENHANCER_SCRIPT}</script>
</body>
</html>`;
  }

  const badgeLabel = target.type === "fiche" ? "Fiche pédagogique" : "Cours SVT";
  const bodyHtml = rewriteCdnToLocal(target.rawHtml, localOrigin);

  return `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="utf-8" />
  <title>SVT20 - ${escapeHtml(badgeLabel)} - ${safeTitle}</title>
  <style>${BASE_PRINT_CSS}</style>
</head>
<body>
  <header class="pdf-header">
    <div class="pdf-header-top">
      <span class="pdf-brand">SVT20.com${safeSubtitle ? ` &nbsp;·&nbsp; ${safeSubtitle}` : ""}</span>
      <span class="pdf-badge">${escapeHtml(badgeLabel)}</span>
    </div>
    <h1 class="pdf-title">${safeTitle}</h1>
  </header>
  <main class="pdf-content">
    ${bodyHtml}
  </main>
  <script>${CLIENT_DOM_ENHANCER_SCRIPT}</script>
</body>
</html>`;
}

function findChromeBinary() {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) {
    return process.env.CHROME_PATH;
  }
  const candidates = [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    "No Chrome/Chromium/Edge binary found. Set CHROME_PATH environment variable."
  );
}

function startLocalServer(getCurrentHtml) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      try {
        const url = new URL(req.url || "/", "http://127.0.0.1");
        if (url.pathname === "/__render") {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(getCurrentHtml());
          return;
        }

        const relPath = decodeURIComponent(url.pathname).replace(/^\/+/, "");
        const absPath = path.resolve(REPO_ROOT, relPath);
        if (!absPath.startsWith(REPO_ROOT) || !fs.existsSync(absPath) || fs.statSync(absPath).isDirectory()) {
          res.writeHead(404);
          res.end("Not found");
          return;
        }

        const ext = path.extname(absPath).toLowerCase();
        res.writeHead(200, {
          "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
        });
        fs.createReadStream(absPath).pipe(res);
      } catch (err) {
        res.writeHead(500);
        res.end(String(err));
      }
    });

    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, origin: `http://127.0.0.1:${port}` });
    });
  });
}

async function launchChromeCdp(chromePath) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "svt20-pdf-chrome-"));
  const args = [
    "--headless=new",
    "--disable-gpu",
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--disable-extensions",
    "--disable-background-networking",
    "--remote-debugging-port=0",
    `--user-data-dir=${userDataDir}`,
    "about:blank",
  ];

  const proc = spawn(chromePath, args, { stdio: ["ignore", "pipe", "pipe"] });

  const debugPort = await new Promise((resolve, reject) => {
    let stderrBuf = "";
    const timeout = setTimeout(() => {
      reject(new Error(`Timed out waiting for Chrome DevTools port.\n${stderrBuf}`));
    }, 20000);

    proc.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString();
      const match = stderrBuf.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
      if (match) {
        clearTimeout(timeout);
        resolve(Number(match[1]));
      }
    });

    proc.on("exit", (code) => {
      clearTimeout(timeout);
      reject(new Error(`Chrome exited early with code ${code}.\n${stderrBuf}`));
    });
  });

  // Fetch page WebSocket target
  const targetsRes = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
  const targets = await targetsRes.json();
  const pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
  if (!pageTarget) {
    throw new Error("Could not locate Chrome page debugging target.");
  }

  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });

  let nextId = 1;
  const pending = new Map();
  const eventListeners = new Map();

  ws.addEventListener("message", (event) => {
    const msg = JSON.parse(typeof event.data === "string" ? event.data : event.data.toString());
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else resolve(msg.result);
    } else if (msg.method && eventListeners.has(msg.method)) {
      const listeners = eventListeners.get(msg.method);
      eventListeners.delete(msg.method);
      listeners.forEach((fn) => fn(msg.params));
    }
  });

  function send(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  function waitForEvent(method, timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for CDP event ${method}`));
      }, timeoutMs);
      const list = eventListeners.get(method) || [];
      list.push((params) => {
        clearTimeout(timer);
        resolve(params);
      });
      eventListeners.set(method, list);
    });
  }

  await send("Page.enable");
  await send("Runtime.enable");

  async function close() {
    try {
      ws.close();
    } catch {}
    try {
      proc.kill();
    } catch {}
    await new Promise((r) => setTimeout(r, 300));
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch {}
  }

  return { send, waitForEvent, close };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const metadata = loadChapterMetadata();
  let targets = discoverTargets(metadata);

  if (opts.filter) {
    targets = targets.filter((t) => t.key.includes(opts.filter));
  }

  let existingManifest = { items: {} };
  if (opts.manifestPath && fs.existsSync(opts.manifestPath)) {
    try {
      existingManifest = JSON.parse(fs.readFileSync(opts.manifestPath, "utf8"));
    } catch (err) {
      console.warn("Could not parse existing manifest, rebuilding all:", err.message);
    }
  }
  const existingItems = existingManifest.items || {};

  const toBuild = [];
  const nextItems = {};

  for (const target of targets) {
    const prev = existingItems[target.key];
    if (!opts.force && prev && prev.hash === target.hash && prev.asset === target.asset) {
      nextItems[target.key] = prev;
    } else {
      toBuild.push(target);
    }
  }

  // If filtering locally, preserve other existing items from manifest
  if (opts.filter) {
    for (const [key, value] of Object.entries(existingItems)) {
      if (!nextItems[key] && !targets.some((t) => t.key === key)) {
        nextItems[key] = value;
      }
    }
  }

  fs.mkdirSync(opts.outDir, { recursive: true });

  console.log(
    `Discovered ${targets.length} PDF targets: ${toBuild.length} to build, ${targets.length - toBuild.length} unchanged.`
  );

  const builtFiles = [];

  if (toBuild.length > 0) {
    const chromePath = findChromeBinary();
    console.log(`Using Chrome: ${chromePath}`);

    let currentHtml = "";
    const { server, origin } = await startLocalServer(() => currentHtml);
    const cdp = await launchChromeCdp(chromePath);

    try {
      for (let i = 0; i < toBuild.length; i++) {
        const target = toBuild[i];
        currentHtml = buildHtmlForTarget(target, origin);

        const loadPromise = cdp.waitForEvent("Page.loadEventFired", 25000);
        await cdp.send("Page.navigate", { url: `${origin}/__render?i=${i}` });
        await loadPromise;

        await cdp.send("Runtime.evaluate", {
          expression: "window.__waitForPdfReady && window.__waitForPdfReady()",
          awaitPromise: true,
        });

        const { data } = await cdp.send("Page.printToPDF", {
          printBackground: true,
          preferCSSPageSize: true,
          displayHeaderFooter: false,
        });

        const pdfBuffer = Buffer.from(data, "base64");
        const outPath = path.join(opts.outDir, target.asset);
        fs.writeFileSync(outPath, pdfBuffer);

        nextItems[target.key] = {
          asset: target.asset,
          hash: target.hash,
          size: pdfBuffer.length,
          updatedAt: new Date().toISOString(),
        };
        builtFiles.push(target.asset);

        const kb = (pdfBuffer.length / 1024).toFixed(0);
        console.log(`  [${i + 1}/${toBuild.length}] ${target.asset} (${kb} KB)`);
      }
    } finally {
      await cdp.close();
      server.close();
    }
  }

  // Sort manifest keys deterministically
  const sortedItems = {};
  for (const key of Object.keys(nextItems).sort()) {
    sortedItems[key] = nextItems[key];
  }

  const manifestObj = {
    version: GENERATOR_VERSION,
    releaseTag: opts.releaseTag,
    generatedAt: new Date().toISOString(),
    count: Object.keys(sortedItems).length,
    items: sortedItems,
  };

  const manifestOutPath = path.join(opts.outDir, "manifest.json");
  fs.writeFileSync(manifestOutPath, JSON.stringify(manifestObj, null, 2) + "\n", "utf8");

  const changedOutPath = path.join(opts.outDir, "changed-files.txt");
  fs.writeFileSync(changedOutPath, builtFiles.join("\n") + (builtFiles.length ? "\n" : ""), "utf8");

  console.log(`Done. Built ${builtFiles.length} PDF(s). Manifest written to ${manifestOutPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
