import { afterAll, beforeAll, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { getAssetName, getBinaryName } from '../../../src/updates/names';
import { DaemonManager } from '../../../../cli/src/daemon/manager';
import { readDaemonMetadataFile } from '@jeffusion/bungee-types/daemon-file';
import { BinaryManager } from '../../../../cli/src/binary/manager';
import { Database } from 'bun:sqlite';
import { makeCanonicalTempDir } from '../../../../../tests/helpers/daemon-fixture';
import { runRecoveryInTerminal, identityRecoveryAnswers } from '../../../../../tests/helpers/recovery-terminal';

let root: string, server: ReturnType<typeof Bun.serve>;
let origin: string;
let initializedDirectory: string;
const binary = getBinaryName();
const fixtureKey = Buffer.alloc(32,7).toString('base64');
const project = resolve(import.meta.dir,'../../../../..');

beforeAll(async () => {
  root=makeCanonicalTempDir('bungee-runtime-updates');
  const workers=['config-storage-worker.js','plugin-state-worker.js','observability-worker.js'].map(name=>join(project,'packages/core/dist',name));
  const distPlugins = join(project, 'packages/core/dist/plugins');
  const release = join(root, '6.6.0');
  const pluginsDir = join(release, 'plugins');
  mkdirSync(pluginsDir, { recursive: true });
  for (const name of ['user-auth', 'request-logs']) {
    cpSync(join(distPlugins, name), join(pluginsDir, name), { recursive: true });
  }
  const staging = join(root, 'template');
  mkdirSync(staging);
  const result = await Bun.build({
    entrypoints: [resolve(import.meta.dir, '../../fixtures/updates-runtime.ts')],
    outdir: staging, naming: 'main.js', target: 'bun',
    plugins: [{ name: 'fixture-release-identity', setup(builder) {
      builder.onLoad({ filter: /[/\\]core-version\.ts$/ }, () => ({
        contents: `import { basename, dirname } from 'node:path'; export const CORE_HOST_VERSION = basename(dirname(process.execPath));`,
        loader: 'ts',
      }));
    } }],
  });
  if (!result.success) throw new Error(result.logs.join('\n'));
  const stagedWorkers = workers.map(worker => {
    const path = join(staging, worker.split('/').at(-1)!);
    cpSync(worker, path);
    return path;
  });
  const compiler = Bun.spawn([process.execPath, 'build', '--compile', join(staging, 'main.js'), ...stagedWorkers,
    '--outfile', join(release, binary)], { stdout: 'ignore', stderr: 'pipe' });
  const [compileError, compileExit] = await Promise.all([new Response(compiler.stderr).text(), compiler.exited]);
  if (compileExit !== 0) throw new Error(compileError);
  rmSync(staging, { recursive: true, force: true });
  // The compiled fixture derives its version from its installed directory.
  const tar = Bun.spawn(['tar', '-cf', '-', '-C', release, binary, 'plugins'], { stdout: 'pipe', stderr: 'pipe' });
  const [archive, tarError, tarExit] = await Promise.all([
    new Response(tar.stdout).arrayBuffer(), new Response(tar.stderr).text(), tar.exited,
  ]);
  if (tarExit !== 0) throw new Error(`Fixture archive failed (${tarExit}): ${tarError}`);
  const bytes = Bun.gzipSync(archive, { level: 1 });
  const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  server=Bun.serve({hostname:'127.0.0.1',port:0,fetch(request){
    if(new URL(request.url).pathname==='/archive')return new Response(bytes);
    if(new URL(request.url).pathname==='/latest')return Response.json({tag_name:'v6.6.1',draft:false,prerelease:false,published_at:'2026-10-26T00:00:00Z',
      html_url:'https://github.com/jeffusion/bungee/releases/tag/v6.6.1',assets:[{name:getAssetName(),state:'uploaded',size:bytes.length,
        digest,browser_download_url:`https://github.com/jeffusion/bungee/releases/download/v6.6.1/${getAssetName()}`}]});
    return new Response('unexpected fixture request',{status:501});
  }});origin=server.url.origin;
  const {dir,binaryPath,db,env}=nativeRecoveryFixture('initialized');
  const child=Bun.spawn([binaryPath,'--initialize-config',db],{cwd:dir,stdout:'pipe',stderr:'pipe',env});
  const [stdout,stderr,exit]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
  expect(exit,stderr+stdout).toBe(0);
  expect(stdout+stderr).not.toContain('bng_management_');
  const statePath = join(dir, 'plugin-state.db');
  expect(await Bun.file(statePath).exists()).toBe(true);
  // The negative case reads the copied database before a Worker opens it.
  const sealedPath = join(dir, 'plugin-state.sealed.db');
  const stateDb = new Database(statePath);
  try { stateDb.query('VACUUM INTO ?').run(sealedPath); }
  finally { stateDb.close(); }
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    rmSync(statePath + suffix, { force: true });
  }
  renameSync(sealedPath, statePath);
  expect(['-wal', '-shm', '-journal'].every(suffix => !existsSync(statePath + suffix))).toBe(true);
  initializedDirectory=dir;
},120_000);
afterAll(async()=>{await server?.stop(true);if(root)rmSync(root,{recursive:true,force:true});});

