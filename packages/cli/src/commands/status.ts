import { DaemonManager } from '../daemon/manager';

export async function statusCommand() {
  try {
    const daemonManager = new DaemonManager();
    const status = await daemonManager.getStatus();

    console.log('📊 Bungee Status');
    console.log('================');

    if (status.state === 'unknown') {
      console.log('Status: Unknown (metadata/process identity could not be proven)');
    } else {
      console.log(`Status: ${status.state === 'stopping' ? 'Stopping' : status.state === 'starting' ? 'Starting' : status.running ? 'Running' : 'Not running'}`);
    }
    if (status.pid !== undefined) console.log(`PID: ${status.pid}`);
    console.log(`Running version: ${status.runningVersion ?? 'unavailable'}`);
    console.log(`Selected version: ${status.selectedVersion ?? 'unavailable'}`);
    console.log(`Management URL: ${status.managementUrl ?? 'unavailable'}`);
    console.log(`Proxy URL: ${status.proxyUrl ?? 'unavailable'}`);
    if (status.health === null) console.log('Health: unavailable');
    else {
      const { degraded, live, management, data } = status.health;
      console.log(`Health: ${degraded ? 'degraded' : 'ok'} (live: ${live}, management: ${management ? 'ready' : 'not ready'}, data: ${data ? 'ready' : 'not ready'})`);
    }

    console.log(`📁 Config Dir: ${status.configDir}`);
    console.log(`📝 Log File: ${status.logFile}`);
    console.log(`🚨 Error Log: ${status.errorLogFile}`);

    if (status.state === 'unknown') {
      console.log('\n💡 Status is indeterminate; do not start another daemon');
    } else if (status.state === 'running') {
      console.log('\n💡 Use "bungee logs" to view logs');
      console.log('💡 Use "bungee stop" to stop the daemon');
    } else if (status.state === undefined) {
      console.log('\n💡 Use "bungee start" to start the daemon');
    }

  } catch (error) {
    console.error('❌ Failed to get status:', (error as Error).message);
    process.exitCode = 1;
  }
}
