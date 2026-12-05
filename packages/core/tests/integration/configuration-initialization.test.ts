import {fileURLToPath} from 'node:url';
import {expect,test} from 'bun:test';
import {mkdtemp,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {initializeConfigurationDatabase} from '../../src/master-runtime/initialize-configuration';
import {acquireMasterInstanceLock} from '../../src/master-runtime/instance-lock';
import {PluginStateClient} from '../../src/plugin-state/client';
import {ConfigRepository} from '../../src/config-storage';
test('local init migrates exact database without credentials and refuses a live database lock',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'bungee-management-init-'));const path=join(dir,'override.db');
 try {
  expect(await initializeConfigurationDatabase({configDbPath:path})).toBeUndefined();
  expect(await initializeConfigurationDatabase({configDbPath:path})).toBeUndefined();
  const lock=await acquireMasterInstanceLock(path+'.lock');
  try {await expect(initializeConfigurationDatabase({configDbPath:path})).rejects.toThrow();}finally{await lock.release();}
  const ingress=await acquireMasterInstanceLock(join(dir,'ingress.instance.lock'));
  try {await expect(initializeConfigurationDatabase({configDbPath:path})).rejects.toThrow('held');}finally{await ingress.release();}
  const repository=ConfigRepository.open(path);try{expect(repository.getDatabase().query("SELECT name FROM sqlite_master WHERE name IN ('api_keys','plugin_durable_records','secret_store_objects')").all()).toEqual([]);}finally{repository.close();}
  const plugin=await PluginStateClient.open(join(dir,'plugin-state.db'));try{expect(await plugin.durableState('user-auth').list()).toEqual([]);}finally{await plugin.close();}
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('built core exports inert storage initialization SDK and local CLI never emits management credentials',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'bungee-built-init-'));
 try {
  const entry=fileURLToPath(new URL('../../dist/main.js',import.meta.url));
  const sdk=await import(entry);expect(typeof sdk.initializeConfigurationDatabase).toBe('function');
  const database=join(dir,'cli.db');
  const child=Bun.spawn([process.execPath,entry,'--initialize-config',database],{
   cwd:dir,stdout:'pipe',stderr:'pipe',env:{...process.env,BUNGEE_ROLE:'master'},
  });
  const [output,errors,exit]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
  expect(exit).toBe(0);expect(output).not.toContain('bng_management_');expect(errors).not.toContain('bng_management_');
  expect((await stat(database)).isFile()).toBe(true);
 }finally{await rm(dir,{recursive:true,force:true});}
});
