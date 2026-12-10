#!/usr/bin/env node
import { Command } from 'commander';
import { recoverCommand } from './commands/recover';
import { initCommand } from './commands/init';
import { startCommand } from './commands/start';
import { stopCommand } from './commands/stop';
import { statusCommand } from './commands/status';
import { restartCommand } from './commands/restart';
import { logsCommand } from './commands/logs';
import { uiCommand } from './commands/ui';
import { upgradeCommand } from './commands/upgrade';
import { exportCommand, importCommand } from './commands/config-io';
import { DEFAULT_MANAGEMENT_PORT } from './commands/management';
import pkg from '../package.json';
import { oauthCallbackCommand } from '../../core/src/oauth-callback';

function reportCommandError<T>(run: (options: T) => Promise<void>): (options: T) => Promise<void> {
  return async (options) => {
    try { await run(options); }
    catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  };
}

export function createProgram() {
  const program = new Command()
    .name('bungee')
    .description('High-performance reverse proxy server built with Bun and TypeScript')
    .version(pkg.version);

  program
    .command('oauth-callback')
    .description('Capture one SIWC browser callback on 127.0.0.1:1455 for manual submission to Bungee')
    .action(async () => {
      try { await oauthCallbackCommand(); }
      catch { console.error('OAuth callback capture failed or was cancelled. Check the local port and restart the login.'); process.exitCode = 1; }
    });

  program
    .command('init')
    .description('Install the Bungee runtime if needed, then initialize the SQLite data directory and persistent plugin secrets key')
    .option('--plugin-secrets-key <base64>', 'Initialize with a canonical Base64 key for 32 bytes (otherwise use BUNGEE_PLUGIN_SECRETS_KEY or generate one)')
    .action(reportCommandError(initCommand));

  program
    .command('recover')
    .description('Recover a stopped instance using plugin terminal actions or bounded JSON')
    .option('--file <path>', 'Owner-only 0600 recovery JSON input file')
    .option('--plugin <name>', 'Management plugin for an interactive offline action')
    .option('--action <action>', 'Plugin-declared terminal action, or release-auth')
    .addHelpText('after', `
Stop the instance first. Supply one JSON object via stdin or bungee recover --file recovery.json (chmod 600).
Reset identity: bungee recover --plugin user-auth --action reset
Release required authentication locally: bungee recover --plugin user-auth --action release-auth
These actions require a terminal. Plugins declare the questions for each action; secret fields are hidden.
Unresolved usage: {"kind":"plugin-state","plugin":"token-budget","payload":{"keyId":"KEY_ID","requestId":"REQUEST_ID","attemptId":"ATTEMPT_ID","inputTokens":100,"outputTokens":200,"reason":"Verified usage evidence"}}
Usage counts are replacement totals for the specified attempt, applied to its original period.
`)
    .action(async options => {
      try { await recoverCommand(options); }
      catch (error) {
        console.error(error instanceof Error && error.message === 'recovery_requires_terminal'
          ? 'Offline recovery action requires an interactive terminal.' : 'Offline recovery failed; no recovery input is logged.');
        process.exitCode = 1;
      }
    });

  program
    .command('start')
    .description('Start proxy server as daemon')
    .option('-p, --port <port>', 'Override default port')
    .option('-w, --workers <count>', 'Number of worker processes (default: 2)')
    .action(startCommand);

  program
    .command('stop')
    .description('Stop proxy server daemon')
    .action(reportCommandError(stopCommand));

  program
    .command('restart')
    .description('Restart proxy server daemon')
    .option('-p, --port <port>', 'Override default port')
    .option('-w, --workers <count>', 'Number of worker processes (default: 2)')
    .action(restartCommand);

  program
    .command('status')
    .description('Show daemon status and health')
    .action(statusCommand);

  program
    .command('logs')
    .description('Show daemon logs')
    .option('-f, --follow', 'Follow log output')
    .option('-e, --error', 'Read the daemon error log')
    .option('-n, --lines <number>', 'Number of lines to show', '50')
    .action(logsCommand);

  program
    .command('ui')
    .description('Open web dashboard from the Management server')
    .option('-p, --port <port>', 'Management server port', DEFAULT_MANAGEMENT_PORT)
    .option('-H, --host <host>', 'Management server host', 'localhost')
    .action(uiCommand);

  const config = program.command('config').description('Import or export proxy configuration');

  config
    .command('export')
    .description('Export the current configuration from the Management server as a JSON file')
    .requiredOption('-o, --file <path>', 'Output file path')
    .option('-p, --port <port>', 'Management server port', DEFAULT_MANAGEMENT_PORT)
    .option('-H, --host <host>', 'Management server host', 'localhost')
    .option('-t, --token <token>', 'Management auth token')
    .action(reportCommandError(exportCommand));

  config
    .command('import')
    .description('Save a configuration file on the Management server')
    .requiredOption('-f, --file <path>', 'Configuration file path')
    .option('-p, --port <port>', 'Management server port', DEFAULT_MANAGEMENT_PORT)
    .option('-H, --host <host>', 'Management server host', 'localhost')
    .option('-t, --token <token>', 'Management auth token')
    .action(reportCommandError(importCommand));

  program
    .command('upgrade')
    .description('Upgrade the Bungee runtime to the latest stable version')
    .option('-f, --force', 'Force re-download even if already up to date')
    .action(upgradeCommand);

  return program;
}

export const program = createProgram();

if (import.meta.main) await program.parseAsync();