async function port():Promise<number>{const probe=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response()});const value=probe.port!;await probe.stop(true);return value;}
async function until<T>(read:()=>Promise<T>,valid:(value:T)=>boolean,timeout=45_000):Promise<T>{
  const end=performance.now()+timeout;let failure:unknown;
  while(performance.now()<end){try{const value=await read();if(valid(value))return value;}catch(error){failure=error;}await Bun.sleep(20);}
  throw new Error(`Update runtime did not converge: ${String(failure)}`);
}

function nativeRecoveryFixture(name: string) {
  const dir=join(root,name);
  mkdirSync(dir);
  const binaryPath=join(root,'6.6.0',binary);
  const db=join(dir,'config.db');
  const env={...process.env,BUNGEE_ROLE:'master',BUNGEE_INCLUDE_SYSTEM_PLUGINS:'false',PLUGINS_DIR:join(root,'6.6.0','plugins'),
    BUNGEE_ACCESS_DB_PATH:join(dir,'access.db'),BUNGEE_PLUGIN_SECRETS_KEY:fixtureKey,BUNGEE_TEST_UPDATE_ORIGIN:origin};
  return {dir,binaryPath,db,env};
}

function copyInitialDatabases(dir: string, db: string) {
  copyFileSync(join(initializedDirectory,'config.db'),db);
  copyFileSync(join(initializedDirectory,'plugin-state.db'),join(dir,'plugin-state.db'));
}

function readRecoveryRecords(dir: string) {
  const db = new Database(join(dir, 'plugin-state.db'), { readonly: true });
  try {
    return db.query<{key:string;version:number;value_json:string},[string]>(
      'SELECT key, version, value_json FROM plugin_durable_records WHERE namespace = ? ORDER BY key',
    ).all('user-auth').map(({key, version, value_json}) => ({key, version, value: JSON.parse(value_json)}));
  } finally { db.close(); }
}

async function runNativeRecoveryInput({binaryPath,db,env}: ReturnType<typeof nativeRecoveryFixture>, value: unknown) {
  const child=Bun.spawn([binaryPath,'--recover',db],{stdin:new Blob([JSON.stringify(value)]),stdout:'pipe',stderr:'pipe',env});
  const [stdout,stderr,code]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
  return {code,stdout,stderr};
}

