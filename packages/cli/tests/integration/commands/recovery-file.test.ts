import {afterAll, afterEach, beforeAll, expect, test} from 'bun:test';
import {Database} from 'bun:sqlite';
import {cp, mkdtemp, rm, writeFile, symlink, rename, link, chmod} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import type {WindowsAclAdapter, WindowsAclSnapshot} from '@jeffusion/bungee-types/daemon-file';
import {openRecoveryInputFile} from '../../../src/commands/recovery-file';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {runRecoveryInTerminal, identityRecoveryAnswers} from '../../../../../tests/helpers/recovery-terminal';
import {setPolicy,publication,stateRpc,readKey} from '../../../../../plugins/token-budget/server/ledger';
import {createIngress} from '../../../../../plugins/token-budget/server/policy';
import {PluginDurableStateStore} from '../../../../core/src/plugin-durable-state';
import {__testEnsureWindowsAcl,__testReadWindowsAcl} from '../../../../types/src/daemon-file';
import {initializePluginSecretsKey} from '../../../src/config/plugin-secrets-key';
import {recoverCommand} from '../../../src/commands/recover';
import {initializeConfigurationDatabase} from '../../../../core/src/master-runtime/initialize-configuration';

const dirs: string[] = [];
afterEach(async()=>{for(const dir of dirs.splice(0)) await rm(dir,{recursive:true,force:true});});
async function fixture() {
  const dir=await mkdtemp(join(tmpdir(),'bungee-recovery-input-'));dirs.push(dir);
  const path=join(dir,'input.json');await writeFile(path,'{"kind":"identity"}',{mode:0o600});
  return {dir,path};
}
const secure: WindowsAclSnapshot={ownerSid:'S-1-5-21-1',currentSid:'S-1-5-21-1',entries:['S-1-5-21-1','S-1-5-18','S-1-5-32-544'].map(sid=>({sid,access:'allow' as const,rights:2032127,inheritance:0,propagation:0,inherited:false}))};
function adapter(read: WindowsAclAdapter['read']): WindowsAclAdapter {
  return {read,async set(){throw new Error('untrusted recovery input must not have its ACL repaired');}};
}

test('Windows recovery input accepts a verified descriptor and rejects public or inherited ACLs without repair',async()=>{
  const {path}=await fixture();
  const file=await openRecoveryInputFile(path,{platform:'win32',windowsAcl:adapter(async()=>secure)});
  try{expect(await file.readFile('utf8')).toBe('{"kind":"identity"}');}finally{await file.close();}
  for(const entries of [
    [...secure.entries,{...secure.entries[0]!,sid:'S-1-1-0'}],
    secure.entries.map(entry=>({...entry,inherited:true})),
    secure.entries.filter(entry=>entry.sid!==secure.currentSid),
  ]) await expect(openRecoveryInputFile(path,{platform:'win32',windowsAcl:adapter(async()=>({...secure,entries}))})).rejects.toThrow('Windows ACL validation failed');
});

test('recovery input rejects symlinks, hardlinks, directories and oversized files before ACL inspection',async()=>{
  const {dir,path}=await fixture();
  const alias=join(dir,'alias.json');await symlink(path,alias);
  const oversized=join(dir,'large.json');await writeFile(oversized,'x'.repeat(8193),{mode:0o600});
  const options={platform:'win32' as const,windowsAcl:adapter(async()=>{throw Error('unexpected ACL read');})};
  for(const unsafe of [alias,dir,oversized]) await expect(openRecoveryInputFile(unsafe,options)).rejects.toThrow('owner-only regular file');
  const hardlink=join(dir,'hardlink.json');await link(path,hardlink);
  await expect(openRecoveryInputFile(hardlink,options)).rejects.toThrow('owner-only regular file');
});

test('Windows recovery input rejects path replacement during ACL inspection',async()=>{
  const {path}=await fixture();
  await expect(openRecoveryInputFile(path,{platform:'win32',windowsAcl:adapter(async()=>{
    await rename(path,path+'.old');await writeFile(path,'{"replacement":true}',{mode:0o600});return secure;
  })})).rejects.toThrow('owner-only regular file');
});

