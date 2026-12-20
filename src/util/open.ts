import { spawn } from 'cross-spawn';

/** Opens a URL in the default browser without waiting for it to exit. */
export function openInBrowser(url: string): void {
  const [command, args] =
    process.platform === 'win32'
      ? // Avoids cmd.exe, which would split URLs containing `&`.
        ['rundll32', ['url.dll,FileProtocolHandler', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  const child = spawn(command, args, { stdio: 'ignore', detached: true, windowsHide: true });
  child.on('error', () => undefined);
  child.unref();
}
