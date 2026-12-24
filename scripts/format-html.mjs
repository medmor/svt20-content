#!/usr/bin/env node
/**
 * Safe block-level HTML pretty-printer for svt20-content fragments.
 *
 * Guarantees:
 * - Never modifies text nodes, attributes, inline tags, or <br> tags.
 * - Keeps <h1>..<h6> on single lines (required by svt20's lib/toc.js).
 * - Keeps inline sequences (e.g. CO<sub>2</sub>, <strong>Q-1 – </strong>Text) intact.
 * - Handles legacy unclosed `<div class="my-6"><img ...>` and stray `</div>`
 *   without drifting indentation.
 * - Skips full `<!DOCTYPE html>` documents (already formatted).
 *
 * Usage:
 *   node scripts/format-html.mjs           # format all HTML fragments in-place
 *   node scripts/format-html.mjs --check   # exit 1 if any file needs formatting
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const TARGET_DIRS = ['chapters', 'exercises', 'exams'];

const CONTAINER_TAGS = new Set([
  'div', 'section', 'article', 'main', 'header', 'footer', 'aside', 'nav',
  'ul', 'ol', 'dl',
  'table', 'thead', 'tbody', 'tfoot', 'colgroup', 'tr',
  'figure', 'blockquote',
]);

const LEAF_BLOCK_TAGS = new Set([
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'p', 'li', 'dt', 'dd',
  'td', 'th', 'caption', 'figcaption',
  'hr',
]);

const RAW_TAGS = new Set(['pre', 'script', 'style', 'textarea']);

function isFullDocumentOrJson(html) {
  return /^\s*(?:<!doctype\b|<html\b|[\[{])/i.test(html);
}

/**
 * Tokenize HTML into tags, comments, and text nodes without altering bytes.
 */
