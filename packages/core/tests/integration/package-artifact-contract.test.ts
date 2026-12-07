import { expect, test } from 'bun:test';
import { cp, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import packageManifest from '../../package.json';
import {RequestRetryAction} from '../../src/gateway/retry-action';

const packageRoot = resolve(import.meta.dir, '../..');
const dist = resolve(packageRoot, 'dist');

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
    throw error;
  }
}

test('published package artifacts satisfy the export and SDK contract', async () => {
  expect(packageManifest.scripts.dev).toBe('LOG_LEVEL=debug bun --watch src/main.ts');
  expect(packageManifest.main).toBe('./dist/main.js');
  expect(Reflect.get(packageManifest, 'types')).toBe('./dist/main.d.ts');
  expect(Object.entries(packageManifest.exports)).toEqual([[
    '.', {
      types: './dist/main.d.ts',
      default: './dist/main.js',
    },
  ], [
    './plugin', {
      types:'./dist/gateway/plugin.d.ts',
      default:'./dist/gateway/plugin.js',
    },
  ]]);
  expect(packageManifest.files).toEqual(['dist','README.md']);

  const packageTargets = [
    packageManifest.main,
    Reflect.get(packageManifest, 'types'),
    packageManifest.exports['.'].types,
    packageManifest.exports['.'].default,
    packageManifest.exports['./plugin'].types,
    packageManifest.exports['./plugin'].default,
  ];
  for (const target of packageTargets) {
    expect(typeof target).toBe('string');
    if (typeof target !== 'string') throw new TypeError('package target must be a string');
    expect(target.startsWith('./')).toBeTrue();
    expect(await exists(resolve(packageRoot, target))).toBeTrue();
  }

  for (const stale of ['master.js', 'worker.js', 'packages']) {
    expect(await exists(resolve(dist, stale))).toBeFalse();
  }
  expect(await exists(resolve(dist, 'plugins'))).toBeTrue();
  const sdk = await import(resolve(dist, 'gateway/plugin.js'));
  expect(typeof sdk.definePlugin).toBe('function');
  expect(Reflect.get(sdk,'createBodyHandle')).toBeUndefined();
  expect(typeof sdk.createPluginHooks).toBe('function');
  expect(await exists(resolve(dist, 'gateway/body-contracts.d.ts'))).toBeTrue();
  // Docker publishes dist only. Resolve the package name in that exact layout,
  // without a repository tsconfig mapping or source directories to hide errors.
  const isolated=await mkdtemp(resolve(tmpdir(),'bungee-sdk-package-'));
  try{
    const installed=resolve(isolated,'node_modules/@jeffusion/bungee-core');
    await mkdir(installed,{recursive:true});await cp(dist,resolve(installed,'dist'),{recursive:true});
    await writeFile(resolve(installed,'package.json'),JSON.stringify(packageManifest));

    // Bundled plugins carry their own SDK classes; the host must still recognize their retry actions.
    const bundledEntry = resolve(isolated, 'bundled-repair-plugin.ts');
    const outdir = resolve(isolated, 'bundled-out');
    await writeFile(bundledEntry, `
      import { definePlugin, RequestRetryAction, type PluginHooks } from '@jeffusion/bungee-core/plugin';
      export default definePlugin(class {
        static readonly name = 'artifact-repair-fixture';
        static readonly version = '1.0.0';
        bodyRequirements() { return { request: 'none' as const }; }
        register(hooks: PluginHooks) {
          hooks.onResponse.tap('repair', () => {
            throw new RequestRetryAction({ repaired: true }, 'repair-retry');
          });
        }
      });
    `);
    const bundled = await Bun.build({ entrypoints: [bundledEntry], outdir, target: 'bun', format: 'esm', naming: 'index.js' });
    expect(bundled.success).toBe(true);
    const repairModule = await import(resolve(outdir, 'index.js'));
    const repairHooks = sdk.createPluginHooks();
    new repairModule.default().register(repairHooks);
    const action = await repairHooks.onResponse.promise(new Response(null, { status: 400 }), {
      responseOrigin: 'upstream',
    }).catch((error: unknown) => error);
    expect(action instanceof RequestRetryAction).toBe(true);
    expect(action instanceof sdk.RequestRetryAction).toBe(true);
    expect(new Error('RequestRetryAction') instanceof RequestRetryAction).toBe(false);
    expect(action.body).toEqual({ repaired: true });

    await writeFile(resolve(isolated,'check.ts'),"import {definePlugin,createPluginHooks} from '@jeffusion/bungee-core/plugin'; if(typeof definePlugin!=='function'||typeof createPluginHooks!=='function')process.exit(1); console.log('sdk-package-ok');");
    const probe=Bun.spawnSync({cmd:[process.execPath,resolve(isolated,'check.ts')],cwd:isolated,stdout:'pipe',stderr:'pipe'});
    expect(new TextDecoder().decode(probe.stderr)).toBe('');expect(probe.exitCode).toBe(0);
    expect(new TextDecoder().decode(probe.stdout).trim()).toBe('sdk-package-ok');
  }finally{await rm(isolated,{recursive:true,force:true});}
}, 120_000);