test('compiled native recovery rejects invalid input and persists only the terminal identity reset',async()=>{
  const fixture=nativeRecoveryFixture('native-recover-input');
  const {dir,binaryPath,db,env}=fixture;
  // This rejects before reading stdin: a pass establishes the compiled entrypoint
  // and argv path separately from the pipe reader's lifecycle.
  const invalidArgs=Bun.spawn([binaryPath,'--recover'],{stdin:'ignore',stdout:'pipe',stderr:'pipe',env});
  const invalidArgsOut=await new Response(invalidArgs.stdout).text(),invalidArgsError=await new Response(invalidArgs.stderr).text();
  const invalidArgsCode=await invalidArgs.exited;
  const entrypointDiagnostic=JSON.stringify({platform:process.platform,arch:process.arch,bun:Bun.version,revision:Bun.revision,binary:binaryPath,code:invalidArgsCode,stdout:invalidArgsOut,stderr:invalidArgsError});
  expect(invalidArgsCode,`Compiled recovery entrypoint must reject missing database arguments before reading stdin: ${entrypointDiagnostic}`).toBe(1);
  expect(invalidArgsOut).not.toContain('"username"');
  expect(invalidArgsError).toContain('Offline recovery failed; no recovery input is logged.');
  expect(await Bun.file(db).exists()).toBe(false);
  copyInitialDatabases(dir,db);
  const rejectedIdentity=await runNativeRecoveryInput(fixture,{kind:'identity',plugin:'user-auth',payload:{operation:'reset',username:'admin',password:'Native recovery password 2026!',passwordConfirmation:'Native recovery password 2026!',reason:'Recover test administrator'}});
  expect(rejectedIdentity.code).toBe(1);expect(rejectedIdentity.stdout+rejectedIdentity.stderr).not.toContain('Native recovery password 2026!');
  expect(readRecoveryRecords(dir)).toEqual([]);

  const result=await runRecoveryInTerminal([binaryPath,'--recover',db,'--plugin','user-auth','--action','reset'],{env},identityRecoveryAnswers('admin','Native recovery password 2026!','Recover test administrator'));
  expect(result.code,result.output).toBe(0);
  const records=readRecoveryRecords(dir);
  const anchor=records.find(({key})=>key==='recovery-anchor');
  expect(anchor?.value).toMatchObject({schema:3});
  const userId=(anchor!.value as {userId:string}).userId;
  expect(userId).toBeTruthy();
  const record=records.find(({key})=>key==='user:'+userId);
  const credential=records.find(({key})=>key==='credential:'+userId);
  expect(record?.version,'Recovery must reach plugin durable storage before reporting success').toBe(1);
  expect(record!.value).toMatchObject({schema:3,user:{id:userId,username:'admin',disabled:false}});
  expect(credential!.value).toMatchObject({schema:3,credential:{temporary:false}});
  const hash=(credential!.value as {credential:{passwordHash:string}}).credential.passwordHash;
  expect(await Bun.password.verify('Native recovery password 2026!',hash)).toBe(true);
  expect(records.filter(({key})=>key.startsWith('session:')).every(({value})=>value.session===null)).toBe(true);
  expect(result.output).toContain('"username":"admin"');expect(result.output).not.toContain('Native recovery password 2026!');
});

