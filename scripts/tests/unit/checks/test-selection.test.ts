import { describe, expect, test } from 'bun:test';
import { buildRelations, discoverTests, selectTests, validatePlan, type Snapshot, type TestPlan } from '../../../checks/test-selection';

const modules = ['root','scripts','packages/core','packages/ui','packages/cli','packages/llms','plugins/a','plugins/b','plugins/c'];
const paths = modules.flatMap(module => ['unit','integration'].map(phase => `${module === 'root' ? '' : module + '/'}tests/${phase}/sample.test.ts`));
const sha = 'a'.repeat(40), tree = 'b'.repeat(64);
const snapshot: Snapshot = {
  'plugins/a/manifest.json': '{"name":"a"}',
  'plugins/b/manifest.json': '{"name":"b","dependencies":{"a":"*"}}',
  'plugins/c/manifest.json': '{"name":"c","dependencies":{"b":"*"}}',
  'plugins/a/server/index.ts': "import {codec} from '@jeffusion/bungee-llms/plugin-api';",
};
function plan(changed: string[], overrides: Partial<Parameters<typeof selectTests>[0]> = {}): TestPlan {
  return selectTests({ paths, changed, relations: buildRelations(snapshot), base: sha, testCommit: sha, tree, ...overrides });
}
const entry = (module: string, phase: string) => `${module === 'root' ? '' : module + '/'}tests/${phase}/sample.test.ts`;

