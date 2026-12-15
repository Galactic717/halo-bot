// What Halo runs inside a page. Every function here is sent over as source text, so each stands alone:
// no imports, no shared helpers, only what hangs off `globalThis.halo`, which `install` puts there.
//
// They run in an isolated world. The page shares the document with them and nothing else, so it cannot
// see the table of refs, let alone move one from "Cancel" to "Transfer" between the look and the click.
import type { WebContents } from 'electron';
import type { PageControl } from '../host/risk';

/** Any number the page's own world and the preload world do not use. */
export const WORLD = 1041;

interface SeenControl {
  ref: string;
  role: string;
  name: string;
  state: string;
}

export interface PageSnapshot {
  url: string;
  title: string;
  controls: SeenControl[];
  /** Controls on the page that did not fit in the list. */
  more: number;
}

export interface Place {
  x: number;
  y: number;
  /** Whether a click there would land on the control and not on something over it. */
  clear: boolean;
  tag: string;
  kind: 'text' | 'select' | 'file' | 'other';
}

interface Kit {
  generation: number;
  refs: Map<string, Element>;
  clean(text: string | null | undefined): string;
  all(root: Document | ShadowRoot, selector: string): Element[];
  visible(el: Element): boolean;
  role(el: Element): string;
  name(el: Element): string;
  origin(el: Element): { x: number; y: number };
  find(target: { ref?: string; selector?: string; x?: number; y?: number }): Element | null;
}

/** Runs one function in the page's isolated world, with the kit in place. */
export async function inPage<A extends unknown[], R>(contents: WebContents, fn: (...args: A) => R, ...args: A): Promise<Awaited<R>> {
  const code = `globalThis.halo ?? (${install.toString()})(); (${fn.toString()})(...${JSON.stringify(args)})`;
  return (await contents.executeJavaScriptInIsolatedWorld(WORLD, [{ code }], true)) as Awaited<R>;
}

