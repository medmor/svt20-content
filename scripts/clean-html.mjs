#!/usr/bin/env node
/**
 * Safe HTML clutter cleaner for svt20-content fragments.
 *
 * Cleans:
 * - Trailing <br> (and trailing &nbsp;) before </p>, </li>, </h1-6>, </td>, </th>
 *   (including right before closing inline tags like <br></strong></span></h2>).
 * - Safe leading <br> right after <p...> (never exposes a mid-paragraph plain-text <br>
 *   as :first-child while svt20 keeps `p > br:first-child { display: none; }`).
 * - Empty <p> and empty <h1>..<h6> blocks (whitespace / &nbsp; / <br> / empty spans only).
 * - Table cells (<td>/<th>): removes empty <p> children, unwraps redundant single <p>
 *   wrappers (no custom alignment/styles), normalizes empty cells to `<td>&nbsp;</td>`,
 *   and drops completely empty <tr> rows (only in tables without rowspan).
 * - CKEditor-only `data-list-item-id="..."` attributes.
 * - Re-formats via formatHtmlFragment() so output stays cleanly pretty-printed.
 *
 * Verifies on every file:
 * - Visible text (tags stripped, whitespace normalized) is 100% identical.
 * - Ordered list of <img src> URLs is 100% identical.
 *
 * Usage:
 *   node scripts/clean-html.mjs chapters/1-bac/unit-1 exercises/1-bac/1-bac-unit-1
 *   node scripts/clean-html.mjs --all
 *   node scripts/clean-html.mjs --dry-run chapters/1-bac/unit-1
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatHtmlFragment } from './format-html.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function isFullDocOrJson(html) {
  return /^\s*(?:<!doctype\b|<html\b|[\[{])/i.test(html);
}

function visibleText(html) {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractImages(html) {
  const imgs = [];
  const re = /<img\b[^>]*\bsrc=["']([^"']+)["']/gi;
  let m;
  while ((m = re.exec(html)) !== null) imgs.push(m[1]);
  return imgs;
}

function isEmptyInner(inner) {
  if (/<(?:img|figure|table|svg|iframe|video|audio|hr)\b/i.test(inner)) return false;
  const text = inner
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, '')
    .replace(/\u00a0/g, '')
    .trim();
  return text.length === 0;
}

/**
 * Strip trailing <br> and trailing &nbsp;/spaces before a block closing tag,
 * also cleaning <br> immediately inside trailing inline close tags like </strong></span>.
 */
function stripTrailingBrAndNbsp(inner) {
  let s = inner;
  let prev;
  do {
    prev = s;
    // Strip trailing <br>, &nbsp;, spaces at the very end
    s = s.replace(/(?:<br\s*\/?>|&nbsp;|\u00a0|[ \t])+$/gi, '');
    // Strip <br> right before trailing closing inline tags: e.g. "Text<br></strong></span>" -> "Text</strong></span>"
    s = s.replace(/(?:<br\s*\/?>|&nbsp;|\u00a0|[ \t])+((?:<\/(?:strong|span|b|em|i|u)>\s*)+)$/gi, '$1');
    // Remove empty trailing inline tags like <strong></strong> or <span></span>
    s = s.replace(/<(strong|span|b|em|i|u)\b[^>]*>(?:\s|&nbsp;|<br\s*\/?>)*<\/\1>\s*$/gi, '');
  } while (s !== prev);
  return s;
}

/**
 * Clean a single HTML fragment string.
 */