describe('test scope selection', () => {
  test('shared menu contracts and core storage/API changes retain full regression selection', () => {
    const added = [
      'packages/types/tests/unit/menus.test.ts',
      'packages/core/tests/integration/ui-menus.test.ts',
    ];
    for (const file of ['packages/types/src/menus.ts', 'packages/core/src/master-runtime/menu-api.ts', 'packages/core/scripts/generate-icon-resources.ts']) {
      const selected = plan([file], { paths: [...paths, ...added] });
      expect(selected.mode).toBe('full');
      expect(selected.files.unit).toContain(added[0]);
      expect(selected.files.integration).toContain(added[1]);
    }
  });
  test('discovers category entries, including tests of helpers, without discovering support files', () => {
    expect(discoverTests([...paths, 'tests/helpers/fake.test.ts', 'tests/fixtures/fake.test.ts', 'tests/fixtures/example/tests/unit/fake.test.ts', 'tests/manual/fake.test.ts', 'node_modules/x/tests/unit/fake.test.ts', 'dist/tests/unit/fake.test.ts', 'tests/integration/helpers/fixture.test.ts'])).toEqual({
      unit: paths.filter(p => p.includes('/unit/')).sort(),
      integration: [...paths.filter(p => p.includes('/integration/')), 'tests/integration/helpers/fixture.test.ts'].sort(),
    });
  });
  test.each(['docs/a.md','docs/image.png','AGENTS.md','packages/core/AGENTS.md','README_zh.md','plugins/a/LICENSE','packages/ui/docs/style.md','.agents/skills/scripts/SKILL.md'])('explicit documentation whitelist: %s', file => {
    expect(plan([file])).toMatchObject({ mode: 'none', build: false, files: { unit: [], integration: [] } });
  });
  test.each(['tests/fixtures/README.md','plugins/a/tests/fixtures/README.md','unrecognized.md'])('markdown alone does not exempt inputs: %s', file => {
    expect(plan([file]).mode).not.toBe('none');
    expect(plan([file]).files.unit).toEqual(discoverTests(paths).unit);
  });
  test.each(['packages/core/src/a.ts','packages/types/src/a.ts','scripts/build/a.ts','scripts/runtime/a.ts','scripts/release/a.ts','scripts/checks/select-tests.ts','package.json','bun.lock','.github/workflows/ci.yml','unknown/file.ts','plugins/a/package.json','packages/ui/vite.config.ts'])('full fallback: %s', file => {
    expect(plan([file]).mode).toBe('full'); expect(plan([file]).files).toEqual(discoverTests(paths));
  });
  test.each(['packages/ui/src/App.svelte','plugins/a/ui/settings.html'])('UI changes build and run all unit tests: %s', file => {
    const value = plan([file]);
    expect(value.mode).toBe('affected'); expect(value.files.unit).toEqual(discoverTests(paths).unit);
    expect(value.build).toBe(true);
    expect(value.files.integration).toEqual([]);
  });
  test('server includes transitive reverse dependencies, core/root integration', () => {
    const value = plan(['plugins/a/server/index.ts']);
    expect(value.files.integration).toEqual(['plugins/a','plugins/b','plugins/c','packages/core','root'].map(m => entry(m,'integration')).sort());
  });
  test('plugin server changes select package integration consumers of the plugin', () => {
    const cli = entry('packages/cli','integration');
    const relations = buildRelations({ ...snapshot, 'plugins/a/server/api.ts': 'export const value = 1;',
      [cli]: "import {value} from '../../../../plugins/a/server/api';" });
    const result = plan(['plugins/a/server/index.ts'], { relations });
    expect(result.mode).toBe('affected');
    expect(result.files.integration).toEqual(['plugins/a','plugins/b','plugins/c','packages/cli','packages/core','root'].map(m => entry(m,'integration')).sort());
  });
  test('plugin changes select CLI recovery that uses the built plugin', async () => {
    const cli = 'packages/cli/tests/integration/commands/recovery-file.test.ts';
    const manifest = 'plugins/user-auth/manifest.json';
    const relations = buildRelations(Object.fromEntries(await Promise.all([cli, manifest].map(async file =>
      [file, await Bun.file(new URL(`../../../../${file}`, import.meta.url)).text()] as const))));
    const result = plan(['plugins/user-auth/server/control.ts'], {
      paths: [...paths, cli, entry('plugins/user-auth', 'integration')], relations,
    });
    expect(result.mode).toBe('affected');
    expect(result.build).toBe(true);
    expect(result.files.integration).toContain(cli);
  });
  test('manifest includes dependent integrations and multiple edits form a sorted union', () => {
    const value = plan(['plugins/a/manifest.json','packages/cli/src/index.ts','docs/a.md','plugins/a/manifest.json']);
    expect(value.files.integration).toEqual(['plugins/a','plugins/b','plugins/c','packages/core','packages/cli','root'].map(m => entry(m,'integration')).sort());
    expect(new Set(value.reasons).size).toBe(value.reasons.length);
  });
  test('CLI scope', () => {
    expect(plan(['packages/cli/src/index.ts']).files.integration).toEqual(['packages/cli','packages/core','root'].map(m => entry(m,'integration')).sort());
  });
  test('LLMS includes direct SDK consumers and reverse dependencies', () => {
    expect(plan(['packages/llms/src/index.ts']).files.integration).toEqual(['packages/llms','plugins/a','plugins/b','plugins/c','packages/core','root'].map(m => entry(m,'integration')).sort());
  });
  test('adapter and catalog changes retain Router process coverage through the actual declared dependency chain', async () => {
    const snapshot: Snapshot = {};
    for (const plugin of ['models-dev','llm-protocol-adapter','codex-router']) {
      const path = `plugins/${plugin}/manifest.json`;
      snapshot[path] = await Bun.file(new URL(`../../../../${path}`, import.meta.url)).text();
    }
    const paths = [
      'plugins/models-dev/tests/integration/manager.test.ts',
      'plugins/llm-protocol-adapter/tests/unit/service.test.ts',
      'plugins/codex-router/tests/unit/history-protocol.test.ts',
      'packages/core/tests/integration/plugins/llm-protocol-adapter.test.ts',
      'tests/integration/codex-router-real-process.test.ts',
    ];
    const relations = buildRelations(snapshot);
    expect([...relations.reversePlugins.get('plugins/llm-protocol-adapter')!]).toContain('plugins/codex-router');
    for (const changed of ['plugins/models-dev/server/reasoning.ts','plugins/llm-protocol-adapter/server/service.ts']) {
      const result = plan([changed], {paths, relations});
      expect(result.mode).toBe('affected');
      expect(result.files.integration).toContain('packages/core/tests/integration/plugins/llm-protocol-adapter.test.ts');
      expect(result.files.integration).toContain('tests/integration/codex-router-real-process.test.ts');
      expect(result.files.unit).toContain('plugins/llm-protocol-adapter/tests/unit/service.test.ts');
    }
  });
  test('TPS service, UI, manifest and shared metering dependencies retain their corresponding coverage', () => {
    const tps = 'plugins/llm-tps';
    const tpsPaths = [...paths, ...['unit','integration'].map(phase => entry(tps,phase)), ...['unit','integration'].map(phase => entry('plugins/token-metering',phase))];
    const relations = buildRelations({...snapshot,
      'plugins/token-metering/manifest.json':'{"name":"token-metering"}',
      'plugins/llm-tps/manifest.json':'{"name":"llm-tps","dependencies":{"token-metering":"*"}}',
    });
    for(const changed of ['plugins/llm-tps/server/index.ts','plugins/llm-tps/manifest.json','plugins/token-metering/server/index.ts','packages/core/src/plugin-services.ts']) {
      const result=plan([changed],{paths:tpsPaths,relations});
      expect(result.files.integration).toContain(entry(tps,'integration'));
      expect(result.files.unit).toEqual(discoverTests(tpsPaths).unit);
    }
    const ui=plan(['plugins/llm-tps/ui/TpsWidget.svelte'],{paths:tpsPaths,relations});
    expect(ui.files.integration).toEqual([]);
    expect(ui.files.unit).toEqual(discoverTests(tpsPaths).unit);
  });
  test('direct tests select that entry with all units; deleted tests cannot become execution paths', () => {
    expect(plan([entry('plugins/b','integration')]).files.integration).toEqual([entry('plugins/b','integration')]);
    expect(plan(['plugins/b/tests/integration/removed.test.ts']).files.integration).toEqual([]);
    expect(plan([entry('plugins/a','unit')]).files.unit).toEqual(discoverTests(paths).unit);
  });
  test('module support includes all module layers and confirmed cross-module consumers', () => {
    const relations = buildRelations({ ...snapshot, 'packages/core/tests/helpers/util.ts': 'export const x = 1;', 'plugins/a/tests/integration/a.ts': "import {x} from '../../../../packages/core/tests/helpers/util';" });
    const value = plan(['packages/core/tests/helpers/util.ts'], { relations });
    expect(value.files.integration).toEqual(['packages/core','plugins/a'].map(m => entry(m,'integration')).sort());
    expect(plan(['tests/helpers/shared.ts']).mode).toBe('full');
  });
  test('directory/resource references register consumers for the owning support module', () => {
    const relations = buildRelations({ ...snapshot, 'packages/core/tests/fixtures/data.json': '{}', 'packages/core/tests/helpers/changed.ts': '',
      'plugins/a/tests/integration/a.ts': "const path = new URL('../../../../packages/core/tests/fixtures', import.meta.url);" });
    expect(plan(['packages/core/tests/helpers/changed.ts'], { relations }).files.integration).toEqual(['packages/core','plugins/a'].map(m => entry(m,'integration')).sort());
  });
  test('modules without tests broaden to full and explain why', () => {
    for (const file of ['plugins/missing/server/a.ts','plugins/missing/ui/index.svelte']) {
      const value = plan([file]); expect(value.mode).toBe('full');
      expect(value.reasons).toContain('no-module-tests:plugins/missing');
    }
  });
  test('explicit full and empty diffs', () => {
    expect(plan([], { full: true }).files).toEqual(discoverTests(paths)); expect(plan([]).mode).toBe('none');
  });
});

