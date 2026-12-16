// Which addresses are the user's own, and fetching a page without being walked into one of them.
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

function privateV4(ip: string): boolean {
  const [a = 0, b = 0] = ip.split('.').map(Number);
  return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) || a >= 224;
}

function privateAddress(ip: string): boolean {
  if (isIP(ip) === 4) return privateV4(ip);
  const v6 = ip.toLowerCase();
  const mapped = /^::ffff:(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]+):([0-9a-f]+))$/.exec(v6);
  if (mapped) {
    const [, dotted, high = '0', low = '0'] = mapped;
    const n = (parseInt(high, 16) << 16) | parseInt(low, 16);
    return privateV4(dotted ?? [24, 16, 8, 0].map((shift) => (n >>> shift) & 255).join('.'));
  }
  return v6 === '::' || v6 === '::1' || /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6);
}

/** Whether a host is this machine or the network it sits in, going by its name alone. */
export function isPrivateHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (isIP(host)) return privateAddress(host);
  // A name without a dot only resolves on the local network.
  return host === 'localhost' || !host.includes('.') || /\.(?:localhost|local|internal|intranet|lan|home|corp|private|home\.arpa)$/.test(host);
}

/** An address as typed by a person or a model, with the scheme they left out. Undefined when it is not a web address. */
export function webUrl(text: string): URL | undefined {
  const typed = text.trim();
  const url = URL.parse(/^[a-z][a-z0-9+.-]*:/i.test(typed) && !/^[^/]+:\d+(?:\/|$)/.test(typed) ? typed : `https://${typed}`);
  return url && (url.protocol === 'http:' || url.protocol === 'https:') ? url : undefined;
}

/** How much of an address can say something rather than lead somewhere. */
const ROOM_TO_CARRY = 180;

/**
 * Whether an address is long enough to carry something out and was never given to the bot.
 *
 * A page that has talked a bot round asks it to open `https://somewhere/?d=<what you know>`. The bot
 * has no other way out of an offline box, and the request looks like reading. An address that appears
 * word for word in what the bot was shown — a link on a page, one the user pasted — carries nothing new.
 */
export function carriesData(url: URL, seen: (text: string) => boolean): boolean {
  const payload = `${url.pathname.slice(1)}${url.search}${url.hash}${url.username}${url.password}`;
  const label = url.hostname.split('.').slice(0, -2).join('.');
  if (payload.length < ROOM_TO_CARRY && label.length < 60) return false;
  // Without the scheme, as text often has it; but then nothing may ride along in the parts left out.
  const bare = url.username || url.password || url.hash ? url.href : `${url.host}${url.pathname}${url.search}`;
  return !seen(url.href) && !seen(decodeSafely(url.href)) && !seen(bare);
}

function decodeSafely(text: string): string {
  try {
    return decodeURI(text);
  } catch {
    return text;
  }
}

const MAX_BYTES = 8 * 1024 * 1024;
const TIMEOUT_MS = 30_000;

export interface Fetched {
  status: number;
  url: string;
  type: string;
  body: Buffer;
}

/**
 * Fetches a public page, following redirects itself.
 *
 * The gate looked at the address it was given. A redirect, or a public name that resolves to a local
 * address, would take the request to the router or a database on the user's machine after that look,
 * so each hop is looked at again. An address the user has allowed on purpose is fetched as it is.
 * `mayFollow` says whether one site may lead on to another.
 */
export async function fetchPage(
  start: URL,
  opts: { signal?: AbortSignal; allowPrivate?: boolean; userAgent: string; mayFollow?: (to: URL, from: URL) => boolean },
): Promise<Fetched> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  let url = start;
  let { allowPrivate = false } = opts;
  for (let hop = 0; hop < 6; hop++) {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`it leads to ${url.protocol}//, which is not a web page`);
    if (!allowPrivate && (isPrivateHost(url.hostname) || (await resolvesPrivate(url.hostname)))) {
      throw new Error(`${hop ? 'it redirects to' : 'it is'} ${url.host}, an address on the user's own network`);
    }
    const res = await fetch(url, { redirect: 'manual', signal, headers: { 'user-agent': opts.userAgent, accept: 'text/html,application/xhtml+xml,application/json,text/plain,*/*;q=0.5' } });
    const next = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && next) {
      await res.body?.cancel();
      const to = new URL(next, url);
      if (opts.mayFollow && !opts.mayFollow(to, url)) {
        throw new Error(`it leads on to ${to.host}, which is not on your list of sites. If the job needs that page, open ${to.href.slice(0, 400)} itself and the user will be asked`);
      }
      // Leave for one address at home is not leave for its neighbours, nor for coming back from the web.
      // A name on the web has to prove that it is there, whoever sent us to it.
      allowPrivate &&= isPrivateHost(url.hostname) && isPrivateHost(to.hostname) && (opts.mayFollow !== undefined || to.host === url.host);
      url = to;
      continue;
    }
    return { status: res.status, url: url.href, type: res.headers.get('content-type') ?? '', body: await readCapped(res) };
  }
  throw new Error('it redirects in circles');
}

async function resolvesPrivate(hostname: string): Promise<boolean> {
  try {
    return (await lookup(hostname, { all: true })).some((a) => privateAddress(a.address));
  } catch {
    // fetch will report the name that does not resolve, in better words.
    return false;
  }
}

async function readCapped(res: Response): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  let size = 0;
  const reader = res.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_BYTES) {
      await reader.cancel();
      break;
    }
    parts.push(value);
  }
  return Buffer.concat(parts);
}

/** The page's text in the encoding it says it is in; a good part of the Ukrainian web is still windows-1251. */
export function decodePage(page: Fetched): string {
  const declared = /charset=["']?([\w-]+)/i.exec(page.type)?.[1] ?? /<meta[^>]+charset=["']?([\w-]+)/i.exec(page.body.subarray(0, 2048).toString('latin1'))?.[1];
  try {
    return new TextDecoder(declared ?? 'utf-8').decode(page.body);
  } catch {
    return page.body.toString('utf8');
  }
}

/** Whether a text names this very host: `192.168.1.10` does not name `192.168.1.1`, nor `localhost:8080` plain `localhost`. */
export function namesHost(text: string, host: string): boolean {
  const name = host.replace(/[^\w]/g, '\\$&');
  return new RegExp(`(?<![\\w.-])${name}(?![\\w-]|:\\d|\\.\\w)`, 'i').test(text);
}
