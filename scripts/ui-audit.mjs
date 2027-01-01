#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const ROOT = process.cwd();
const SRC_DIR = path.join(ROOT, 'src');
const EXTENSIONS = new Set(['.ts', '.tsx', '.css']);

const DOC_FILES_NO_EM_DASH = [
  'DESIGN_SYSTEM.md',
  'PLATTER_ADAPTIVE.md',
  '.agents/rules/crate-invariants.md',
  'README.md',
  'SECURITY.md',
  'PLAN.md',
];

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, out);
    } else if (EXTENSIONS.has(path.extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

function buildLineOffsets(text) {
  const offsets = [0];
  let idx = text.indexOf('\n');
  while (idx !== -1) {
    offsets.push(idx + 1);
    idx = text.indexOf('\n', idx + 1);
  }
  return offsets;
}

function getLineNumberFromOffsets(offsets, index) {
  let lo = 0;
  let hi = offsets.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (offsets[mid] <= index) lo = mid + 1;
    else hi = mid - 1;
  }
  return hi + 1;
}

function isCommentLine(line) {
  return /^\s*(?:\/\/|\*|\/\*)/.test(line);
}

/**
 * Strip inline // and /* ... *\/ comments on code lines without letting single-line
 * quotes bleed across newlines (prevents regex apostrophes from breaking comment detection).
 */
function stripLineComments(lines) {
  let inBlock = false;
  return lines.map((raw) => {
    if (inBlock) {
      const end = raw.indexOf('*/');
      if (end === -1) return '';
      inBlock = false;
      raw = raw.slice(end + 2);
    }
    if (isCommentLine(raw)) {
      if (raw.includes('/*') && !raw.includes('*/')) inBlock = true;
      return '';
    }
    let out = '';
    let quote = null;
    for (let i = 0; i < raw.length; i += 1) {
      const ch = raw[i];
      if (quote) {
        out += ch;
        if (ch === '\\' && i + 1 < raw.length) {
          out += raw[i + 1];
          i += 1;
          continue;
        }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch;
        out += ch;
        continue;
      }
      if (ch === '/' && raw[i + 1] === '/') {
        break;
      }
      if (ch === '/' && raw[i + 1] === '*') {
        const end = raw.indexOf('*/', i + 2);
        if (end === -1) {
          inBlock = true;
          break;
        }
        i = end + 1;
        continue;
      }
      out += ch;
    }
    return out;
  });
}

/**
 * Extract JSX opening tags `<tag ...>` (including multi-line tags), skipping
 * strings and nested `{...}` brace expressions so `=>` inside props doesn't
 * prematurely terminate a tag.
 */
function findJsxOpeningTags(source) {
  const tags = [];
  const len = source.length;
  let i = 0;

  while (i < len) {
    if (source[i] === '/' && source[i + 1] === '/') {
      const nl = source.indexOf('\n', i);
      i = nl === -1 ? len : nl + 1;
      continue;
    }
    if (source[i] === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }

    if (source[i] === '<') {
      const next = source[i + 1];
      if (next && /[A-Za-z]/.test(next)) {
        const prev = i > 0 ? source[i - 1] : ' ';
        if (/[A-Za-z0-9_$)\]]/.test(prev)) {
          i += 1;
          continue;
        }

        let nameEnd = i + 1;
        while (nameEnd < len && /[A-Za-z0-9_.-]/.test(source[nameEnd])) {
          nameEnd += 1;
        }
        const tagName = source.slice(i + 1, nameEnd);
        const afterName = source[nameEnd];
        if (afterName && !/[\s>/]/.test(afterName)) {
          i += 1;
          continue;
        }

        let j = nameEnd;
        let braceDepth = 0;
        let quote = null;
        while (j < len) {
          const ch = source[j];
          if (quote) {
            if (ch === '\\') {
              j += 2;
              continue;
            }
            if (ch === quote) quote = null;
            j += 1;
            continue;
          }
          if (ch === '"' || ch === "'" || ch === '`') {
            quote = ch;
            j += 1;
            continue;
          }
          if (ch === '{') {
            braceDepth += 1;
            j += 1;
            continue;
          }
          if (ch === '}') {
            if (braceDepth > 0) braceDepth -= 1;
            j += 1;
            continue;
          }
          if (ch === '>' && braceDepth === 0) {
            tags.push({
              tagName,
              start: i,
              end: j + 1,
              text: source.slice(i, j + 1),
            });
            i = j + 1;
            break;
          }
          j += 1;
        }
        if (j >= len) break;
        continue;
      }
    }
    i += 1;
  }

  return tags;
}

