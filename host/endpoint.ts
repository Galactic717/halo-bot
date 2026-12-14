/**
 * The endpoint check.
 *
 * Only a person types this, in the bot's settings — no tool can set it, which is the real boundary.
 * What is left is catching the shapes that are a mistake rather than a decision: a non-http scheme,
 * and the cloud metadata address, which is never what somebody meant and is the one private address
 * worth naming. Loopback and the LAN stay allowed, because on a desktop the whole point is the
 * LangGraph server the user just started on their own machine.
 */
export function checkEndpoint(url: string): { ok: true; url: string } | { ok: false; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, reason: 'that is not a URL' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: 'an agent endpoint has to be http or https' };
  }
  if (/^(169\.254\.169\.254|metadata\.google\.internal|metadata\.goog)$/i.test(parsed.hostname)) {
    return { ok: false, reason: 'that is a cloud metadata address, which holds credentials rather than an agent' };
  }
  return { ok: true, url: parsed.toString() };
}
