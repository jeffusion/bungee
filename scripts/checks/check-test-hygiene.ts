import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import ts from 'typescript';

export const MAX_REAL_PROCESS_FILES = 5;
export const MAX_NON_E2E_TIMEOUT_MS = 5_000;
export const TEST_BUDGETS = {
  unit: { targetMs: 500, warnMs: 1_000 },
  integration: { targetMs: 3_000, warnMs: 6_000 },
  realProcess: { targetMs: 15_000, warnMs: 30_000 },
} as const;

type Layer = keyof typeof TEST_BUDGETS;
export interface HygieneFinding { file: string; line: number; rule: string; detail?: string }
export interface HygieneExemptions {
  unitLocalResource: Readonly<Record<string, number>>;
  unitExcessiveTimeout: Readonly<Record<string, number>>;
  integrationExcessiveTimeout: Readonly<Record<string, number>>;
  workerPostMessageSpy: Readonly<Record<string, number>>;
  realProcessQuotaFiles: readonly string[];
}

// Counts describe current AST findings. Reduce them when removing a violation; never add or increase them.
const existingExemptions: HygieneExemptions = {
  unitLocalResource: {},
  unitExcessiveTimeout: {},
  integrationExcessiveTimeout: {
    'packages/cli/tests/integration/binary/upgrade.test.ts': 1,
    'packages/cli/tests/integration/daemon/process-identity.test.ts': 1,
    'packages/core/tests/integration/config-active-publication-recovery.test.ts': 1,
    'packages/core/tests/integration/config-recovery-store.test.ts': 1,
    'packages/core/tests/integration/config-repository.test.ts': 2,
    'packages/core/tests/integration/kernel-monotonic-clock.test.ts': 1,
    'packages/core/tests/integration/master-runtime/master-process-composition.test.ts': 1,
    'packages/core/tests/integration/master-runtime/supervised-process-entry.test.ts': 1,
    'packages/core/tests/integration/observability-worker.test.ts': 7,
    'packages/core/tests/integration/package-artifact-contract.test.ts': 1,
    'packages/core/tests/integration/plugins/config-worker-model-mapping-storage.test.ts': 1,
    'packages/core/tests/integration/plugins/plugin-ui-sandbox-extension.test.ts': 1,
    'packages/core/tests/integration/process-identity-real.test.ts': 1,
    'packages/core/tests/integration/updates/runtime.test.ts': 1,
  },
  workerPostMessageSpy: {
    'packages/core/tests/integration/observability-worker.test.ts': 4,
  },
  realProcessQuotaFiles: [],
};
const countedRules = {
  'unit-local-resource': 'unitLocalResource',
  'unit-excessive-timeout': 'unitExcessiveTimeout',
  'integration-excessive-timeout': 'integrationExcessiveTimeout',
  'worker-postmessage-spy': 'workerPostMessageSpy',
} as const;

