import { readdir, readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';

export interface UiSpecFinding { file: string; line: number; rule: string; detail: string }

// The root font size is owned by one file only. Every other stylesheet must not
// change it, because the whole rem scale depends on that single declaration.
const ROOT_FONT_SIZE_OWNER = 'packages/ui/src/app.css';

// Control components own their height through the `size` prop. Pages must not
// override it with pixel or bare Tailwind scale heights.
const CONTROL_TAGS = ['Button', 'Button.Root', 'Input', 'Input.Root', 'NumberInput', 'Select.Trigger', 'BSelect', 'IconButton'];
const LEGACY_CLASS = /\bnx-btn(?:-[a-z0-9-]+)?\b|\bnx-input\b/g;
const ROOT_FONT_SIZE = /\bhtml\s*\{[^}]*\bfont-size\s*:[^;}]*;?/g;
const ARBITRARY_FONT_SIZE = /(?<![A-Za-z0-9_-])(!?)((?:[a-z0-9-]+:)*)text-\[\d+(?:\.\d+)?px\]/g;
const HEIGHT_OVERRIDE = /(?<![A-Za-z0-9_-])(!?)((?:[a-z0-9-]+:)*)(min-)?h-(?:\[\d+(?:\.\d+)?px\]|(?:7|8|9|10))(?![A-Za-z0-9_-])/g;
const CONTROL_TAG_START = new RegExp(`<(?:${CONTROL_TAGS.map(tag => tag.replace('.', '\\.')).join('|')})(?=[\\s/>])`, 'g');

const SCRIPT_BLOCK = /<script\b[^>]*>([\s\S]*?)<\/script>/g;

// Mask line comments only where the language allows them. Svelte templates use `//` as
// decoration text (`// SECTION`), so stripping it template-wide would hide the rest of the line.
function maskLineComments(source: string, within: (index: number) => boolean): string {
  return source.replace(/(^|[^:'"`\\])\/\/[^\n]*/g, (match: string, prefix: string, offset: number) =>
    within(offset + prefix.length) ? `${prefix}${' '.repeat(match.length - prefix.length)}` : match);
}

// Replace comment bodies with spaces so regexes cannot match inside them while line numbers stay stable.
function stripComments(file: string, source: string): string {
  const masked = source
    .replace(/<!--[\s\S]*?-->/g, match => match.replace(/[^\n]/g, ' '))
    .replace(/\/\*[\s\S]*?\*\//g, match => match.replace(/[^\n]/g, ' '));
  if (file.endsWith('.svelte')) {
    const ranges = [...masked.matchAll(SCRIPT_BLOCK)].map(match => {
      const start = (match.index ?? 0) + match[0].indexOf('>') + 1;
      return [start, start + match[1].length] as const;
    });
    return maskLineComments(masked, index => ranges.some(([start, end]) => index >= start && index < end));
  }
  return file.endsWith('.ts') ? maskLineComments(masked, () => true) : masked;
}

function lineOf(source: string, index: number): number {
  return source.slice(0, index).split('\n').length;
}

// Walk one opening tag from its `<` and stop at the `>` that closes it, skipping `{...}` expressions.
function openingTagEnd(source: string, start: number): number {
  let depth = 0;
  for (let index = start + 1; index < source.length; index++) {
    const char = source[index];
    if (char === '{') depth++;
    else if (char === '}' && depth > 0) depth--;
    else if (char === '>' && depth === 0) return index;
  }
  return -1;
}

export function checkUiSpecSource(file: string, source: string): UiSpecFinding[] {
  const findings: UiSpecFinding[] = [];
  const code = stripComments(file, source);
  const css = file.endsWith('.css');
  for (const [rule, pattern] of [
    ['forbidden-legacy-class', LEGACY_CLASS],
    ['forbidden-arbitrary-font-size', ARBITRARY_FONT_SIZE],
    ...(css && file !== ROOT_FONT_SIZE_OWNER ? [['forbidden-root-font-size', ROOT_FONT_SIZE] as const] : []),
  ] as const) {
    for (const match of code.matchAll(pattern)) {
      findings.push({ file, line: lineOf(code, match.index ?? 0), rule, detail: match[0].replace(/\s+/g, ' ') });
    }
  }
  if (file.endsWith('.svelte')) {
    for (const tag of code.matchAll(CONTROL_TAG_START)) {
      const end = openingTagEnd(code, tag.index ?? 0);
      if (end < 0) continue;
      const attributes = code.slice((tag.index ?? 0) + tag[0].length, end);
      for (const match of attributes.matchAll(HEIGHT_OVERRIDE)) {
        findings.push({ file, line: lineOf(code, (tag.index ?? 0) + tag[0].length + (match.index ?? 0)), rule: 'forbidden-control-height-override', detail: match[0] });
      }
    }
  }
  return findings;
}

const SOURCE_FILE = /\.(?:svelte|ts|css)$/;
const SKIP_DIRS = new Set(['node_modules', 'dist']);
const SKIP_FILES = new Set(['packages/ui/src/components/native-widgets/generated.ts']);

async function sourceFiles(root: string, dir: string): Promise<string[]> {
  const children = await readdir(resolve(root, dir), { withFileTypes: true });
  return (await Promise.all(children.map(child => {
    const path = `${dir}/${child.name}`;
    if (child.isDirectory()) return SKIP_DIRS.has(child.name) || child.name.startsWith('.') ? [] : sourceFiles(root, path);
    return child.isFile() && SOURCE_FILE.test(child.name) ? [path] : [];
  }))).flat();
}

export async function runUiSpecCheck(root = process.cwd()): Promise<UiSpecFinding[]> {
  const pluginDirs = (await Promise.all((await readdir(resolve(root, 'plugins'), { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
    .map(async entry => {
      const dir = `plugins/${entry.name}/ui`;
      return await stat(resolve(root, dir)).then(info => info.isDirectory(), () => false) ? [dir] : [];
    }))).flat();
  const roots = ['packages/ui/src', ...pluginDirs];
  const paths = (await Promise.all(roots.map(dir => sourceFiles(root, dir)))).flat().sort();
  const findings = await Promise.all(paths
    .filter(path => !SKIP_FILES.has(path))
    .map(async path => checkUiSpecSource(path, await readFile(resolve(root, path), 'utf8'))));
  return findings.flat().sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));
}

if (import.meta.main) {
  const findings = await runUiSpecCheck();
  for (const { file, line, rule, detail } of findings) console.error(`${file}:${line} [${rule}] ${detail}`);
  if (!findings.length) console.log('UI spec checks passed');
  else process.exitCode = 1;
}