function install() {
  const kit: Kit = {
    generation: 0,
    refs: new Map(),
    clean: (text) => (text ?? '').replace(/\s+/g, ' ').trim(),

    /** Everything matching, through open shadow roots and frames of the same site. */
    all(root, selector) {
      const out: Element[] = [];
      const visit = (node: Document | ShadowRoot) => {
        for (const el of node.querySelectorAll('*')) {
          if (el.matches(selector)) out.push(el);
          if (el.shadowRoot) visit(el.shadowRoot);
          if (el.tagName === 'IFRAME') {
            try {
              const inner = (el as HTMLIFrameElement).contentDocument;
              if (inner) visit(inner);
            } catch {
              /* a frame of another site keeps its inside to itself */
            }
          }
        }
      };
      visit(root);
      return out;
    },

    visible(el) {
      const box = el.getBoundingClientRect();
      if (box.width < 2 || box.height < 2) return false;
      const style = getComputedStyle(el);
      return style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0';
    },

    role(el) {
      const given = el.getAttribute('role');
      if (given) return given.split(/\s+/)[0]!;
      const tag = el.tagName.toLowerCase();
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (tag === 'a') return el.hasAttribute('href') ? 'link' : 'generic';
      if (tag === 'button' || tag === 'summary') return 'button';
      if (tag === 'select') return 'combobox';
      if (tag === 'textarea') return 'textbox';
      if (tag === 'input') {
        if (type === 'hidden') return '';
        if (type === 'checkbox' || type === 'radio') return type;
        if (['submit', 'button', 'reset', 'image'].includes(type)) return 'button';
        if (type === 'file') return 'file';
        return type === 'range' ? 'slider' : type === 'search' ? 'searchbox' : 'textbox';
      }
      return (el as HTMLElement).isContentEditable ? 'textbox' : 'generic';
    },

    /** Roughly the accessible-name computation, in the order a screen reader applies it. */
    name(el) {
      const doc = el.ownerDocument;
      const by = (el.getAttribute('aria-labelledby') ?? '')
        .split(/\s+/)
        .map((id) => (id ? doc.getElementById(id)?.textContent : ''))
        .join(' ');
      if (kit.clean(by)) return kit.clean(by);
      if (kit.clean(el.getAttribute('aria-label'))) return kit.clean(el.getAttribute('aria-label'));
      const labels = (el as HTMLInputElement).labels;
      if (labels?.length) return kit.clean([...labels].map((l) => l.innerText).join(' '));
      const isInput = /^(?:INPUT|TEXTAREA|SELECT)$/.test(el.tagName);
      const isButton = kit.role(el) === 'button';
      for (const attr of isInput && !isButton ? ['placeholder', 'title', 'name'] : ['value', 'alt', 'title']) {
        if (isInput && kit.clean(el.getAttribute(attr))) return kit.clean(el.getAttribute(attr));
      }
      const text = kit.clean((el as HTMLElement).innerText || (isInput ? '' : el.textContent));
      return text || kit.clean(el.getAttribute('title')) || kit.clean(el.querySelector('img[alt], svg title')?.getAttribute('alt') ?? el.querySelector('svg title')?.textContent);
    },

    /** Where the element's own frame sits in the window. */
    origin(el) {
      let x = 0;
      let y = 0;
      for (let frame = el.ownerDocument.defaultView?.frameElement; frame; frame = frame.ownerDocument.defaultView?.frameElement) {
        const box = frame.getBoundingClientRect();
        x += box.left + frame.clientLeft;
        y += box.top + frame.clientTop;
      }
      return { x, y };
    },

    find({ ref, selector, x, y }) {
      if (ref) {
        const el = kit.refs.get(ref);
        return el?.isConnected ? el : null;
      }
      if (x !== undefined && y !== undefined) {
        let el = document.elementFromPoint(x, y);
        for (;;) {
          // Into open shadow roots and frames of the same site, like everything else here.
          let inner = el?.shadowRoot?.elementFromPoint(x, y);
          if (el?.tagName === 'IFRAME') {
            try {
              const doc = (el as HTMLIFrameElement).contentDocument;
              const at = doc?.documentElement ? kit.origin(doc.documentElement) : undefined;
              inner = at && doc?.elementFromPoint(x - at.x, y - at.y);
            } catch {
              /* a frame of another site */
            }
          }
          if (!inner || inner === el) break;
          el = inner;
        }
        return el?.closest('a, button, input, textarea, select, summary, label, [role], [contenteditable]') ?? el;
      }
      if (!selector) return document.activeElement === document.body ? null : document.activeElement;
      try {
        const hit = document.querySelector(selector);
        if (hit) return hit;
      } catch {
        /* not a selector; taken as visible text below */
      }
      const wanted = selector.replace(/^["']|["']$/g, '').toLowerCase();
      const named = kit.all(document, 'a, button, input, textarea, select, summary, label, [role]').filter((el) => kit.visible(el));
      return named.find((el) => kit.name(el).toLowerCase() === wanted) ?? named.find((el) => kit.name(el).toLowerCase().includes(wanted)) ?? null;
    },
  };
  (globalThis as unknown as { halo: Kit }).halo = kit;
}

/** The controls a person could act on, each with a ref this world remembers the element for. */
export function takeSnapshot(limit: number): PageSnapshot {
  const { halo } = globalThis as unknown as { halo: Kit };
  const acting = new Set(['button', 'link', 'checkbox', 'radio', 'textbox', 'searchbox', 'combobox', 'listbox', 'option', 'slider', 'spinbutton', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'treeitem', 'file']);
  const controls: PageSnapshot['controls'] = [];
  let more = 0;
  halo.refs.clear();
  halo.generation += 1;
  for (const el of halo.all(document, 'a, button, summary, input, textarea, select, [role], [contenteditable=""], [contenteditable="true"], [tabindex]')) {
    const role = halo.role(el);
    if (!acting.has(role) || (el as HTMLInputElement).disabled === true || el.getAttribute('aria-disabled') === 'true') continue;
    // A file input is nearly always hidden behind a prettier button, and is the thing to act on.
    if (role !== 'file' && !halo.visible(el)) continue;
    const name = halo.name(el);
    if (!name && role !== 'file') continue;
    if (controls.length >= limit) {
      more++;
      continue;
    }
    const input = el as HTMLInputElement;
    const states = [
      input.checked === true || el.getAttribute('aria-checked') === 'true' ? 'checked' : '',
      el.getAttribute('aria-expanded') === 'true' ? 'expanded' : '',
      el.getAttribute('aria-selected') === 'true' ? 'selected' : '',
      // What is already in a field, except where it is a secret.
      /^(?:textbox|searchbox|combobox|spinbutton)$/.test(role) && input.type !== 'password' && typeof input.value === 'string' && input.value
        ? `contains "${halo.clean(el.tagName === 'SELECT' ? (el as HTMLSelectElement).selectedOptions[0]?.text : input.value).slice(0, 40)}"`
        : '',
    ].filter(Boolean);
    const ref = `e${controls.length + 1}`;
    halo.refs.set(ref, el);
    controls.push({ ref, role, name: name.slice(0, 80), state: states.join(', ') });
  }
  return { url: location.href, title: document.title, controls, more };
}

/** What an action is about to land on, as the page has it now. */
export function describeControl(target: { ref?: string; selector?: string; x?: number; y?: number }): PageControl | null {
  const { halo } = globalThis as unknown as { halo: Kit };
  const el = halo.find(target);
  if (!el) return null;
  const form = el.closest('form');
  const submit = form?.querySelector('button[type=submit], input[type=submit], button:not([type])');
  const hint = `${el.getAttribute('placeholder') ?? ''} ${el.getAttribute('aria-label') ?? ''}`;
  const role = el.tagName === 'IFRAME' ? 'frame' : halo.role(el);
  return {
    role,
    name: halo.name(el).slice(0, 120),
    search: role === 'searchbox' || el.closest('[role=search]') !== null || /^(?:q|query|search|s)$/i.test(el.getAttribute('name') ?? '') || /search|пошук|поиск/i.test(hint),
    composer: el.tagName === 'TEXTAREA' || (el as HTMLElement).isContentEditable === true,
    ...(submit ? { submits: halo.name(submit).slice(0, 120) } : {}),
  };
}

/** Brings a control into view and says where its middle is. */
export function locate(target: { ref?: string; selector?: string; x?: number; y?: number }): Place | null {
  const { halo } = globalThis as unknown as { halo: Kit };
  const el = halo.find(target);
  if (!el) return null;
  const spot = target.x !== undefined && target.y !== undefined ? { x: target.x, y: target.y } : undefined;
  // A spot on the page is where it is now: scrolling would put something else there.
  if (!spot) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const box = el.getBoundingClientRect();
  const origin = halo.origin(el);
  const inside = spot
    ? { x: spot.x - origin.x, y: spot.y - origin.y }
    : { x: Math.min(box.left + box.width / 2, innerWidth - 1), y: Math.min(box.top + box.height / 2, innerHeight - 1) };
  let top = el.ownerDocument.elementFromPoint(inside.x, inside.y);
  while (top?.shadowRoot && top !== el) {
    const inner = top.shadowRoot.elementFromPoint(inside.x, inside.y);
    if (!inner || inner === top) break;
    top = inner;
  }
  const label = (el as HTMLInputElement).labels?.[0];
  const type = (el.getAttribute('type') ?? 'text').toLowerCase();
  const typing = el.tagName === 'TEXTAREA' || (el as HTMLElement).isContentEditable || (el.tagName === 'INPUT' && !['checkbox', 'radio', 'submit', 'button', 'reset', 'image', 'file', 'range', 'color'].includes(type));
  return {
    x: origin.x + inside.x,
    y: origin.y + inside.y,
    clear: Boolean(top && box.width > 1 && (el.contains(top) || top.contains(el) || label?.contains(top))),
    tag: el.tagName.toLowerCase(),
    kind: el.tagName === 'SELECT' ? 'select' : type === 'file' && el.tagName === 'INPUT' ? 'file' : typing ? 'text' : 'other',
  };
}

/** The last resort for a control something lies over: the click the page's own scripts would make. */
export function clickDirectly(target: { ref?: string; selector?: string }): boolean {
  const { halo } = globalThis as unknown as { halo: Kit };
  const el = halo.find(target) as HTMLElement | null;
  el?.click();
  return el !== null;
}

/** Puts the cursor in a field with everything in it selected, so what is typed replaces it. */
export function focusForTyping(target: { ref?: string; selector?: string; x?: number; y?: number }): boolean {
  const { halo } = globalThis as unknown as { halo: Kit };
  const el = halo.find(target) as HTMLElement | null;
  if (!el) return false;
  el.focus();
  // By tag: an element of another frame is not an instance of this frame's classes.
  if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') (el as HTMLInputElement).select();
  else {
    const range = el.ownerDocument.createRange();
    range.selectNodeContents(el);
    const selection = el.ownerDocument.defaultView?.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  }
  return true;
}

/** Picks an option of a <select> by its text or value. Returns what was picked, or the choices there are. */
export function chooseOption(target: { ref?: string; selector?: string }, wanted: string): { picked: string } | { options: string[] } {
  const { halo } = globalThis as unknown as { halo: Kit };
  const el = halo.find(target) as HTMLSelectElement;
  const text = wanted.trim().toLowerCase();
  const options = [...el.options];
  const hit = options.find((o) => o.text.trim().toLowerCase() === text || o.value.toLowerCase() === text) ?? options.find((o) => o.text.toLowerCase().includes(text));
  if (!hit) return { options: options.map((o) => o.text.trim()).slice(0, 40) };
  el.value = hit.value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { picked: hit.text.trim() };
}

/** Marks a file input so the browser side can find it, or takes the mark off. */
export function markForUpload(target: { ref?: string; selector?: string }, on: boolean): boolean {
  const { halo } = globalThis as unknown as { halo: Kit };
  const el = halo.find(target);
  if (on) el?.setAttribute('data-halo-upload', '');
  else el?.removeAttribute('data-halo-upload');
  return el !== null;
}

/** Scrolls the page, or the pane that scrolls when the page itself does not. Says how far it got. */
export function scrollPage(amount: number): string {
  const { halo } = globalThis as unknown as { halo: Kit };
  const page = document.scrollingElement ?? document.documentElement;
  const panes = page.scrollHeight > innerHeight + 10 ? [page] : halo.all(document, 'div, main, section, ul, [role]').filter((el) => el.scrollHeight > el.clientHeight + 50 && /auto|scroll/.test(getComputedStyle(el).overflowY));
  const pane = panes.sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0] ?? page;
  const before = pane.scrollTop;
  pane.scrollBy({ top: amount, behavior: 'instant' });
  const moved = Math.round(pane.scrollTop - before);
  const left = Math.round(pane.scrollHeight - pane.clientHeight - pane.scrollTop);
  return moved === 0 ? `Nothing moved: this is the ${amount > 0 ? 'end' : 'top'} of the page.` : `Scrolled ${moved}px; ${left > 0 ? `${left}px more below` : 'this is the end'}.`;
}

/** The page's text as a person reads it, the article first when there is one. */
export function readText(limit: number): { url: string; title: string; text: string; cut: number; controls: number } {
  const { halo } = globalThis as unknown as { halo: Kit };
  const tidy = (text: string) => text.replace(/[^\S\n]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  const main = document.querySelector<HTMLElement>('main, article, [role=main]');
  const whole = tidy(document.body?.innerText ?? '');
  const inner = tidy(main?.innerText ?? '');
  let text = inner.length > 400 && inner.length > whole.length * 0.4 ? inner : whole;
  for (const frame of halo.all(document, 'iframe') as HTMLIFrameElement[]) {
    const body = (() => {
      try {
        return frame.contentDocument?.body?.innerText ?? '';
      } catch {
        return '';
      }
    })();
    if (body.trim().length > 40) text += `\n\n[frame]\n${tidy(body)}`;
  }
  return { url: location.href, title: document.title, text: text.slice(0, limit), cut: Math.max(0, text.length - limit), controls: document.querySelectorAll('a[href], button, input, textarea, select, [role=button]').length };
}

/** Resolves once nothing on the page has changed for a moment, or after `most` milliseconds. */
export function untilQuiet(quiet: number, most: number): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      observer.disconnect();
      clearTimeout(timer);
      clearTimeout(limit);
      resolve();
    };
    let timer = setTimeout(done, quiet);
    const limit = setTimeout(done, most);
    const observer = new MutationObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(done, quiet);
    });
    observer.observe(document, { subtree: true, childList: true, characterData: true });
  });
}