test('Windows recovery input fails closed when the ACL probe fails',async()=>{
  const {path}=await fixture();
  await expect(openRecoveryInputFile(path,{platform:'win32',windowsAcl:adapter(async()=>{throw Error('ACL probe failed');})})).rejects.toThrow('ACL probe failed');
});

 test('Windows recovery input rejects a compliant DACL with missing or foreign ownership',async()=>{
  const {path}=await fixture();
  for(const ownerSid of [undefined,'S-1-5-21-2']) {
    await expect(openRecoveryInputFile(path,{platform:'win32',windowsAcl:adapter(async()=>({...secure,ownerSid}))})).rejects.toThrow('owned by the current user');
  }
});

const entry=fileURLToPath(new URL('../../../../core/dist/main.js', import.meta.url));
const command=pathToFileURL(fileURLToPath(new URL('../../../src/commands/recover.ts', import.meta.url))).href;
const directLaunch={executable:process.execPath,entrypoint:entry};
const RECOVERY_PLUGIN_MANIFESTS = {
  'user-auth': '../../../../../plugins/user-auth/manifest.json',
  'token-budget': '../../../../../plugins/token-budget/manifest.json',
  'token-metering': '../../../../../plugins/token-metering/manifest.json',
  'key-access': '../../../../../plugins/key-access/manifest.json',
  'token-stats': '../../../../../plugins/token-stats/manifest.json',
  'models-dev': '../../../../../plugins/models-dev/manifest.json',
} as const;
let minimalPluginsDir: string;
let recoveryTemplateDir: string;
let templateKey: string;

beforeAll(async () => {
  const source = fileURLToPath(new URL('../../../../core/dist/plugins', import.meta.url));
  minimalPluginsDir = await mkdtemp(join(tmpdir(), 'bungee-recover-plugins-'));
  for (const [plugin, manifest] of Object.entries(RECOVERY_PLUGIN_MANIFESTS)) {
    const {name} = await Bun.file(new URL(manifest, import.meta.url)).json();
    if (name !== plugin) throw new Error(`Unexpected recovery plugin name in ${manifest}`);
    await cp(join(source, plugin), join(minimalPluginsDir, plugin), { recursive: true });
  }
  recoveryTemplateDir = await mkdtemp(join(tmpdir(), 'bungee-recover-template-'));
  templateKey = await initializeRecoveryFixture(recoveryPaths(recoveryTemplateDir));
  // Copies must be readable without a Worker opening them or creating WAL sidecars.
  const statePath = join(recoveryTemplateDir, 'plugin-state.db');
  const sealedPath = join(recoveryTemplateDir, 'plugin-state.sealed.db');
  const stateDb = new Database(statePath);
  try { stateDb.query('VACUUM INTO ?').run(sealedPath); }
  finally { stateDb.close(); }
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    await rm(statePath + suffix, { force: true });
  }
  await rename(sealedPath, statePath);
  for (const suffix of ['-wal', '-shm', '-journal']) {
    expect(await Bun.file(statePath + suffix).exists()).toBe(false);
  }
});
afterAll(async () => {
  if (recoveryTemplateDir) await rm(recoveryTemplateDir, { recursive: true, force: true });
  if (minimalPluginsDir) await rm(minimalPluginsDir, { recursive: true, force: true });
});

async function recoveryFixture() {
  const dir=await mkdtemp(join(tmpdir(),'bungee-recover-file-'));dirs.push(dir);
  return recoveryPaths(dir);
}

function recoveryPaths(dir: string) {
  const db=join(dir,'config.db');
  const env={HOME:dir,USERPROFILE:dir,BUNGEE_CONFIG_DB_PATH:db,BUNGEE_ACCESS_DB_PATH:join(dir,'access.db'),
    BUNGEE_INCLUDE_SYSTEM_PLUGINS:'false',PLUGINS_DIR:minimalPluginsDir};
  return {dir,db,env};
}

