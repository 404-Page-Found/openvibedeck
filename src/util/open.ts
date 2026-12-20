import type { ProcessRunner, SpawnSpec } from './exec.js';

/** Opens a URL in the default browser; rejects if the opener cannot be launched or fails. */
export async function openInBrowser(runner: ProcessRunner, url: string): Promise<void> {
  const spec: SpawnSpec =
    process.platform === 'win32'
      ? // Avoids cmd.exe, which would split URLs containing `&`.
        { command: 'rundll32', args: ['url.dll,FileProtocolHandler', url] }
      : process.platform === 'darwin'
        ? { command: 'open', args: [url] }
        : { command: 'xdg-open', args: [url] };
  const { code, stderr } = await runner(spec);
  if (code !== 0) throw new Error(stderr.trim() || `browser opener exited with code ${code}`);
}
