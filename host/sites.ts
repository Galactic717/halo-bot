// The sites a bot may open without asking: what its list covers, and what the user has named to it.

/**
 * A site as it goes on a list, from whatever somebody typed or the bot asked for. Undefined when it is none.
 *
 * `example.com` is that host, with or without `www.`, and no other: on many hosts everybody gets a
 * subdomain. `*.example.com` is everything under it as well, and `*` is the whole web.
 */
export function readSite(text: string): string | undefined {
  const typed = text.trim();
  if (typed === '*') return typed;
  const under = typed.startsWith('*.');
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(typed)?.[1];
  if (scheme && !/^https?$/i.test(scheme)) return undefined;
  const host = URL.parse(scheme ? typed : `https://${under ? typed.slice(2) : typed}`)?.hostname.replace(/\.$/, '');
  // A name without a dot is a machine at home or a whole top-level domain.
  if (!host || !/^[^.*]+(?:\.[^.*]+)+$/.test(host)) return undefined;
  return under ? `*.${host}` : plain(host);
}

/** A host without what makes no difference: the dot at the end, and `www.` when there is a name behind it. */
const plain = (hostname: string) => hostname.toLowerCase().replace(/\.$/, '').replace(/^www\.(?=[^.]+\.)/, '');

export const sameSite = (one: string, other: string): boolean => plain(one) === plain(other);

/** Whether a list of sites has this host on it. */
export function covers(list: string[] | undefined, hostname: string): boolean {
  const site = plain(hostname);
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return (list ?? []).map(readSite).some((entry) => entry === '*' || entry === site || (entry?.startsWith('*.') && `.${host}`.endsWith(entry.slice(1))));
}

/** Ends of file names that are also ends of sites. "See README.md" is not leave to open readme.md, which is for sale. */
const FILE_ENDINGS = /\.(?:md|zip|mov|py|rs|sh|pl|ps|cc|tf|ac|am)$/i;

/** A name at the front of a word, or an address in four numbers; "3.5" is neither. */
const NAME = /^(?:(?:[\p{L}\p{N}-]+\.)+[\p{N}-]*\p{L}[\p{L}\p{N}-]+|(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){3})(?![\p{L}\p{N}@_-]|\.[\p{L}\p{N}])/u;

/**
 * Whether somebody who wrote this named the site in it.
 *
 * Word by word, and only what a word starts with: a link with another address in it, as every tracker and
 * archive has, names the first. An address to write to names no site.
 */
export function namesSite(text: string, hostname: string): boolean {
  return text.split(/[\s<>"«»“”]+/).some((word) => {
    // A link may have "here](" or "look:" in front of it, and what ends a sentence behind it.
    const link = /^[^/?#=&]*?https?:\/\/([^/?#\\]*)/i.exec(word)?.[1]?.replace(/[^\p{L}\p{N}\]]+$/u, '');
    const name = link ?? NAME.exec(word.replace(/^[^\p{L}\p{N}@]+/u, ''))?.[0];
    if (!name || (link === undefined && FILE_ENDINGS.test(name))) return false;
    const named = URL.parse(`https://${name}`)?.hostname;
    return named !== undefined && sameSite(named, hostname);
  });
}