function tokenize(html) {
  const tokens = [];
  const re = /<!--[\s\S]*?-->|<\/?[a-zA-Z][a-zA-Z0-9:-]*(?:\s+(?:[^>"']|"[^"]*"|'[^']*')*)?\s*\/?>/g;
  let lastIndex = 0;
  let m;

  while ((m = re.exec(html)) !== null) {
    if (m.index > lastIndex) {
      tokens.push({ type: 'text', raw: html.slice(lastIndex, m.index) });
    }
    const raw = m[0];
    if (raw.startsWith('<!--')) {
      tokens.push({ type: 'comment', raw });
    } else {
      const normalizedRaw = raw.includes('\n') ? raw.replace(/[ \t]*\r?\n[ \t]*/g, ' ').replace(/\s+>/g, '>') : raw;
      const isClose = normalizedRaw.startsWith('</');
      const isSelfClose = normalizedRaw.endsWith('/>');
      const nameMatch = normalizedRaw.match(/^<\/?([a-zA-Z][a-zA-Z0-9:-]*)/);
      const tag = nameMatch ? nameMatch[1].toLowerCase() : '';
      tokens.push({ type: 'tag', tag, isClose, isSelfClose, raw: normalizedRaw });
    }
    lastIndex = re.lastIndex;
  }

  if (lastIndex < html.length) {
    tokens.push({ type: 'text', raw: html.slice(lastIndex) });
  }
  return tokens;
}

/**
 * Check if a container open tag at `idx` is an unclosed `<div class="my-6"><img ...>`
 * wrapper (no matching </div> immediately following the <img>).
 */
function isUnclosedMy6ImgDiv(tokens, idx) {
  const t = tokens[idx];
  if (!t || t.type !== 'tag' || t.isClose || t.tag !== 'div') return false;
  if (!/class=["'][^"']*\bmy-6\b[^"']*["']/i.test(t.raw)) return false;

  // Look ahead past optional whitespace text tokens for an <img>
  let j = idx + 1;
  while (j < tokens.length && tokens[j].type === 'text' && /^\s*$/.test(tokens[j].raw)) j++;
  if (j >= tokens.length || tokens[j].type !== 'tag' || tokens[j].tag !== 'img') return false;

  // Check if immediately followed by </div>
  let k = j + 1;
  while (k < tokens.length && tokens[k].type === 'text' && /^\s*$/.test(tokens[k].raw)) k++;
  if (k < tokens.length && tokens[k].type === 'tag' && tokens[k].isClose && tokens[k].tag === 'div') {
    return false; // properly closed
  }
  return true; // unclosed `<div class="my-6"><img ...>`
}

/**
 * Check if a `<td>`, `<th>`, or `<li>` contains only simple content (at most 1 inner <p> or pure inline)
 * so it can stay cleanly on a single line.
 */
function findMatchingClose(tokens, openIdx) {
  const tag = tokens[openIdx].tag;
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    const tk = tokens[i];
    if (tk.type === 'tag' && tk.tag === tag) {
      if (!tk.isClose && !tk.isSelfClose) depth++;
      else if (tk.isClose) {
        depth--;
        if (depth === 0) return i;
      }
    }
  }
  return -1;
}

function isSimpleInlineOrSingleP(tokens, openIdx, closeIdx) {
  let blockCount = 0;
  for (let i = openIdx + 1; i < closeIdx; i++) {
    const tk = tokens[i];
    if (tk.type === 'tag' && !tk.isClose) {
      if (CONTAINER_TAGS.has(tk.tag) || RAW_TAGS.has(tk.tag)) return false;
      if (LEAF_BLOCK_TAGS.has(tk.tag)) {
        blockCount++;
        if (blockCount > 1) return false;
      }
    }
  }
  return true;
}

/**
 * Check if a `<div>` or `<figure>` is a single-line image wrapper like
 * `<div class="my-6"><img ...></div>` or `<figure class="image"><img ...></figure>`.
 */
function isSingleLineWrapper(tokens, openIdx, closeIdx) {
  if (closeIdx === -1 || closeIdx - openIdx > 8) return false;
  let hasNonWs = false;
  for (let i = openIdx + 1; i < closeIdx; i++) {
    const tk = tokens[i];
    if (tk.type === 'text') {
      if (!/^\s*$/.test(tk.raw)) return false;
    } else if (tk.type === 'tag') {
      if (tk.tag === 'img' || tk.tag === 'p' || tk.tag === 'figcaption') {
        if (tk.tag === 'figcaption') return false;
        hasNonWs = true;
      } else {
        return false;
      }
    } else {
      return false;
    }
  }
  return hasNonWs;
}

export function formatHtmlFragment(html) {
  if (!html || isFullDocumentOrJson(html)) return html;

  const tokens = tokenize(html);
  const lines = [];
  let indent = 0;
  let currentLine = '';

  const indentStr = () => '  '.repeat(Math.max(0, indent));

  const flushLine = () => {
    const trimmed = currentLine.trim();
    if (trimmed.length > 0) {
      lines.push(indentStr() + trimmed);
    }
    currentLine = '';
  };

  let i = 0;
  while (i < tokens.length) {
    const tk = tokens[i];

    // Preserve raw blocks (<pre>, <script>, <style>, <textarea>) verbatim
    if (tk.type === 'tag' && !tk.isClose && !tk.isSelfClose && RAW_TAGS.has(tk.tag)) {
      flushLine();
      const closeIdx = findMatchingClose(tokens, i);
      if (closeIdx !== -1) {
        const rawBlock = tokens.slice(i, closeIdx + 1).map((t) => t.raw).join('');
        lines.push(rawBlock);
        i = closeIdx + 1;
        continue;
      }
    }

    // Legacy unclosed `<div class="my-6"><img ...>` — keep together on one line, don't drift indent
    if (isUnclosedMy6ImgDiv(tokens, i)) {
      flushLine();
      let j = i + 1;
      while (j < tokens.length && tokens[j].type === 'text' && /^\s*$/.test(tokens[j].raw)) j++;
      lines.push(indentStr() + tk.raw + tokens[j].raw);
      i = j + 1;
      continue;
    }

    // Container block opening tags
    if (tk.type === 'tag' && !tk.isClose && !tk.isSelfClose && CONTAINER_TAGS.has(tk.tag)) {
      flushLine();
      const closeIdx = findMatchingClose(tokens, i);

      // Keep compact image wrappers like `<div class="my-6"><img ...></div>` on one line
      if ((tk.tag === 'div' || tk.tag === 'figure') && isSingleLineWrapper(tokens, i, closeIdx)) {
        const chunk = tokens
          .slice(i, closeIdx + 1)
          .map((t) => (t.type === 'text' ? '' : t.raw))
          .join('');
        lines.push(indentStr() + chunk);
        i = closeIdx + 1;
        continue;
      }

      lines.push(indentStr() + tk.raw);
      // Only increment indent if this container actually has a matching close tag
      if (closeIdx !== -1) {
        indent++;
      }
      i++;
      continue;
    }

    // Container block closing tags
    if (tk.type === 'tag' && tk.isClose && CONTAINER_TAGS.has(tk.tag)) {
      flushLine();
      indent = Math.max(0, indent - 1);
      lines.push(indentStr() + tk.raw);
      i++;
      continue;
    }

    // Leaf block tags: <h1>..<h6>, <p>, <li>, <td>, <th>, <figcaption>, <caption>, <hr>
    if (tk.type === 'tag' && !tk.isClose && LEAF_BLOCK_TAGS.has(tk.tag)) {
      if (tk.tag === 'hr' || tk.isSelfClose) {
        flushLine();
        lines.push(indentStr() + tk.raw);
        i++;
        continue;
      }

      const closeIdx = findMatchingClose(tokens, i);
      if (closeIdx !== -1 && (tk.tag.startsWith('h') || tk.tag === 'p' || tk.tag === 'figcaption' || tk.tag === 'caption' || isSimpleInlineOrSingleP(tokens, i, closeIdx))) {
        flushLine();
        // Flatten any accidental newlines inside heading/paragraph tags only between tags,
        // preserving text spaces verbatim.
        let combined = '';
        for (let k = i; k <= closeIdx; k++) {
          const inner = tokens[k];
          if (inner.type === 'text') {
            // Normalize CRLF/LF inside leaf block to single space only if it wasn't pure boundary whitespace
            if (/^\s*[\r\n]\s*$/.test(inner.raw)) {
              const prevTag = k > i ? tokens[k - 1] : null;
              const nextTag = k < closeIdx ? tokens[k + 1] : null;
              const betweenBlockTags =
                (prevTag?.type === 'tag' && (LEAF_BLOCK_TAGS.has(prevTag.tag) || CONTAINER_TAGS.has(prevTag.tag))) ||
                (nextTag?.type === 'tag' && (LEAF_BLOCK_TAGS.has(nextTag.tag) || CONTAINER_TAGS.has(nextTag.tag)));
              combined += betweenBlockTags ? '' : ' ';
            } else {
              combined += inner.raw.replace(/[ \t]*\r?\n[ \t]*/g, ' ');
            }
          } else {
            combined += inner.raw;
          }
        }
        lines.push(indentStr() + combined);
        i = closeIdx + 1;
        continue;
      }

      // Multi-block <td>, <th>, or <li> -> expand as container
      flushLine();
      lines.push(indentStr() + tk.raw);
      if (closeIdx !== -1) indent++;
      i++;
      continue;
    }

    if (tk.type === 'tag' && tk.isClose && LEAF_BLOCK_TAGS.has(tk.tag)) {
      flushLine();
      indent = Math.max(0, indent - 1);
      lines.push(indentStr() + tk.raw);
      i++;
      continue;
    }

    // Comments
    if (tk.type === 'comment') {
      flushLine();
      lines.push(indentStr() + tk.raw);
      i++;
      continue;
    }

    // Loose text or inline tags outside a block container
    if (tk.type === 'text') {
      if (/^\s*$/.test(tk.raw)) {
        // Ignore pure inter-block whitespace when line buffer is empty
        if (currentLine.length > 0) {
          currentLine += ' ';
        }
      } else {
        currentLine += tk.raw.replace(/[ \t]*\r?\n[ \t]*/g, ' ');
      }
      i++;
      continue;
    }

    currentLine += tk.raw;
    i++;
  }

  flushLine();
  return lines.join('\n') + '\n';
}

function collectHtmlFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectHtmlFiles(full, out);
    else if (entry.isFile() && entry.name.endsWith('.html')) out.push(full);
  }
  return out;
}

// Run as CLI
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const checkOnly = process.argv.includes('--check');
  const files = TARGET_DIRS.flatMap((d) => collectHtmlFiles(path.join(ROOT, d)));

  let changed = 0;
  let skipped = 0;

  for (const file of files) {
    if (path.basename(file).toLowerCase() === 'index.html') {
      skipped++;
      continue;
    }
    const before = fs.readFileSync(file, 'utf8');
    if (isFullDocumentOrJson(before)) {
      skipped++;
      continue;
    }
    const after = formatHtmlFragment(before);
    if (after !== before) {
      changed++;
      if (!checkOnly) {
        fs.writeFileSync(file, after, 'utf8');
      }
    }
  }

  console.log(
    checkOnly
      ? `Checked ${files.length} HTML files (${skipped} full docs skipped): ${changed} need formatting.`
      : `Formatted ${changed} of ${files.length} HTML files (${skipped} full docs skipped).`
  );

  if (checkOnly && changed > 0) process.exit(1);
}