const normalize = (file: string) => file.replaceAll('\\', '/').replace(/^\.\//, '');
const testFile = /(?:\.(?:test|spec)|_(?:test|spec))\.[cm]?[jt]sx?$/;
const isUnitTest = (file: string) => testFile.test(file) && /(?:^|\/)tests\/unit\//.test(file);
const isIntegrationTest = (file: string) => testFile.test(file) && /(?:^|\/)tests\/integration\//.test(file);
// This is a path-based quota, not a detector of process topology.
const isRealProcessQuotaFile = (file: string) => testFile.test(file) &&
  (file.startsWith('tests/integration/') || /real-process/.test(file.slice(file.lastIndexOf('/') + 1)));

const resourceModule = /^(?:bun:sqlite|(?:node:)?(?:child_process|http|https|net|tls|dgram))$/;
const resourceMethod = new Set(['serve', 'listen', 'spawn', 'spawnSync']);
const testModifier = new Set(['only', 'skip', 'concurrent', 'serial', 'todo', 'failing']);
const nameIs = (node: ts.Node | undefined, name: string): boolean => !!node && ts.isIdentifier(node) && node.text === name;
function member(node: ts.Node): string | undefined {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return node.argumentExpression.text;
}
function owner(node: ts.Node): ts.Expression | undefined {
  return ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) ? node.expression : undefined;
}
function isRegistration(node: ts.Expression): boolean {
  if (nameIs(node, 'test') || nameIs(node, 'it')) return true;
  const receiver = owner(node);
  if (receiver && testModifier.has(member(node) ?? '')) return isRegistration(receiver);
  if (ts.isCallExpression(node) && member(node.expression) === 'each') {
    const builder = owner(node.expression);
    return !!builder && isRegistration(builder);
  }
  return false;
}
function runtimeModule(node: ts.Node): ts.Expression | undefined {
  if (ts.isImportDeclaration(node)) {
    const clause = node.importClause;
    if (clause?.isTypeOnly) return;
    const bindings = clause?.namedBindings;
    if (!clause?.name && bindings && ts.isNamedImports(bindings) && bindings.elements.length && bindings.elements.every(b => b.isTypeOnly)) return;
    return node.moduleSpecifier;
  }
  if (ts.isExportDeclaration(node)) {
    if (node.isTypeOnly) return;
    const bindings = node.exportClause;
    if (bindings && ts.isNamedExports(bindings) && bindings.elements.length && bindings.elements.every(b => b.isTypeOnly)) return;
    return node.moduleSpecifier;
  }
  if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference)) {
    return node.moduleReference.expression;
  }
  if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || nameIs(node.expression, 'require'))) return node.arguments[0];
}
function exceedsTimeout(node: ts.Expression | undefined): boolean {
  if (!node) return false;
  if (ts.isNumericLiteral(node)) return Number(node.text) > MAX_NON_E2E_TIMEOUT_MS;
  return ts.isObjectLiteralExpression(node) && node.properties.some(p => ts.isPropertyAssignment(p) &&
    (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === 'timeout' &&
    ts.isNumericLiteral(p.initializer) && Number(p.initializer.text) > MAX_NON_E2E_TIMEOUT_MS);
}

export function checkTestHygieneSource(path: string, source: string): HygieneFinding[] {
  const file = normalize(path);
  if (!testFile.test(file)) return [];
  const unit = isUnitTest(file);
  const checkTimeout = unit || (isIntegrationTest(file) && !isRealProcessQuotaFile(file));
  // The text filter selects candidates only; all findings come from the AST.
  if (!source.includes('postMessage') && !(unit && /bun:sqlite|child_process|https?|net|tls|dgram|Bun|Worker/.test(source)) &&
      !(checkTimeout && /timeout\s*:|,\s*(?:\d[\d_]{3,}|0[xXbBoO]|\d+(?:\.\d+)?[eE])\s*[,)]/.test(source))) return [];
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const findings: HygieneFinding[] = [];
  const add = (node: ts.Node, rule: string) => findings.push({ file, line: tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1, rule });
  const visit = (node: ts.Node): void => {
    if (unit) {
      const specifier = runtimeModule(node);
      if ((specifier && ts.isStringLiteralLike(specifier) && resourceModule.test(specifier.text)) ||
          (ts.isCallExpression(node) && nameIs(owner(node.expression), 'Bun') && resourceMethod.has(member(node.expression) ?? '')) ||
          (ts.isNewExpression(node) && nameIs(node.expression, 'Worker'))) add(node, 'unit-local-resource');
    }
    if (ts.isCallExpression(node)) {
      if (checkTimeout && isRegistration(node.expression) && exceedsTimeout(node.arguments[2])) {
        add(node, unit ? 'unit-excessive-timeout' : 'integration-excessive-timeout');
      }
      const [receiver, property] = node.arguments;
      if (nameIs(node.expression, 'spyOn') && receiver && member(receiver) === 'prototype' && nameIs(owner(receiver), 'Worker') &&
          property && ts.isStringLiteralLike(property) && property.text === 'postMessage') add(node, 'worker-postmessage-spy');
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return findings;
}

export function auditTestHygiene(entries: readonly { file: string; source: string }[], exemptions: HygieneExemptions): HygieneFinding[] {
  const findings: HygieneFinding[] = [];
  const heavy = new Set<string>();
  const remaining = Object.entries(countedRules).map(([rule, key]) => [rule, new Map(Object.entries(exemptions[key]))] as const);
  for (const entry of entries) {
    const file = normalize(entry.file);
    if (isRealProcessQuotaFile(file)) heavy.add(file);
    const actual = checkTestHygieneSource(file, entry.source);
    for (const [rule, counts] of remaining) {
      const allowed = counts.get(file) ?? 0;
      counts.delete(file);
      const matching = actual.filter(item => item.rule === rule);
      if (matching.length > allowed) findings.push(...matching.map(item => ({
        ...item, detail: `found ${matching.length}; allowed ${allowed} in this file`,
      })));
      if (matching.length < allowed) findings.push({ file, line: 1, rule: 'stale-hygiene-exemption', detail: `${rule}: reduce ${allowed} to ${matching.length}` });
    }
  }
  for (const [rule, counts] of remaining) for (const file of counts.keys()) {
    findings.push({ file, line: 1, rule: 'stale-hygiene-exemption', detail: `${rule}: file is no longer present` });
  }
  const exemptHeavy = new Set(exemptions.realProcessQuotaFiles);
  if (heavy.size > MAX_REAL_PROCESS_FILES) for (const file of heavy) if (!exemptHeavy.has(file)) {
    findings.push({ file, line: 1, rule: 'real-process-quota', detail: `${heavy.size} heavy files; limit ${MAX_REAL_PROCESS_FILES}` });
  }
  for (const file of exemptHeavy) if (heavy.size <= MAX_REAL_PROCESS_FILES || !heavy.has(file)) {
    findings.push({ file, line: 1, rule: 'stale-hygiene-exemption', detail: 'remove the heavy-file quota exemption' });
  }
  return findings;
}

async function findTestFiles(root: string, dir = ''): Promise<string[]> {
  const children = await readdir(resolve(root, dir), { withFileTypes: true });
  return (await Promise.all(children.map(child => {
    const path = dir ? `${dir}/${child.name}` : child.name;
    if (child.isDirectory() && !child.name.startsWith('.') && !['node_modules', 'dist', 'src', 'docs'].includes(child.name)) return findTestFiles(root, path);
    return child.isFile() && testFile.test(path) ? [path] : [];
  }))).flat();
}
export async function checkTestHygiene(root = process.cwd()): Promise<HygieneFinding[]> {
  const paths = (await findTestFiles(root)).sort();
  const entries = await Promise.all(paths.map(async file => ({ file, source: await readFile(resolve(root, file), 'utf8') })));
  return auditTestHygiene(entries, existingExemptions);
}

interface TimingEntry { file: string; ms: number; layer: Layer }
interface TimingReport {
  totals: Record<Layer, { ms: number; count: number }>;
  slowest: TimingEntry[];
  exceeded: TimingEntry[];
}
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
export function evaluateTestTimings(value: unknown): TimingReport {
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.files)) throw new Error('Invalid native test timings');
  const totals = { unit: { ms: 0, count: 0 }, integration: { ms: 0, count: 0 }, realProcess: { ms: 0, count: 0 } };
  const slowest: TimingEntry[] = [];
  for (const [path, ms] of Object.entries(value.files)) {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) throw new Error(`Invalid native test timing: ${path}`);
    const file = normalize(path);
    const layer = isUnitTest(file) ? 'unit' : isRealProcessQuotaFile(file) ? 'realProcess' : isIntegrationTest(file) ? 'integration' : undefined;
    if (!layer) continue;
    totals[layer].ms += ms;
    totals[layer].count++;
    slowest.push({ file, ms, layer });
  }
  slowest.sort((a, b) => b.ms - a.ms || a.file.localeCompare(b.file));
  return { totals, slowest, exceeded: slowest.filter(entry => entry.ms > TEST_BUDGETS[entry.layer].warnMs) };
}
export function formatTimingSummary(report: TimingReport, topN = 5): string {
  const totals = Object.entries(report.totals).map(([layer, { ms, count }]) => `${layer}: ${(ms / 1_000).toFixed(2)}s (${count} files)`);
  return [
    `Bun file timings (not wall time): ${totals.join(', ')}; ${report.exceeded.length} above strict threshold`,
    ...report.slowest.slice(0, topN).map(({ file, ms, layer }) => {
      const { targetMs, warnMs } = TEST_BUDGETS[layer];
      const marker = ms > warnMs ? ' [above strict threshold]' : ms > targetMs ? ' [above design budget]' : '';
      return `  ${ms}ms ${file}${marker}`;
    }),
  ].join('\n');
}

async function main(args: string[]): Promise<number> {
  if (!args.length) {
    const findings = await checkTestHygiene();
    for (const { file, line, rule, detail } of findings) console.error(`${file}:${line} ${rule}${detail ? ` (${detail})` : ''}`);
    if (!findings.length) console.log('Test hygiene checks passed');
    return findings.length ? 1 : 0;
  }
  const [mode, path, flag] = args;
  if (mode !== '--timings' || !path || path.startsWith('--') || args.length > 3 || (flag !== undefined && flag !== '--strict')) {
    throw new Error('Usage: bun scripts/checks/check-test-hygiene.ts [--timings <file> [--strict]]');
  }
  const report = evaluateTestTimings(JSON.parse(await readFile(path, 'utf8')));
  console.log(formatTimingSummary(report, 10));
  if (flag !== '--strict' || !report.exceeded.length) return 0;
  for (const { file, ms, layer } of report.exceeded) console.error(`${file}: ${ms}ms exceeds ${TEST_BUDGETS[layer].warnMs}ms`);
  return 1;
}
if (import.meta.main) {
  try { process.exitCode = await main(process.argv.slice(2)); }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
