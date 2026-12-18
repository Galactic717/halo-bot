// Search, fetch, the bot's own browser, images.
import { join } from 'node:path';
import { putInBox } from '../boxfile.ts';
// Type-only on the way back (scheduler imports Runner as a type), so this is not a runtime cycle.
import { boxOf, inBox, str, clip, htmlToText, type Tool } from './core.ts';
import { decodePage, fetchPage, isPrivateHost, webUrl } from '../net.ts';

const USER_AGENT = 'Mozilla/5.0 (compatible; HaloBot/0.2; +https://github.com/Galactic717/halo-bot)';

export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
}

/**
 * A search server of the user's own: SearXNG, or anything that answers `?q=` with the same JSON.
 *
 * Without one the search runs in a browser window of Halo's own. The public engines answer a bare
 * HTTP request with a bot check, so the scraper that was here had quietly stopped finding anything.
 */
async function searchEndpoint(endpoint: string, query: string, signal: AbortSignal): Promise<SearchHit[]> {
  const url = new URL(endpoint.includes('?') ? `${endpoint}${encodeURIComponent(query)}` : `${endpoint.replace(/\/+$/, '')}/search?format=json&q=${encodeURIComponent(query)}`);
  const res = await fetch(url, { headers: { 'user-agent': USER_AGENT, accept: 'application/json' }, signal });
  if (!res.ok) throw new Error(`the search server answered ${res.status}`);
  const json = (await res.json().catch(() => null)) as { results?: { title?: string; url?: string; content?: string }[] } | null;
  if (!json?.results) throw new Error('the search server did not answer with JSON; SearXNG needs "json" in search.formats');
  return json.results.filter((r) => r.url && r.title).map((r) => ({ title: r.title!, url: r.url!, snippet: r.content ?? '' }));
}

/** An error page looks like any other page. Not told which it was on, a bot went on looking for the one it was sent to. */
function refusal(status = 200): string {
  if (status < 400) return '';
  const meaning = status === 404 || status === 410 ? 'there is no such page' : status === 401 || status === 403 ? 'this page is not open to you' : status >= 500 ? 'the site itself is failing' : 'it refused';
  return `\nThe server answered ${status}: ${meaning}. What shows is its error page, not what you asked for.`;
}