test('real page update awaits confirmation before replacing the running binary',async()=>{
  const instance=join(root,'page'),data=join(instance,'data'),logs=join(instance,'logs'),run=join(instance,'run');
  mkdirSync(instance,{recursive:true,mode:0o700});chmodSync(instance,0o700);
  mkdirSync(join(instance,'bin'),{recursive:true,mode:0o700});chmodSync(join(instance,'bin'),0o700);
  mkdirSync(data,{recursive:true,mode:0o700});mkdirSync(logs,{mode:0o700});mkdirSync(run,{mode:0o700});
  cpSync(join(root,'6.6.0'),join(instance,'bin','6.6.0'),{recursive:true});
  writeFileSync(join(instance,'version.txt'),'6.6.0\n',{mode:0o600});chmodSync(join(instance,'version.txt'),0o600);
  writeFileSync(join(data,'plugin-secrets.key'),fixtureKey,{mode:0o600});
  const ports=new Set<number>();while(ports.size<4)ports.add(await port());const [publicPort,managementPort,controlPort,ingressPort]=[...ports];
  const env={...process.env,NODE_ENV:'test',BUNGEE_INSTALL_ROOT:instance,BUNGEE_TEST_UPDATE_ORIGIN:origin,
    BUNGEE_CONFIG_DB_PATH:join(data,'bungee.db'),BUNGEE_ACCESS_DB_PATH:join(logs,'access.db'),BUNGEE_MANAGEMENT_HOST:'127.0.0.1',
    BUNGEE_MANAGEMENT_PORT:String(managementPort),BUNGEE_MASTER_CONTROL_PORT:String(controlPort),BUNGEE_INGRESS_SUPERVISION_PORT:String(ingressPort),
    BUNGEE_PLUGIN_SECRETS_KEY:fixtureKey,WORKER_COUNT:'1',PORT:String(publicPort),BUNGEE_ROLE:'master'};
  const executable=join(instance,'bin','6.6.0',binary);chmodSync(executable,0o755);
  copyInitialDatabases(data,join(data,'bungee.db'));
  let child:ChildProcess|undefined;
  const manager=new DaemonManager((file,args,options)=>child=spawn(file,[...args],options),undefined,{configDirectory:instance,dataDirectory:data,logsDirectory:logs,runtimeDirectory:run,
    pidFile:join(instance,'bungee.pid'),logFile:join(logs,'daemon.log'),errorLogFile:join(logs,'daemon-error.log'),
    inheritedEnvironment:env,directLaunch:{executable,entrypoint:null}});
  const endpoint=`http://127.0.0.1:${managementPort}`;
  const metadataPath=join(run,'daemon.json');
  let stopped=false;
  try{
    await manager.start({workers:'1',port:String(publicPort)});
    const waitForRelease=()=>until(async()=>fetch(`${endpoint}/api/system/updates`).then(response=>response.json()),value=>value.latest?.version==='6.6.1');
    const beginPageUpdate=async()=>{
      const response=await fetch(`${endpoint}/api/system/updates`,{method:'POST',headers:{origin:endpoint,'content-type':'application/json'},
        body:JSON.stringify({operation_id:crypto.randomUUID(),current_version:'6.6.0',target_version:'6.6.1'})});
      expect(response.status).toBe(202);
    };
    await waitForRelease();
    const prior=await readDaemonMetadataFile(metadataPath,{runtimeDirectory:run});
    await beginPageUpdate();
    const waiting=await until(async()=>fetch(`${endpoint}/api/system/updates`).then(response=>response.json()),value=>value.operation?.phase==='awaiting_confirmation');
    expect((await fetch(`${endpoint}/health/data`)).status).toBe(200);
    expect(readFileSync(join(instance,'version.txt'),'utf8').trim()).toBe('6.6.0');
    expect((await readDaemonMetadataFile(metadataPath,{runtimeDirectory:run})).boot_nonce).toBe(prior.boot_nonce);
    const confirmed=await fetch(`${endpoint}/api/system/updates/confirm`,{method:'POST',headers:{origin:endpoint,'content-type':'application/json'},
      body:JSON.stringify({operation_id:waiting.operation.id,current_version:'6.6.0',target_version:'6.6.1'})});
    expect(confirmed.status).toBe(202);
    const status=await until(async()=>fetch(`${endpoint}/api/system/updates`).then(response=>response.json()),value=>['succeeded','failed','cancelled'].includes(value.operation?.phase));
    expect(status.operation.phase).toBe('succeeded');
    expect(status.running_version).toBe('6.6.1');expect(readFileSync(join(instance,'version.txt'),'utf8').trim()).toBe('6.6.1');
    const next=await readDaemonMetadataFile(join(run,'daemon.json'),{runtimeDirectory:run});
    expect(next.pid).toBe(prior.pid);expect(next.boot_nonce).not.toBe(prior.boot_nonce);expect(next.executable).toBe(join(instance,'bin','6.6.1',binary));
    const runtime=await fetch(`${endpoint}/api/config/runtime`).then(response=>response.json());expect(runtime.workers).toHaveLength(1);
    expect((await fetch(`${endpoint}/health/data`)).status).toBe(200);
    await manager.stop();
    stopped=true;
    const priorRoot=process.env.BUNGEE_INSTALL_ROOT;
    try{process.env.BUNGEE_INSTALL_ROOT=instance;expect(await BinaryManager.ensureBinary()).toBe(next.executable);}
    finally{if(priorRoot===undefined)delete process.env.BUNGEE_INSTALL_ROOT;else process.env.BUNGEE_INSTALL_ROOT=priorRoot;}
  }catch(error){
    const output=existsSync(join(logs,'daemon-error.log'))?readFileSync(join(logs,'daemon-error.log'),'utf8'):'';throw new Error(`${String(error)}\n${output}`);
  }finally{
    if(!stopped)try{await manager.stop();}catch(error){if(child?.pid){child.kill('SIGTERM');await until(async()=>{try{process.kill(child!.pid!,0);return false;}catch{return true;}},Boolean,5_000);}else throw error;}
  }
},120_000);
