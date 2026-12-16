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
  const host = URL.parse(/^[a-z][a-z0-9+.-]*:\/\//i.test(typed) ? typed : `https://${under ? typed.slice(2) : typed}`)?.hostname;
  // A name without a dot is a machine at home or a whole top-level domain.
  return host?.includes('.') ? `${under ? '*.' : ''}${plain(host)}` : undefined;
}

/** A host without what makes no difference: the dot at the end, and `www.` when there is a name behind it. */
const plain = (hostname: string) => hostname.toLowerCase().replace(/\.$/, '').replace(/^www\.(?=[^.]+\.)/, '');

export const sameSite = (one: string, other: string): boolean => plain(one) === plain(other);

/** Whether a list of sites has this host on it. */
export function covers(list: string[] | undefined, hostname: string): boolean {
  const site = plain(hostname);
  return (list ?? []).some((entry) => entry === '*' || entry === site || (entry.startsWith('*.') && `.${site}`.endsWith(entry.slice(1))));
}

/** Ends of file names that are also ends of sites. "See README.md" is not leave to open readme.md, which is for sale. */
const FILE_ENDINGS = /\.(?:md|zip|mov|py|rs|sh|pl|ps|cc)$/i;

/** Whether somebody who wrote this named the site in it. An address to write to names no site. */
export function namesSite(text: string, hostname: string): boolean {
  for (const [, scheme = '', name = ''] of text.matchAll(/(?<![\p{L}\p{N}@._-])(https?:\/\/)?((?:[\p{L}\p{N}-]+\.)+[\p{L}\p{N}-]{2,})(?!\.?[\p{L}\p{N}@_-])/giu)) {
    if (!scheme && FILE_ENDINGS.test(name)) continue;
    const named = URL.parse(`https://${name}`)?.hostname;
    if (named && sameSite(named, hostname)) return true;
  }
  return false;
}