export const WEB_TOOLS: Tool[] = [
  {
    schema: {
      name: 'WebSearch',
      description: 'Search the web and get back result titles, urls and snippets.',
      parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    },
    async run(ctx, args) {
      const { webSearch } = ctx.store.getSettings();
      const query = str(args.query).trim();
      if (!webSearch.enabled) return { output: 'Web search is disabled in settings.', isError: true };
      if (!query) return { output: 'Give a query.', isError: true };
      const hits = webSearch.endpoint ? await searchEndpoint(webSearch.endpoint, query, ctx.signal) : await ctx.computer.search(query);
      if (hits === 'blocked') {
        return { output: 'The search engine asked for proof that a person is searching. Open a specific address instead, or use HandOverComputer so the user can pass the check.', isError: true };
      }
      if (hits.length === 0) return { output: `Nothing found for "${query}". Try fewer or different words.` };
      return { output: hits.slice(0, 10).map((h, i) => `${i + 1}. ${h.title}\n   ${h.url}${h.snippet ? `\n   ${h.snippet.slice(0, 300)}` : ''}`).join('\n') };
    },
  },

  {
    schema: {
      name: 'WebFetch',
      description: 'Fetch a url and return its readable text. Faster than the browser, for pages that need no sign-in.',
      parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
    },
    surface: 'web',
    async run(ctx, args) {
      const url = webUrl(str(args.url));
      if (!url) return { output: `${str(args.url)} is not a web address.`, isError: true };
      // Reaching this line for a local address means the gate asked and the user agreed.
      const page = await fetchPage(url, { signal: ctx.signal, allowPrivate: isPrivateHost(url.hostname), userAgent: USER_AGENT, mayFollow: ctx.mayFollow });
      if (page.status >= 400) return { output: `Fetch failed: ${page.status}. The page may need the Browser tool.`, isError: true };
      if (/^(?:image|audio|video|font)\/|octet-stream|application\/(?:pdf|zip)/i.test(page.type)) {
        return { output: `${page.url} is a file (${page.type}, ${page.body.length} bytes), not a page.`, isError: true };
      }
      const text = decodePage(page);
      const readable = /html/i.test(page.type) || /^\s*<(?:!doctype|html)/i.test(text) ? htmlToText(text) : text;
      if (readable.length < 200 && text.length > 2000) return { output: `${readable}\n(The page is drawn by its scripts. Use Browser to read it.)`.trim() };
      return { output: clip(readable) };
    },
  },

  {
    schema: {
      name: 'Browser',
      description:
        'Drive your own browser, where you stay signed in. navigate opens an address; read returns the text; snapshot lists the controls, each with a ref; click, type, hover and upload act on a ref from the last snapshot; press sends a key; look is a picture with the refs drawn on it, for pages that only make sense to the eye.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['navigate', 'read', 'snapshot', 'look', 'click', 'type', 'press', 'scroll', 'back', 'hover', 'upload', 'screenshot'] },
          url: { type: 'string' },
          ref: { type: 'string', description: 'A ref from the last snapshot, e.g. "e12". Preferred over selector.' },
          selector: { type: 'string', description: 'CSS selector, or visible text. Only when you have no ref.' },
          text: { type: 'string', description: 'What to type, or the option to choose in a list. Replaces what is there.' },
          submit: { type: 'boolean', description: 'With type: press Enter after it.' },
          key: { type: 'string', description: 'With press: Enter, Tab, Escape, ArrowDown, Control+A …' },
          path: { type: 'string', description: 'With upload: a file in your box.' },
          amount: { type: 'number', description: 'With scroll: pixels down, negative for up.' },
        },
        required: ['action'],
      },
    },
    surface: 'browser',
    async run(ctx, args) {
      const action = str(args.action, 'read');
      await ctx.computer.ensure(ctx.agentId);
      if (action === 'navigate') {
        const r = await ctx.computer.navigate(ctx.agentId, str(args.url));
        return { output: `Now on ${r.title} - ${r.url}${refusal(r.status)}${r.note ?? ''}`, ...((r.status ?? 200) >= 400 ? { isError: true } : {}) };
      }
      if (action === 'read') return { output: clip(await ctx.computer.readPage(ctx.agentId)) };
      if (action === 'snapshot') return { output: clip(await ctx.computer.snapshot(ctx.agentId)) };
      if (action === 'look') {
        const seen = await ctx.computer.look(ctx.agentId);
        return { output: clip(seen.text), imagePath: seen.path };
      }
      if (action === 'screenshot') {
        const path = await ctx.computer.screenshot(ctx.agentId);
        return { output: `Screenshot saved to ${inBox(ctx, path)}`, imagePath: path };
      }
      return { output: clip(await ctx.computer.act(ctx.agentId, action, args)) };
    },
  },

  {
    schema: {
      name: 'Screenshot',
      // It captures the browser view and nothing else. The old wording said "your computer's screen",
      // which invited a bot to promise the user a look at their desktop and then hand them a web page.
      description: 'Take a picture of the page your browser is showing and save it into your box. This is your browser, not the user\'s desktop — Halo never captures that.',
      parameters: { type: 'object', properties: {} },
    },
    surface: 'browser',
    async run(ctx) {
      await ctx.computer.ensure(ctx.agentId);
      const path = await ctx.computer.screenshot(ctx.agentId);
      return { output: `Screenshot saved to ${inBox(ctx, path)}`, imagePath: path };
    },
  },

  {
    schema: {
      name: 'GenerateImage',
      description:
        'Make a picture from a description — an icon, a mockup, an illustration. Never use it to depict a real person or to fake a real photo; to show something real, find and fetch the actual image instead.',
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string' },
          size: { type: 'string', description: 'e.g. 1024x1024' },
        },
        required: ['prompt'],
      },
    },
    async run(ctx, args) {
      const provider = ctx.store.getSettings().provider;
      const base = (provider.imageBaseUrl || '').replace(/\/+$/, '');
      if (!base) {
        return {
          output: 'No image endpoint is configured. Tell the user to set one in Settings → Model if they want generated images.',
          isError: true,
        };
      }
      const res = await fetch(`${base}/images/generations`, {
        method: 'POST',
        // The model's key is for the model's server. Another host gets it only when it is the same one.
        headers: {
          'content-type': 'application/json',
          ...(provider.apiKey && URL.parse(base)?.host === URL.parse(provider.baseUrl)?.host ? { authorization: `Bearer ${provider.apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: provider.imageModel || 'gpt-image-1',
          prompt: str(args.prompt),
          size: str(args.size, '1024x1024'),
          n: 1,
          response_format: 'b64_json',
        }),
        signal: ctx.signal,
      });
      if (!res.ok) return { output: `Image generation failed: ${res.status} ${await res.text().catch(() => '')}`.slice(0, 300), isError: true };
      const json = (await res.json()) as { data?: { b64_json?: string; url?: string }[] };
      const first = json.data?.[0];
      let bytes: Buffer;
      if (first?.b64_json) {
        bytes = Buffer.from(first.b64_json, 'base64');
      } else if (first?.url) {
        const at = webUrl(first.url);
        if (!at) return { output: 'The image endpoint returned an address that is not on the web.', isError: true };
        // The server the user set up may be local and hand back a local address; nobody else may.
        const picture = await fetchPage(at, { signal: ctx.signal, allowPrivate: at.hostname === URL.parse(base)?.hostname, userAgent: USER_AGENT });
        if (picture.status >= 400) return { output: `The picture was made, but its address answered ${picture.status}.`, isError: true };
        bytes = picture.body;
      } else {
        return { output: 'The image endpoint returned nothing usable.', isError: true };
      }
      const file = await putInBox(boxOf(ctx), join('images', `image-${Date.now()}.png`), bytes);
      return { output: `Image saved to ${inBox(ctx, file)}. Attach it with SendMessage images: ["${inBox(ctx, file)}"]`, imagePath: file };
    },
  },
];