/** Draws every ref on the page, for one picture. */
export function drawRefs(): void {
  const { halo } = globalThis as unknown as { halo: Kit };
  const layer = document.createElement('div');
  layer.id = 'halo-refs';
  layer.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none';
  for (const [ref, el] of halo.refs) {
    const box = el.getBoundingClientRect();
    const at = halo.origin(el);
    if (box.width < 4 || box.bottom + at.y < 0 || box.top + at.y > innerHeight || box.right + at.x < 0 || box.left + at.x > innerWidth) continue;
    const frame = document.createElement('div');
    frame.style.cssText = `position:absolute;left:${box.left + at.x}px;top:${box.top + at.y}px;width:${box.width}px;height:${box.height}px;outline:2px solid #e0218a`;
    const tag = document.createElement('span');
    tag.textContent = ref;
    tag.style.cssText = 'position:absolute;left:0;top:-2px;font:bold 12px/14px sans-serif;background:#e0218a;color:#fff;padding:0 3px';
    frame.append(tag);
    layer.append(frame);
  }
  document.documentElement.append(layer);
}

export function eraseRefs(): void {
  document.getElementById('halo-refs')?.remove();
}

/** Results of a search page, for the engines Halo knows, or what stands in their place. */
export function readResults(): { hits: { title: string; url: string; snippet: string }[]; blocked: boolean } {
  const clean = (text: string | null | undefined) => (text ?? '').replace(/\s+/g, ' ').trim();
  const hits: { title: string; url: string; snippet: string }[] = [];
  for (const row of document.querySelectorAll('li.b_algo, .snippet[data-type="web"]')) {
    const link = row.querySelector<HTMLAnchorElement>('h2 a[href], a[href]');
    if (!link) continue;
    let url = link.href;
    // Bing sends its links round by itself; the address is in there, in base64.
    const packed = /[?&]u=a1([^&]+)/.exec(url)?.[1];
    if (packed) {
      try {
        url = atob(packed.replace(/-/g, '+').replace(/_/g, '/'));
      } catch {
        /* left as it is */
      }
    }
    const title = clean(row.querySelector('h2, .title, .search-snippet-title')?.textContent ?? link.textContent);
    if (title && /^https?:/.test(url) && !hits.some((h) => h.url === url)) hits.push({ title, url, snippet: clean(row.querySelector('.b_caption p, p, .snippet-description, .generic-snippet')?.textContent) });
  }
  return { hits, blocked: hits.length === 0 && /captcha|not a robot|verify you are human|unusual traffic|complete the (?:following )?challenge/i.test(document.body?.innerText ?? '') };
}
