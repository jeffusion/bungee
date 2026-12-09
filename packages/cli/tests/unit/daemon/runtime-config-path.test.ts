import { mergeDaemonEnvironment, parseInstallEnvContent } from '../../../src/config/env-file';
import {expect,test} from 'bun:test';
import {join,resolve} from 'node:path';
import {createDaemonRuntime} from '../../../src/daemon/runtime';
import {withPluginSecretsKey} from '../../../src/config/plugin-secrets-key';
test('runtime key injection removes all inherited casing variants',()=>{
 const env=withPluginSecretsKey({BUNGEE_PLUGIN_SECRETS_KEY:'external',bungee_plugin_secrets_key:'other',PATH:'kept'},'persisted');
 expect(env).toEqual({PATH:'kept',BUNGEE_PLUGIN_SECRETS_KEY:'persisted'});
});
test('daemon start uses same explicit config database path as local initialization',()=>{
 const runtime=createDaemonRuntime({dataDirectory:'/tmp/bungee-user-data',logsDirectory:'/tmp/bungee-user-logs',inheritedEnvironment:{BUNGEE_CONFIG_DB_PATH:'./custom/database.db'}});
 expect(runtime.env.BUNGEE_CONFIG_DB_PATH).toBe(resolve('./custom/database.db'));
 expect(runtime.cwd).toBe('/tmp/bungee-user-data');
 const standard=createDaemonRuntime({dataDirectory:'/tmp/bungee-user-data',logsDirectory:'/tmp/bungee-user-logs'});
 expect(standard.env.BUNGEE_CONFIG_DB_PATH).toBe(join('/tmp/bungee-user-data','bungee.db'));
});


test('sets paths and startup options with flag, shell, installation file, then default priority', () => {
 const file = parseInstallEnvContent(`# local settings\nexport PORT=9100 # proxy\nWORKER_COUNT="3"\nBUNGEE_ACCESS_DB_PATH='./state/telemetry # local.db'\nBUNGEE_CONFIG_DB_PATH=./state/config.db`);
 const paths = { dataDirectory: '/tmp/bungee-data', logsDirectory: '/tmp/bungee-logs' };
 const inheritedEnvironment = mergeDaemonEnvironment(file, { PORT: '9200', WORKER_COUNT: undefined });
 expect(createDaemonRuntime({ ...paths, inheritedEnvironment }).env).toMatchObject({
   PORT: '9200', WORKER_COUNT: '3', BUNGEE_CONFIG_DB_PATH: resolve('./state/config.db'),
   BUNGEE_ACCESS_DB_PATH: resolve('./state/telemetry # local.db'),
 });
 expect(createDaemonRuntime({ ...paths, inheritedEnvironment: mergeDaemonEnvironment(file, { WORKER_COUNT: '4' }) }).env.WORKER_COUNT).toBe('4');
 expect(createDaemonRuntime({ ...paths, inheritedEnvironment, workers: '5', port: '9300' }).env).toMatchObject({ PORT: '9300', WORKER_COUNT: '5' });
 expect(createDaemonRuntime(paths).env.WORKER_COUNT).toBe('2');
});

test('does not expand values and rejects malformed or unapproved assignments without logging values', () => {
 expect(parseInstallEnvContent('BUNGEE_CONFIG_DB_PATH=$HOME/$(whoami).db').BUNGEE_CONFIG_DB_PATH).toBe('$HOME/$(whoami).db');
 for (const key of ['LD_PRELOAD', 'NODE_OPTIONS', 'BUNGEE_UPDATE_TOKEN', 'BUNGEE_PLUGIN_SECRETS_KEY', 'bungee_role']) {
   expect(() => parseInstallEnvContent(`${key}=must-not-log`)).toThrow(`Unsupported installation .env key: ${key}`);
 }
 for (const line of ['PORT', 'PORT="unterminated', 'PORT=90\0']) {
   expect(() => parseInstallEnvContent(line)).toThrow('Invalid installation .env syntax at line 1');
 }
});
