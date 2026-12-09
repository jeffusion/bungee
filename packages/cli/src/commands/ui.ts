import { spawn } from 'node:child_process';
import { DEFAULT_MANAGEMENT_PORT } from './management';

export async function uiCommand(options: { port?: string; host?: string }): Promise<void> {
  const port = Number(options.port ?? DEFAULT_MANAGEMENT_PORT);
  const host = options.host || 'localhost';
  const url = `http://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${port}/`;
  const manual = () => console.log(`Please open ${url} manually in your browser.`);
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'linux' ? 'xdg-open' : null;
  if (command === null) { manual(); return; }
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(command, [url], { detached: true, stdio: 'ignore' });
      const timer = setTimeout(() => {
        child.unref();
        resolve();
      }, 1500);
      timer.unref();
      child.once('error', (error) => { clearTimeout(timer); reject(error); });
      child.once('exit', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error('Browser opener failed'));
      });
    });
    console.log(`Opened Bungee Dashboard at ${url}`);
  } catch { manual(); }
}