describe('dependency evidence', () => {
  test('unions old/current manifest, confirmed literal imports, aliases and helper resources', () => {
    const before = { ...snapshot, 'plugins/c/server/ref.ts': "export {thing} from '../../a/server/api';", 'plugins/a/server/api.ts': 'export const thing=1;' };
    const after = { 'plugins/b/manifest.json': '{"name":"b"}', 'plugins/c/manifest.json': '{"name":"c"}', 'plugins/c/server/ref.ts': "// import '../../b/server/api'\nconst text=\"../../missing/server/api\";" };
    const relations = buildRelations(before, after);
    expect([...relations.reversePlugins.get('plugins/a')!].sort()).toEqual(['plugins/b','plugins/c']);
    expect([...relations.llmsConsumers]).toEqual(['plugins/a']);
  });
  test('invalid manifest/dependencies fail instead of empty plan', () => {
    expect(() => buildRelations({ 'plugins/a/manifest.json': '{' })).toThrow();
    expect(() => buildRelations({ 'plugins/a/manifest.json': '{"name":"a","dependencies":{"missing":"*"}}' })).toThrow('Unknown plugin dependency');
    expect(() => buildRelations({ 'plugins/a/manifest.json': '{"name":"a","dependencies":[]}' })).toThrow('Invalid dependencies');
    expect(() => buildRelations({ 'plugins/a/manifest.json': '{"name":"a"}', 'plugins/b/manifest.json': '{"name":"a"}' })).toThrow('Duplicate plugin name');
    expect(() => buildRelations({ 'plugins/a/manifest.json': '{"name":"a","dependencies":{"a":4}}' })).toThrow('Invalid dependency range');
  });
});

