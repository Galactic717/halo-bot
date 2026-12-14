// The main window shows Halo's own page and nothing else. It carries the bridge to everything Halo can
// do — settings with the API key, approvals, installing a plugin, which is running a command — so a
// page from anywhere else must never load in it, and a call that did not come from our page is refused.
import { app, ipcMain, session, shell, type IpcMainInvokeEvent, type WebContents } from 'electron';
import { extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { log } from '../host/log';

const DEV_ORIGIN = 'http://localhost:5173';

/** Where the renderer lives: the packaged file, or Vite's server in development. */
export function appPage(dev: boolean): string {
  return dev ? DEV_ORIGIN : pathToFileURL(join(__dirname, '../renderer/index.html')).toString();
}

function isAppPage(url: string, page: string): boolean {
  if (page === DEV_ORIGIN) return url === DEV_ORIGIN || url.startsWith(`${DEV_ORIGIN}/`);
  return url.split(/[?#]/)[0] === page;
}

/**
 * Hands a link to the user's own browser or mail program. Anything else — file:, ms-settings:, a
 * custom protocol some installed program registered — is how a link in a chat starts a program.
 */
export function openOutside(url: string): boolean {
  const protocol = URL.parse(url)?.protocol ?? 'none';
  if (!['http:', 'https:', 'mailto:'].includes(protocol)) {
    log('warn', 'link.refused', { protocol });
    return false;
  }
  void shell.openExternal(url);
  return true;
}

/** Keeps the main window on Halo's page; links it is given open outside instead. */
export function guardWindow(contents: WebContents, page: string) {
  const leave = (event: { preventDefault: () => void }, url: string) => {
    if (isAppPage(url, page)) return;
    event.preventDefault();
    openOutside(url);
  };
  contents.on('will-navigate', (event) => leave(event, event.url));
  contents.on('will-redirect', (event) => leave(event, event.url));
  contents.on('will-frame-navigate', (event) => {
    if (!event.isMainFrame) event.preventDefault();
  });
  contents.on('will-attach-webview', (event) => event.preventDefault());
  contents.setWindowOpenHandler(({ url }) => {
    openOutside(url);
    return { action: 'deny' };
  });
}

/** `ipcMain.handle` for calls from Halo's own page only. */
export function guardedHandle(page: string) {
  return <Args extends unknown[], Result>(channel: string, handler: (event: IpcMainInvokeEvent, ...args: Args) => Result) => {
    ipcMain.handle(channel, (event, ...args) => {
      const from = event.senderFrame?.url ?? '';
      if (!isAppPage(from, page)) {
        log('error', 'ipc.refused', { channel, from: from.slice(0, 200) });
        throw new Error('Refused: this page is not Halo.');
      }
      return handler(event, ...(args as Args));
    });
  };
}

/**
 * Camera, microphone, location, notifications, USB: Electron grants a page all of them unless told
 * otherwise. Halo's window uses none and a bot's browser has no business with them.
 */
export function refusePermissions() {
  const lock = (s: Electron.Session) => {
    s.setPermissionRequestHandler((_contents, permission, callback) => callback(permission === 'clipboard-sanitized-write' || permission === 'fullscreen'));
    s.setPermissionCheckHandler((_contents, permission) => permission === 'clipboard-sanitized-write' || permission === 'fullscreen');
    s.setDevicePermissionHandler(() => false);
  };
  lock(session.defaultSession);
  app.on('session-created', lock);
}

/** File types Windows runs rather than opens. */
const RUNS = new Set([
  '.exe', '.com', '.scr', '.pif', '.msi', '.msp', '.msix', '.appx', '.appinstaller', '.bat', '.cmd', '.ps1', '.psm1', '.vbs', '.vbe', '.js', '.jse',
  '.wsf', '.wsh', '.hta', '.lnk', '.url', '.reg', '.cpl', '.jar', '.py', '.pyw', '.application', '.gadget', '.msc', '.scf', '.inf', '.chm', '.iso', '.img', '.vhd', '.vhdx', '.library-ms', '.settingcontent-ms',
]);

/** Opens a document in its program. A file that would run is shown in its folder instead: a bot may have written it. */
export async function openFile(path: string): Promise<string> {
  if (RUNS.has(extname(path).toLowerCase())) {
    shell.showItemInFolder(path);
    return '';
  }
  return shell.openPath(path);
}