export function cleanHtmlFragment(html) {
  if (!html || isFullDocOrJson(html)) return html;

  let out = html;

  // 1. Remove CKEditor-only data-list-item-id attributes
  out = out.replace(/\s+data-list-item-id="[^"]*"/gi, '');

  // 2. Clean headings <h1>..<h6>: drop empty headings, strip trailing <br>/&nbsp;
  out = out.replace(/<h([1-6])(\b[^>]*)>([\s\S]*?)<\/h\1>/gi, (full, lvl, attrs, inner) => {
    if (isEmptyInner(inner)) return '';
    let cleaned = stripTrailingBrAndNbsp(inner);
    cleaned = cleaned.replace(/^(?:\s|<br\s*\/?>)+/gi, '');
    return `<h${lvl}${attrs}>${cleaned}</h${lvl}>`;
  });

  // 3. Clean <li> items (only leaf <li> without nested <ul>/<ol>): strip trailing <br>/&nbsp;
  out = out.replace(/<li(\b[^>]*)>([\s\S]*?)<\/li>/gi, (full, attrs, inner) => {
    if (/<(?:ul|ol|table)\b/i.test(inner)) return full;
    if (isEmptyInner(inner)) return '';
    let cleaned = stripTrailingBrAndNbsp(inner);
    cleaned = cleaned.replace(/^(?:\s|<br\s*\/?>)+/gi, '');
    return `<li${attrs}>${cleaned}</li>`;
  });

  // 4. Clean <p> elements:
  //    - Remove empty <p> (we preserve empty table cells in step 5 via <td>/<th> pass!)
  //    - Strip trailing <br>/&nbsp;
  //    - Strip leading <br> ONLY when safe (no subsequent <br> becomes :first-child after plain text)
  out = out.replace(/<p(\b[^>]*)>([\s\S]*?)<\/p>/gi, (full, attrs, inner) => {
    if (isEmptyInner(inner)) return '';
    let cleaned = stripTrailingBrAndNbsp(inner);

    if (/^\s*(?:<br\s*\/?>\s*)+/i.test(cleaned)) {
      const withoutLeading = cleaned.replace(/^\s*(?:<br\s*\/?>\s*)+/i, '');
      const firstTag = withoutLeading.match(/<([a-zA-Z0-9]+)/);
      const isRisky = firstTag && firstTag[1].toLowerCase() === 'br';
      if (!isRisky) {
        cleaned = withoutLeading;
      }
    }

    // Trim stray leading ASCII space (not &nbsp;) right after <p...>
    cleaned = cleaned.replace(/^[ \t]+/, '');
    if (isEmptyInner(cleaned)) return '';
    return `<p${attrs}>${cleaned}</p>`;
  });

  // 5. Clean table cells (<td> and <th>):
  //    - Strip trailing <br>/&nbsp;
  //    - Unwrap a redundant single <p> wrapper (plain, leading-relaxed text-left, or TableContents)
  //    - Keep genuinely empty cells as `<td>&nbsp;</td>` so borders/heights never collapse
  out = out.replace(/<(td|th)(\b[^>]*)>([\s\S]*?)<\/\1>/gi, (full, tag, attrs, inner) => {
    let content = inner.trim();

    // If cell became empty (e.g. its empty <p> was deleted in step 4), keep &nbsp;
    if (isEmptyInner(content)) {
      return `<${tag}${attrs}>&nbsp;</${tag}>`;
    }

    // Unwrap single redundant <p> wrapper inside <td>/<th>
    const singleP = content.match(/^<p(\b[^>]*)>([\s\S]*)<\/p>$/i);
    if (singleP && (content.match(/<p\b/gi) || []).length === 1) {
      const pAttrs = singleP[1].trim();
      const pInner = singleP[2];
      const isDefaultP =
        pAttrs === '' ||
        /^class=["'](?:leading-relaxed text-left|TableContents|mb-4 leading-relaxed text-left)["']$/i.test(pAttrs);
      if (isDefaultP) {
        content = pInner;
      }
    }

    // Strip trailing <br>/&nbsp; directly inside <td>/<th> if not wrapping block tags
    if (!/<(?:p|ul|ol|div|table|figure)\b/i.test(content)) {
      content = stripTrailingBrAndNbsp(content).replace(/^(?:\s|<br\s*\/?>)+/gi, '');
      if (isEmptyInner(content)) {
        return `<${tag}${attrs}>&nbsp;</${tag}>`;
      }
    }

    return `<${tag}${attrs}>${content}</${tag}>`;
  });

  // 6. Clean completely empty <tr> rows inside tables that do NOT use rowspan
  out = out.replace(/<table(\b[^>]*)>([\s\S]*?)<\/table>/gi, (fullTable, tAttrs, tInner) => {
    if (/\browspan\s*=/i.test(tInner)) return fullTable;
    const cleanedTable = tInner.replace(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi, (fullTr, trInner) => {
      return isEmptyInner(trInner) ? '' : fullTr;
    });
    return `<table${tAttrs}>${cleanedTable}</table>`;
  });

  // 7. Re-format cleanly with formatHtmlFragment
  return formatHtmlFragment(out);
}

function collectHtmlFiles(targetPath, out = []) {
  const full = path.isAbsolute(targetPath) ? targetPath : path.join(ROOT, targetPath);
  if (!fs.existsSync(full)) return out;
  const stat = fs.statSync(full);
  if (stat.isFile()) {
    if (full.endsWith('.html') && path.basename(full).toLowerCase() !== 'index.html') {
      out.push(full);
    }
    return out;
  }
  for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
    if (entry.name === '.git') continue;
    collectHtmlFiles(path.join(full, entry.name), out);
  }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const all = args.includes('--all');
  const targets = args.filter((a) => !a.startsWith('--'));
  const resolvedTargets = all ? ['chapters', 'exercises', 'exams'] : targets;

  if (resolvedTargets.length === 0) {
    console.error('Usage: node scripts/clean-html.mjs [--dry-run] (--all | <path>...)');
    process.exit(1);
  }

  const files = resolvedTargets.flatMap((t) => collectHtmlFiles(t));
  let changed = 0;
  let verifiedOk = 0;
  let failed = 0;
  let totalBytesBefore = 0;
  let totalBytesAfter = 0;

  for (const file of files) {
    const before = fs.readFileSync(file, 'utf8');
    if (isFullDocOrJson(before)) continue;

    const after = cleanHtmlFragment(before);
    const txtBefore = visibleText(before);
    const txtAfter = visibleText(after);
    const imgsBefore = JSON.stringify(extractImages(before));
    const imgsAfter = JSON.stringify(extractImages(after));

    if (txtBefore !== txtAfter || imgsBefore !== imgsAfter) {
      failed++;
      console.error('VERIFICATION FAILED:', path.relative(ROOT, file));
      if (txtBefore !== txtAfter) {
        console.error('  Text mismatch! before len:', txtBefore.length, 'after len:', txtAfter.length);
      }
      if (imgsBefore !== imgsAfter) {
        console.error('  Images mismatch!');
      }
      continue;
    }

    verifiedOk++;
    totalBytesBefore += Buffer.byteLength(before, 'utf8');
    totalBytesAfter += Buffer.byteLength(after, 'utf8');

    if (after !== before) {
      changed++;
      if (!dryRun) {
        fs.writeFileSync(file, after, 'utf8');
      }
    }
  }

  const savedKB = ((totalBytesBefore - totalBytesAfter) / 1024).toFixed(1);
  console.log({
    mode: dryRun ? 'dry-run' : 'write',
    totalFiles: files.length,
    verifiedOk,
    failed,
    changed,
    savedKB: Number(savedKB),
  });

  if (failed > 0) process.exit(1);
}