describe('plan validation', () => {
  test('accepts generated plan', () => { const value = plan(['plugins/a/server/index.ts']); expect(validatePlan(value, paths)).toBe(value); });
  test('Docker-sensitive paths enable the check without changing ordinary regression selection', () => {
    for (const file of ['Dockerfile', '.dockerignore', 'scripts/runtime/docker-entrypoint.sh', 'scripts/runtime/healthcheck.sh', 'tests/manual/docker-interrupted-publication.ts']) {
      expect(plan([file]).docker).toBe(true);
    }
    for (const file of ['packages/core/src/a.ts', 'packages/ui/src/App.svelte', 'plugins/a/server/index.ts', 'docs/a.md']) {
      expect(plan([file]).docker).toBe(false);
    }
    expect(plan([], { full: true }).docker).toBe(false);
    expect(() => validatePlan({ ...plan([]), docker: true }, paths)).toThrow('Invalid empty test plan');
    expect(() => validatePlan({ ...plan([]), docker: 'false' }, paths)).toThrow('Invalid test plan');
  });
  test.each(['../tests/unit/fake.test.ts','/tests/unit/fake.test.ts','tests/unit/missing.test.ts','tests/unit/../unit/sample.test.ts','tests\\unit\\sample.test.ts'])('rejects invalid paths: %s', file => {
    const value = plan(['plugins/a/server/index.ts']); value.files.unit = [file]; expect(() => validatePlan(value, paths)).toThrow();
  });
  test('rejects duplicates, wrong phase, schema, and inconsistent none mode', () => {
    for (const mutate of [
      (p: TestPlan) => p.files.unit.push(p.files.unit[0]!),
      (p: TestPlan) => p.files.integration.push(p.files.unit[0]!),
      (p: TestPlan) => { p.version = 2 as 1; },
      (p: TestPlan) => { p.mode = 'none'; },
    ]) { const value = plan(['plugins/a/server/index.ts']); mutate(value); expect(() => validatePlan(value, paths)).toThrow(); }
  });
  test('full and active unit plans cannot omit discovered tests', () => {
    const full = plan([], { full: true }); full.files.integration.pop(); expect(() => validatePlan(full, paths)).toThrow('Incomplete');
    const active = plan(['plugins/a/server/index.ts']); active.files.unit.pop(); expect(() => validatePlan(active, paths)).toThrow('Incomplete');
  });
});