async function withRecoveryEnv<T>(env: Record<string,string>, run: ()=>Promise<T>): Promise<T> {
  const prior=Object.entries(env).map(([key,value])=>{
    const previous=process.env[key];
    process.env[key]=value;
    return [key,previous] as const;
  });
  try{return await run();}
  finally{for(const [key,value] of prior) {
    if(value===undefined) delete process.env[key];
    else process.env[key]=value;
  }}
}

async function initializeRecoveryFixture({db,env}: Awaited<ReturnType<typeof recoveryFixture>>) {
  const key=await initializePluginSecretsKey(db);
  await withRecoveryEnv({...env,BUNGEE_PLUGIN_SECRETS_KEY:key},()=>initializeConfigurationDatabase({configDbPath:db}));
  return key;
}

async function copyRecoveryTemplate(dir: string): Promise<string> {
  for (const name of ['config.db', 'plugin-state.db']) {
    await cp(join(recoveryTemplateDir, name), join(dir, name));
  }
  // Use the production writer so the copied fixture retains the platform's key protections.
  return initializePluginSecretsKey(join(dir, 'config.db'), templateKey);
}

async function secureRecoveryInput(file: string) {
  if(process.platform!=='win32') {await chmod(file,0o600);return;}
  // Elevated runners can create files owned by Administrators; ACL repair preserves ownership.
  const {currentSid}=await __testReadWindowsAcl(file);
  const owner=Bun.spawn(['icacls.exe',file,'/setowner','*'+currentSid],{stdout:'pipe',stderr:'pipe'});
  const output=await new Response(owner.stdout).text()+await new Response(owner.stderr).text();
  expect(await owner.exited,output).toBe(0);
  await __testEnsureWindowsAcl(file,'file');
  const acl=await __testReadWindowsAcl(file);
  expect(acl.ownerSid).toBe(acl.currentSid);
}

function identityInput(password: string) {
  return JSON.stringify({kind:'identity',plugin:'user-auth',payload:{operation:'reset',username:'admin',
    password,passwordConfirmation:password,reason:'Recover test administrator'}});
}

test('CLI rejects unsafe recovery files, missing instance key and non-terminal identity input',async()=>{
  const fixture=await recoveryFixture();
  const {dir,db,env}=fixture;
  const file=join(dir,'recovery.json'),alias=join(dir,'linked.json');
  const filePassword='File recovery password 2026!';
  const pipedPassword='Piped synthetic recovery password 2026!';
  await writeFile(file,identityInput(filePassword),{mode:0o644});await symlink(file,alias);
  if(process.platform==='win32') {
    await secureRecoveryInput(file);
    const grant=Bun.spawn(['icacls.exe',file,'/grant','*S-1-1-0:(R)'],{stdout:'pipe',stderr:'pipe'});
    const output=await new Response(grant.stdout).text()+await new Response(grant.stderr).text();
    expect(await grant.exited,output).toBe(0);
  } else {
    await chmod(file, 0o644);
  }
  await withRecoveryEnv(env,async()=>{
    await expect(recoverCommand({file,directLaunch})).rejects.toThrow(process.platform==='win32'?'Windows ACL validation failed':'owner-only regular file');
    expect(await Bun.file(db).exists()).toBe(false);
    await secureRecoveryInput(file);
    await expect(recoverCommand({file:alias,directLaunch})).rejects.toThrow('owner-only regular file');
    expect(await Bun.file(db).exists()).toBe(false);
    await expect(recoverCommand({directLaunch})).rejects.toThrow('Plugin secrets key is missing');
    expect(await Bun.file(db).exists()).toBe(false);
  });
  await copyRecoveryTemplate(dir);
  const source=`import {recoverCommand} from ${JSON.stringify(command)};await recoverCommand({file:process.argv[1],directLaunch:${JSON.stringify(directLaunch)}});`;
  for(const input of [{args:[file],stdin:'ignore' as const,password:filePassword},
    {args:[],stdin:new Blob([identityInput(pipedPassword)]),password:pipedPassword}]) {
    const child=Bun.spawn([process.execPath,'-e',source,...input.args],{stdin:input.stdin,stdout:'pipe',stderr:'pipe',env:{...process.env,...env}});
    const [stdout,stderr,code]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
    expect(code).toBe(1);
    expect(stderr.includes('Offline recovery failed; no recovery input is logged.')).toBe(true);
    expect((stdout+stderr).includes(input.password)).toBe(false);
  }
  const unchanged=new Database(join(dir,'plugin-state.db'),{readonly:true});
  try{expect(unchanged.query('SELECT key FROM plugin_durable_records WHERE namespace = ?').all('user-auth')).toEqual([]);}finally{unchanged.close();}
});

