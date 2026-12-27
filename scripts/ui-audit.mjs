#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const ROOT = process.cwd();
const SRC_DIR = path.join(ROOT, 'src');
const EXTENSIONS = new Set(['.ts', '.tsx', '.css']);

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

function getLineNumber(text, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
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
    // Skip single-line comments
    if (source[i] === '/' && source[i + 1] === '/') {
      const nl = source.indexOf('\n', i);
      i = nl === -1 ? len : nl + 1;
      continue;
    }
    // Skip multi-line comments
    if (source[i] === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }

    if (source[i] === '<') {
      const next = source[i + 1];
      if (next && /[A-Za-z]/.test(next)) {
        // Ensure `<` is not a TypeScript generic like `useState<Foo>` or `Array<T>`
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
        // Valid JSX opening tag has whitespace, `>`, or `/` after tag name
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
      if (/from\s+['"](?:lucide-react|@phosphor-icons\/react)['"]|import\s+['"](?:lucide-react|@phosphor-icons\/react)['"]/.test(line)) {
        report(relPath, idx + 1, 'no-legacy-icons', 'Banned icon library import (use Material Symbols Rounded)');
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

  // Rules 2 & 4: JSX checks on .tsx files
  if (ext === '.tsx') {
    const tags = findJsxOpeningTags(content);
    for (const tag of tags) {
      const lineNo = getLineNumber(content, tag.start);
      const isNativeTag = /^[a-z]/.test(tag.tagName);

      // Rule 2: Native <select>, type="checkbox", type="number", native title=
      if (tag.tagName === 'select') {
        report(relPath, lineNo, 'no-native-controls', 'Native `<select>` element is banned (use `Select` from `src/ui/`)');
      }
      if (tag.tagName === 'input') {
        if (/\btype\s*=\s*(?:["']checkbox["']|\{\s*["']checkbox["']\s*\})/.test(tag.text)) {
          report(relPath, lineNo, 'no-native-controls', 'Native `type="checkbox"` is banned (use `Toggle` from `src/ui/`)');
        }
        if (/\btype\s*=\s*(?:["']number["']|\{\s*["']number["']\s*\})/.test(tag.text)) {
          report(relPath, lineNo, 'no-native-controls', 'Native `type="number"` is banned (use `Input` with `inputMode="numeric"`)');
        }
      }
      if (isNativeTag && /(?:\s|^)title\s*=/.test(tag.text)) {
        // Make sure `title=` is a prop on the tag itself, not inside a nested expression
        // Strip single-quoted/double-quoted strings & {...} values except top-level attributes
        const stripped = tag.text.replace(/\{[^{}]*\}/g, '{}');
        if (/(?:\s)title\s*=/.test(stripped)) {
          report(relPath, lineNo, 'no-native-title', `Native \`title=\` attribute on <${tag.tagName}> is banned (use \`data-pd-tooltip\` or \`aria-label\`)`);
        }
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

const elapsedMs = Date.now() - startMs;

if (violations.length > 0) {
  console.error(`\n[ui-check] FAILED — ${violations.length} violation(s) across ${files.length} files (${elapsedMs}ms):\n`);
  for (const v of violations) {
    console.error(`  ${v.relPath}:${v.line}  [${v.rule}] ${v.message}`);
  }
  console.error('');
  process.exit(1);
} else {
  console.log(`[ui-check] PASS — 0 violations across ${files.length} files (${elapsedMs}ms)`);
}