const BANNED_COPY = [
  { regex: /S23 FE/i, label: 'S23 FE' },
  { regex: /Mastering Lab/i, label: 'Mastering Lab' },
  { regex: /Noctis album pairing/i, label: 'Noctis album pairing' },
  { regex: /\.incoming\b/, label: '.incoming' },
];

const FOURTH_TIER_RADIUS_RE =
  /(?:--r-md\b|--r-xl\b|\brounded-\[12px\]|\brounded-\[14px\]|\brounded-xl\b)/;
const UNSAFE_DOM_EVAL_RE =
  /(?:\bdangerouslySetInnerHTML\b|\binnerHTML\b|\bouterHTML\b|\beval\s*\()/;

const startMs = Date.now();
const files = walk(SRC_DIR);
const violations = [];

function report(relPath, line, rule, message) {
  violations.push({ relPath, line, rule, message });
}

for (const absPath of files) {
  const relPath = path.relative(ROOT, absPath).replace(/\\/g, '/');
  const ext = path.extname(absPath);
  const content = fs.readFileSync(absPath, 'utf8');
  const lines = content.split(/\r?\n/);
  const isChangelog = relPath === 'src/data/changelog.ts';
  const isDevSandbox = relPath.startsWith('src/dev/');

  // Rule 1: Zero font-mono or monospace font families
  if (!isChangelog) {
    lines.forEach((line, idx) => {
      const lineNo = idx + 1;
      if (/\bfont-mono\b/.test(line)) {
        report(relPath, lineNo, 'no-monospace', 'Banned `font-mono` class');
      } else if (/\bpd-mono-escape\b/.test(line) || /--pd-font-mono\b/.test(line)) {
        report(relPath, lineNo, 'no-monospace', 'Banned monospace token/helper');
      } else if (
        /font-family\s*:[^;]*(?:\bui-monospace\b|\bmonospace\b|IBM Plex Mono)/i.test(line) ||
        /ibm-plex-mono/i.test(line)
      ) {
        report(relPath, lineNo, 'no-monospace', 'Banned monospace font-family/import');
      }
    });
  }

  // Rule 3: No lucide-react or @phosphor-icons/react imports
  if (ext === '.ts' || ext === '.tsx') {
    lines.forEach((line, idx) => {
      if (
        /from\s+['"](?:lucide-react|@phosphor-icons\/react)['"]|import\s+['"](?:lucide-react|@phosphor-icons\/react)['"]/.test(
          line,
        )
      ) {
        report(
          relPath,
          idx + 1,
          'no-legacy-icons',
          'Banned icon library import (use Material Symbols Rounded)',
        );
      }
    });
  }

  // Rule 5: Banned copy leaks
  lines.forEach((line, idx) => {
    for (const { regex, label } of BANNED_COPY) {
      if (regex.test(line)) {
        report(relPath, idx + 1, 'no-banned-copy', `Banned copy leak "${label}"`);
      }
    }
  });

  // Rule 6: Zero 4th-tier radius tokens in production src/ (locked 3-tier system: --r-sm, --r-lg, --r-pill)
  if (!isDevSandbox) {
    lines.forEach((line, idx) => {
      const m = line.match(FOURTH_TIER_RADIUS_RE);
      if (m) {
        report(
          relPath,
          idx + 1,
          'no-fourth-tier-radius',
          `Banned 4th-tier radius "${m[0]}" (use locked --r-sm 8px, --r-lg 16px, or --r-pill)`,
        );
      }
    });
  }

  // Rule 7 & 8: Only strip comments when file actually contains a candidate token
  const needsCodeScan =
    (ext === '.ts' || ext === '.tsx') &&
    (UNSAFE_DOM_EVAL_RE.test(content) || (!isDevSandbox && !isChangelog && /\bdivide-y\b/.test(content)));
  const codeLines = needsCodeScan ? stripLineComments(lines) : null;
  if (codeLines && UNSAFE_DOM_EVAL_RE.test(content)) {
    codeLines.forEach((line, idx) => {
      const m = line.match(UNSAFE_DOM_EVAL_RE);
      if (m) {
        report(
          relPath,
          idx + 1,
          'no-unsafe-dom-eval',
          `Banned unsafe DOM/eval sink "${m[0].trim()}"`,
        );
      }
    });
  }

  // Rule 8: Zero divide-y in production src/ list components (use RowList / RowDivider)
  if (codeLines && !isDevSandbox && !isChangelog) {
    codeLines.forEach((line, idx) => {
      if (/\bdivide-y\b/.test(line)) {
        report(
          relPath,
          idx + 1,
          'no-divide-y',
          'Banned `divide-y` class in production src/ (use `RowList` / standalone `RowDivider`)',
        );
      }
    });
  }

  // Rule 9: Zero em dashes in production src/ UI copy and changelog
  if (!isDevSandbox) {
    lines.forEach((line, idx) => {
      if (line.includes('\u2014')) {
        report(
          relPath,
          idx + 1,
          'no-em-dash',
          'Banned em dash character in production src/ (use plain punctuation or colon/hyphen)',
        );
      }
    });
  }

  // Rules 2, 4 & 10: JSX checks on .tsx files
  if (ext === '.tsx') {
    const lineOffsets = buildLineOffsets(content);
    const tags = findJsxOpeningTags(content);
    for (const tag of tags) {
      const lineNo = getLineNumberFromOffsets(lineOffsets, tag.start);
      const isNativeTag = /^[a-z]/.test(tag.tagName);

      // Rule 2: Native <select>, type="checkbox", type="number", native title=
      if (tag.tagName === 'select') {
        report(
          relPath,
          lineNo,
          'no-native-controls',
          'Native `<select>` element is banned (use `Select` from `src/ui/`)',
        );
      }
      if (tag.tagName === 'input') {
        if (/\btype\s*=\s*(?:["']checkbox["']|\{\s*["']checkbox["']\s*\})/.test(tag.text)) {
          report(
            relPath,
            lineNo,
            'no-native-controls',
            'Native `type="checkbox"` is banned (use `Toggle` from `src/ui/`)',
          );
        }
        if (/\btype\s*=\s*(?:["']number["']|\{\s*["']number["']\s*\})/.test(tag.text)) {
          report(
            relPath,
            lineNo,
            'no-native-controls',
            'Native `type="number"` is banned (use `Input` with `inputMode="numeric"`)',
          );
        }
      }
      if (isNativeTag && /(?:\s|^)title\s*=/.test(tag.text)) {
        const stripped = tag.text.replace(/\{[^{}]*\}/g, '{}');
        if (/(?:\s)title\s*=/.test(stripped)) {
          report(
            relPath,
            lineNo,
            'no-native-title',
            `Native \`title=\` attribute on <${tag.tagName}> is banned (use \`data-pd-tooltip\` or \`aria-label\`)`,
          );
        }
      }

      // Rule 10: <pre> tags must explicitly style with var(--pd-font-ui)
      if (tag.tagName === 'pre' && !tag.text.includes('var(--pd-font-ui)')) {
        report(
          relPath,
          lineNo,
          'pre-requires-ui-font',
          '`<pre>` element must specify `var(--pd-font-ui)` to prevent browser monospace fallback',
        );
      }

      // Rule 4: Same-element rounded-* + border-b (or borderRadius + borderBottom)
      const hasRounded =
        /\brounded(?:-[a-zA-Z0-9[\]()./-]+)?\b/.test(tag.text) || /\bborderRadius\s*:/.test(tag.text);
      const hasBorderB =
        /\bborder-b(?:\b|-[a-zA-Z0-9[\]()./-]+)/.test(tag.text) || /\bborderBottom\s*:/.test(tag.text);

      if (hasRounded && hasBorderB) {
        const prevLine = lineNo > 1 ? lines[lineNo - 2] : '';
        const curLine = lines[lineNo - 1] ?? '';
        const ignored =
          /ui-check-ignore/.test(prevLine) ||
          /ui-check-ignore/.test(curLine) ||
          /ui-check-ignore/.test(tag.text);
        if (!ignored) {
          report(
            relPath,
            lineNo,
            'no-rounded-border-b',
            `Same-element \`rounded-*\` + \`border-b\` on <${tag.tagName}> (use standalone 1px separators between rows)`,
          );
        }
      }
    }
  }
}

// Rule 9b: Zero em dashes in authoritative docs
let docCount = 0;
for (const relDoc of DOC_FILES_NO_EM_DASH) {
  const absDoc = path.join(ROOT, relDoc);
  if (!fs.existsSync(absDoc)) continue;
  docCount += 1;
  const lines = fs.readFileSync(absDoc, 'utf8').split(/\r?\n/);
  lines.forEach((line, idx) => {
    if (line.includes('\u2014')) {
      report(
        relDoc,
        idx + 1,
        'no-em-dash',
        `Banned em dash character in ${relDoc}`,
      );
    }
  });
}

const elapsedMs = Date.now() - startMs;

if (violations.length > 0) {
  console.error(
    `\n[ui-check] FAILED - ${violations.length} violation(s) across ${files.length} source files + ${docCount} docs (${elapsedMs}ms):\n`,
  );
  for (const v of violations) {
    console.error(`  ${v.relPath}:${v.line}  [${v.rule}] ${v.message}`);
  }
  console.error('');
  process.exit(1);
} else {
  console.log(
    `[ui-check] PASS - 0 violations across ${files.length} source files + ${docCount} docs (${elapsedMs}ms)`,
  );
}