test('CLI reconciles plugin state from a file and uses the instance key for terminal recovery',async()=>{
  const fixture=await recoveryFixture();
  const {dir,env}=fixture;
  const persistedKey=await copyRecoveryTemplate(dir);
  const file=join(dir,'recovery.json');
  const storage=new Database(join(dir,'plugin-state.db'));
  try{
    const budget=new PluginDurableStateStore(storage).forNamespace('token-budget');
    const target={requestId:'request',attemptId:'attempt',principal:{domain:'data' as const,keyId:'key',credentialVersion:1},routeId:'route',serviceId:null,upstreamId:'upstream',url:'https://example.test',model:null,now:Date.UTC(2026,0,31)};
    await setPolicy(budget,'key',{mode:'monthly',limit:100});
    const snapshot=createIngress().plan(target,(await publication(budget)).value,null).snapshot!;
    await stateRpc('prepare',{snapshot},{state:budget,...target});
  }finally{storage.close();}
  await writeFile(file,JSON.stringify({kind:'plugin-state',plugin:'token-budget',payload:{keyId:'key',requestId:'request',attemptId:'attempt',inputTokens:3,outputTokens:4,reason:'Verified upstream usage'}}),{mode:0o600});
  await secureRecoveryInput(file);
  await withRecoveryEnv(env,()=>recoverCommand({file,directLaunch}));
  const settled=new Database(join(dir,'plugin-state.db'),{readonly:true});
  try{
    const get=settled.query<{version:number;value_json:string},[string,string]>('SELECT version,value_json FROM plugin_durable_records WHERE namespace = ? AND key = ?');
    expect(await readKey({async get(key){
      const row=get.get('token-budget',key);
      return row ? {key,version:row.version,value:JSON.parse(row.value_json)} : null;
    }},'key')).toMatchObject({cumulative:7,monthly:{'2026-01':7},unresolved:{}});
  }finally{settled.close();}
  const checkedEntry=join(dir,'checked-recovery.ts');
  await writeFile(checkedEntry,`if(process.env.BUNGEE_PLUGIN_SECRETS_KEY!==await Bun.file(${JSON.stringify(join(dir,'plugin-secrets.key'))}).text())throw new Error('Recovery did not use the instance key');
const child=Bun.spawn([process.execPath,${JSON.stringify(entry)},...process.argv.slice(2)],{stdin:'inherit',stdout:'inherit',stderr:'inherit',env:process.env});process.exit(await child.exited);`);
  const interactive=`import {recoverCommand} from ${JSON.stringify(command)};await recoverCommand({plugin:'user-auth',action:'reset',directLaunch:{executable:process.execPath,entrypoint:${JSON.stringify(checkedEntry)}}});`;
  const password='File recovery password 2026!';
  const inheritedKey=Buffer.alloc(32,91).toString('base64');
  const result=await runRecoveryInTerminal([process.execPath,'-e',interactive],{env:{...process.env,...env,BUNGEE_PLUGIN_SECRETS_KEY:inheritedKey}},identityRecoveryAnswers('admin',password,'Recover test administrator'));
  expect(result.code).toBe(0);
  expect(result.output.includes('"username":"admin"')).toBe(true);
  for(const secret of [password,persistedKey,inheritedKey]) expect(result.output.includes(secret)).toBe(false);
});
