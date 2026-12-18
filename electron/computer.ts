import { randomUUID } from 'node:crypto';
import { app, BaseWindow, WebContentsView, session, type Rectangle } from 'electron';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { copyIntoBox, copyOutOfBox, putInBox } from '../host/boxfile';
import type { ComputerPort } from '../host/tools';
import { describeTrace, drainRecorder, injectRecorder, parseRecordedLine, type TeachEvent } from './teach';
import type { ControlState, HaloEvent } from '../host/types';
import type { PageControl } from '../host/risk';
import { isPrivateHost, webUrl } from '../host/net';
import { log } from '../host/log';
import { chooseOption, clickDirectly, describeControl, drawRefs, eraseRefs, focusForTyping, inPage, locate, markForUpload, readResults, readText, scrollPage, takeSnapshot, untilQuiet } from './page';

/**
 * A refusal because a person is driving. Distinct from a failure, so the bot can be told to wait
 * rather than to try something else.
 */
export class HumanHasControlError extends Error {
  constructor() {
    super('A person has the wheel on your browser right now. Wait for them to hand it back, and say so if the wait matters.');
    this.name = 'HumanHasControlError';
  }
}

/** A ref the model cited that is not on the page the browser is actually showing. */
export class StaleRefError extends Error {
  constructor(ref: string) {
    super(`${ref} is not on the page this browser is showing. Take a fresh Browser snapshot and use the refs it returns.`);
    this.name = 'StaleRefError';
  }
}

/** An unanswered request for help stops being shown after this, rather than following the bot to tomorrow. */
const HELP_REQUEST_TTL_MS = 10 * 60_000;

/** Where an action points: a ref from the last snapshot, a selector or visible text, or a spot on a picture. */
type Target = { ref?: string; selector?: string; x?: number; y?: number };

/** The keys a bot can press, as Chromium wants them named. */
const KEYS: Record<string, { key: string; code: string; vk: number; text?: string }> = {
  enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', vk: 9 },
  escape: { key: 'Escape', code: 'Escape', vk: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  delete: { key: 'Delete', code: 'Delete', vk: 46 },
  space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  home: { key: 'Home', code: 'Home', vk: 36 },
  end: { key: 'End', code: 'End', vk: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', vk: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', vk: 34 },
};
const KEY_NAMES: Record<string, string> = { return: 'enter', esc: 'escape', del: 'delete', up: 'arrowup', down: 'arrowdown', left: 'arrowleft', right: 'arrowright', ' ': 'space' };
const MODIFIERS: Record<string, number> = { alt: 1, control: 2, ctrl: 2, meta: 4, cmd: 4, shift: 8 };

const HOME = 'https://duckduckgo.com';

/**
 * Before the app is ready: tells Chromium not to stop windows it thinks nobody can see. Bots use pages
 * in exactly such a window.
 */
export function keepPagesAwake() {
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
}

/**
 * One cookie jar per bot, not one for the app.
 *
 * Grok Bot puts every one of a user's bots on a single cloud computer, so its files, its browser
 * sessions and its app logins are pooled at the account level — which means a bot given a narrow job
 * can still reach every credential any other bot ever signed in with, and deleting a bot does not
 * take its sessions with it. This build already gives each bot its own box and its own permissions;
 * sharing one browser session across them put the same hole back in the one place it costs most.
 *
 * The price is real and worth naming: signing in to a site is now per bot rather than once for the
 * app. That is the same trade as the box, and it is the one that makes "give a bot you do not trust
 * `Never`" mean something.
 */
function partitionFor(agentId: string): string {
  return `persist:halo-computer-${agentId}`;
}
/** The screen a page has while nobody is looking at it. */
const OFFSCREEN: Rectangle = { x: 0, y: 0, width: 1280, height: 800 };
/** Layout width a shrunk preview still renders at. */
const VIRTUAL_WIDTH = 1280;

interface Screen {
  view: WebContentsView;
  attached: boolean;
  previewCss?: string;
  lastUsed: number;
  /** Files the page has handed over since the bot was last told. */
  downloads: string[];
  /** Addresses the page tried to take the bot to, and was not let, since it was last told. */
  turnedAway: string[];
  /** How often that has happened. */
  refusals: number;
  /** What the address bar is loading for the person, whoever has the wheel. */
  forPerson: number;
  /** What the bot is in the middle of. What a page does then is the bot's doing, also while it is being taught. */
  forBot: number;
  /** Whether the bot's list of sites lets it on to this address, as far as the bot is the one going. A no is kept for it. */
  leads: (to: string, from?: string) => boolean;
}

/**
 * Live Chromium screens kept around. Each one is a real page with throttling off, so a bot per
 * screen does not scale. The persistent session outlives the view, so a reopened screen is still
 * signed in — only the current page is lost.
 */
const MAX_LIVE_SCREENS = 3;

/**
 * The bot's computer: a real Chromium window the user can watch and take over.
 * One screen per bot, each with a persistent session of its own, so logins survive restarts and one bot
 * cannot reach a site another signed in to.
 */
export class Computer implements ComputerPort {
  private screens = new Map<string, Screen>();
  private bounds: Rectangle = { x: 0, y: 0, width: 0, height: 0 };
  private visibleAgentId: string | null = null;
  private previewAgentId: string | null = null;
  private previewBounds: Rectangle | null = null;
  private suspended = false;
  private resumeState: { kind: 'full' | 'preview'; agentId: string; bounds: Rectangle } | null = null;
  private teaching: { agentId: string; tag: string; startedAt: number; events: TeachEvent[]; timer: NodeJS.Timeout } | null = null;
  /** Who is driving each bot's browser. Absent means the bot has it, which is the normal case. */
  private control = new Map<string, ControlState>();
  /** Bots whose page has been looked at since it last changed, and so whose refs still mean something. */
  private looked = new Set<string>();
  /** Downloads of one bot's browser session go into its box; set up once per session. */
  private downloadsWired = new Set<string>();
  private landing: Promise<void> = Promise.resolve();
  private searcher: { view: WebContentsView; idle: NodeJS.Timeout } | null = null;

  private backstageWindow: BaseWindow | null = null;

  constructor(
    private window: BaseWindow,
    private boxDirFor: (agentId: string) => string,
    private emit: (event: HaloEvent) => void,
    /** Whether a page may lead this bot's browser on to another site. `from` is null when nobody knows where it was. */
    private mayFollow: (agentId: string, to: URL, from: URL | null) => boolean,
  ) {}

  private screen(agentId: string): Screen {
    const existing = this.screens.get(agentId);
    if (existing) {
      existing.lastUsed = Date.now();
      return existing;
    }
    const view = new WebContentsView({
      webPreferences: {
        session: session.fromPartition(partitionFor(agentId)),
        backgroundThrottling: false,
        sandbox: true,
        contextIsolation: true,
        // alert() would put a box on the user's desktop and hold the page until somebody clicked it.
        disableDialogs: true,
      },
    });
    view.setBackgroundColor('#111111');
    /** The address being loaded, as far as its redirects have led. */
    let asked = '';
    /**
     * A page on the web sending the bot to the user's router or a local service is never a link it meant to
     * follow. A page made by another page (`blob:`) is judged as the one that made it, and one of unknown
     * origin as the web.
     */
    const walksHome = (to: string, from = view.webContents.getURL()) => {
      const there = URL.parse(to);
      if (!there || !/^(?:https?|wss?):$/.test(there.protocol) || !isPrivateHost(there.hostname)) return false;
      const here = URL.parse(URL.parse(from)?.origin ?? '');
      return !here || !isPrivateHost(here.hostname);
    };
    /**
     * Where a page may take the browser by itself. The gate sees what the bot asks for; a link it presses,
     * a script and a redirect lead on from there. Frames and pictures are the page's own business, and a
     * person goes where they like.
     */
    const leads = (to: string, from = view.webContents.getURL()) => {
      const there = URL.parse(to);
      const person = this.controlOf(agentId).holder === 'human' || (!screen.forBot && (screen.forPerson > 0 || this.teaching?.agentId === agentId));
      if (person || !there || !/^https?:$/.test(there.protocol) || this.mayFollow(agentId, there, URL.parse(URL.parse(from)?.origin ?? ''))) return true;
      screen.refusals += 1;
      // A page can try a hundred times a second.
      if (!screen.turnedAway.includes(to) && screen.turnedAway.length < 5) screen.turnedAway.push(to);
      return false;
    };
    const mayLead = (to: string, from = view.webContents.getURL()) => !walksHome(to, from) && leads(to, from);
    // What a page loads for itself counts too: a frame, a picture or a request to the router from a page on the web.
    view.webContents.session.webRequest.onBeforeRequest((details, answer) => {
      const from = details.frame?.top?.origin ?? (details.webContents?.getURL() || details.referrer);
      answer({ cancel: details.resourceType !== 'mainFrame' && walksHome(details.url, from) });
    });
    view.webContents.setWindowOpenHandler(({ url }) => {
      // A new tab opens in place, and only the web does: a page must not walk the bot into file:.
      if (webUrl(url) && /^https?:/i.test(url) && mayLead(url)) void view.webContents.loadURL(url).catch(() => {});
      return { action: 'deny' };
    });
    view.webContents.on('will-prevent-unload', (event) => event.preventDefault());
    view.webContents.on('will-navigate', (event) => {
      if (!mayLead(event.url)) event.preventDefault();
    });
    // A redirect is how an address on the web becomes one at home after somebody has looked at it.
    view.webContents.on('will-redirect', (event) => {
      if (!event.isMainFrame) return;
      if (mayLead(event.url, asked)) asked = event.url;
      else event.preventDefault();
    });
    view.webContents.on('did-start-navigation', (event) => {
      if (event.isMainFrame && !event.isSameDocument) asked = event.url;
    });
    const report = () => {
      this.emit({
        type: 'computer',
        agentId,
        url: view.webContents.getURL(),
        title: view.webContents.getTitle(),
        visible: this.visibleAgentId === agentId,
      });
    };
    // A page the bot has not looked at cannot have refs on it. Dropping the map here is what turns a
    // ref cited after a click that navigated into "take a fresh snapshot" rather than into a click on
    // whatever now sits at that ref.
    const pageChanged = () => {
      this.looked.delete(agentId);
      report();
    };
    view.webContents.on('did-navigate', pageChanged);
    view.webContents.on('dom-ready', () => {
      if (this.teaching?.agentId === agentId) void injectRecorder(view.webContents, this.teaching.tag);
    });
    // The recorder streams each step out as a console line, so nothing is lost to a navigation.
    view.webContents.on('console-message', (...args: unknown[]) => {
      if (this.teaching?.agentId !== agentId) return;
      const text =
        typeof args[2] === 'string'
          ? (args[2] as string)
          : typeof (args[0] as { message?: string })?.message === 'string'
            ? ((args[0] as { message?: string }).message as string)
            : '';
      const event = parseRecordedLine(text, this.teaching.tag);
      if (event) this.teaching.events.push(event);
    });
    // A navigation destroys the page's recorder, so its events are collected first.
    view.webContents.on('will-navigate', () => {
      if (this.teaching?.agentId === agentId) void this.drainTeaching(view.webContents);
    });
    view.webContents.on('did-start-navigation', () => {
      if (this.teaching?.agentId === agentId) void this.drainTeaching(view.webContents);
    });
    view.webContents.on('did-navigate-in-page', pageChanged);
    view.webContents.on('page-title-updated', report);
    const screen: Screen = { view, attached: true, lastUsed: Date.now(), downloads: [], turnedAway: [], refusals: 0, forPerson: 0, forBot: 0, leads };
    // Handed to pages that are gone.
    rmSync(this.halfway(agentId, 'out'), { recursive: true, force: true });
    this.wireDownloads(agentId, view.webContents.session);
    this.place(view, false);
    view.setBounds(OFFSCREEN);
    view.setVisible(true);
    this.screens.set(agentId, screen);
    this.evictIdleScreens();
    return screen;
  }

  /**
   * Where pages live while nobody is looking at them: a window far off every display, never in front,
   * never in the taskbar.
   *
   * They used to wait in a corner of the main window. With that window in the tray — where bots are
   * meant to go on working — Chromium counts everything in it as hidden: pages were laid out zero
   * pixels wide and clicks went nowhere, so a bot in the background worked blind with its hands tied.
   */
  private backstage(): BaseWindow {
    if (!this.backstageWindow || this.backstageWindow.isDestroyed()) {
      this.backstageWindow = new BaseWindow({ ...OFFSCREEN, x: -20_000, y: -20_000, show: false, frame: false, focusable: false, skipTaskbar: true, hasShadow: false, title: 'Halo Bot browser' });
      this.backstageWindow.showInactive();
    }
    return this.backstageWindow;
  }

  /** Moves a page between the wings and the main window. */
  private place(view: WebContentsView, onStage: boolean) {
    const [to, from] = onStage ? [this.window, this.backstageWindow] : [this.backstage(), this.window];
    if (to.contentView.children.includes(view)) return;
    if (from && !from.isDestroyed()) from.contentView.removeChildView(view);
    to.contentView.addChildView(view);
  }

  private remove(view: WebContentsView) {
    for (const home of [this.window, this.backstageWindow]) if (home && !home.isDestroyed()) home.contentView.removeChildView(view);
    view.webContents.close();
  }

  /** Closes the screens nobody is looking at, keeping whatever is on show or being recorded. */
  private evictIdleScreens() {
    if (this.screens.size <= MAX_LIVE_SCREENS) return;
    const keep = new Set([this.visibleAgentId, this.previewAgentId, this.teaching?.agentId].filter(Boolean) as string[]);
    const idle = [...this.screens.entries()]
      .filter(([id]) => !keep.has(id))
      .sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    while (this.screens.size > MAX_LIVE_SCREENS && idle.length > 0) {
      const [id, screen] = idle.shift()!;
      this.screens.delete(id);
      try {
        this.remove(screen.view);
      } catch {
        /* already gone */
      }
    }
  }

  async ensure(agentId: string): Promise<void> {
    const s = this.screen(agentId);
    if (s.view.webContents.getURL()) return;
    try {
      await s.view.webContents.loadURL(HOME);
    } catch {
      // A load aborted by a second navigation is normal here, not a failure.
    }
  }

  /** Renderer reports where the computer pane sits so the view can be laid over it. */
  setBounds(bounds: Rectangle) {
    this.bounds = bounds;
    const s = this.visibleAgentId ? this.screens.get(this.visibleAgentId) : null;
    if (s?.attached) s.view.setBounds(bounds);
  }

  /**
   * The details pane preview is the real screen, shrunk: same view, small bounds, zoomed out.
   * That keeps it live instead of a stale snapshot.
   */
  /**
   * Native views paint above the page, so a modal would end up behind them.
   * The renderer suspends them for as long as an overlay is open.
   */
  setSuspended(suspended: boolean) {
    if (suspended === this.suspended) return;
    this.suspended = suspended;
    if (suspended) {
      if (this.visibleAgentId) {
        const state = { kind: 'full' as const, agentId: this.visibleAgentId, bounds: this.bounds };
        this.hide();
        this.resumeState = state;
      } else if (this.previewAgentId && this.previewBounds) {
        const state = { kind: 'preview' as const, agentId: this.previewAgentId, bounds: this.previewBounds };
        this.clearPreview();
        this.resumeState = state;
      }
      return;
    }
    const state = this.resumeState;
    this.resumeState = null;
    if (!state) return;
    if (state.kind === 'full') {
      this.setBounds(state.bounds);
      this.show(state.agentId);
    } else {
      this.preview(state.agentId, state.bounds);
    }
  }

  preview(agentId: string, bounds: Rectangle) {
    if (this.visibleAgentId || this.suspended) return;
    if (this.previewAgentId && this.previewAgentId !== agentId) this.park(this.previewAgentId);
    // Only a browser the bot has open. Looking at a bot used to start one for it, and a search page in it.
    if (!this.screens.has(agentId)) {
      this.previewAgentId = null;
      this.previewBounds = null;
      return;
    }
    this.previewAgentId = agentId;
    this.previewBounds = bounds;
    const s = this.screen(agentId);
    this.place(s.view, true);
    s.view.setBounds(bounds);
    s.view.webContents.setZoomFactor(Math.max(0.1, Math.min(1, bounds.width / VIRTUAL_WIDTH)));
    s.view.setVisible(true);
    void this.setPreviewChrome(s, true);
  }

  clearPreview() {
    // Gone from the page while something was drawn over it: it must not come back with nobody to take it away.
    if (this.resumeState?.kind === 'preview') this.resumeState = null;
    if (!this.previewAgentId) return;
    this.park(this.previewAgentId);
    this.previewAgentId = null;
    this.previewBounds = null;
  }

  private park(agentId: string) {
    const s = this.screens.get(agentId);
    if (!s) return;
    void this.setPreviewChrome(s, false);
    s.view.webContents.setZoomFactor(1);
    this.place(s.view, false);
    s.view.setBounds(OFFSCREEN);
  }

  /** Scrollbars look like breakage in a thumbnail, so they are hidden while shrunk. */
  private async setPreviewChrome(screen: Screen, preview: boolean) {
    try {
      if (preview) {
        if (screen.previewCss) return;
        screen.previewCss = await screen.view.webContents.insertCSS(
          '::-webkit-scrollbar{width:0!important;height:0!important;display:none!important}',
        );
      } else if (screen.previewCss) {
        await screen.view.webContents.removeInsertedCSS(screen.previewCss);
        delete screen.previewCss;
      }
    } catch {
      /* the page may be mid-navigation; the next preview call re-applies it */
    }
  }

  show(agentId: string) {
    if (this.suspended) {
      this.resumeState = { kind: 'full', agentId, bounds: this.bounds };
      return;
    }
    if (this.visibleAgentId && this.visibleAgentId !== agentId) this.hide();
    this.clearPreview();
    const s = this.screen(agentId);
    void this.setPreviewChrome(s, false);
    s.view.webContents.setZoomFactor(1);
    this.place(s.view, true);
    s.view.setBounds(this.bounds);
    s.view.setVisible(true);
    this.visibleAgentId = agentId;
    void this.ensure(agentId);
    this.emit({ type: 'computer', agentId, url: s.view.webContents.getURL(), title: s.view.webContents.getTitle(), visible: true });
  }

  hide() {
    // Put away while something was drawn over it: it must not come back when that closes.
    if (this.resumeState?.kind === 'full') this.resumeState = null;
    const id = this.visibleAgentId;
    if (!id) return;
    const s = this.screens.get(id);
    // Parked, not destroyed: the page keeps running.
    if (s) {
      s.view.webContents.setZoomFactor(1);
      this.place(s.view, false);
      s.view.setBounds(OFFSCREEN);
    }
    this.visibleAgentId = null;
    this.emit({ type: 'computer', agentId: id, url: s?.view.webContents.getURL() ?? '', title: '', visible: false });
  }

  /** Brings the screen up for the user so they can sign in or take over. */
  async handOver(agentId: string, instruction: string): Promise<void> {
    await this.ensure(agentId);
    this.setControl(agentId, { holder: 'bot', since: Date.now(), requested: true, instruction });
    this.onHandOver?.(agentId, instruction);
  }

  /** Set by main so a handover can open the pane in the renderer. */
  onHandOver?: (agentId: string, instruction: string) => void;

  // ----------------------------------------------------------------- control

  /**
   * Who has the wheel.
   *
   * One browser has at most one driver. A bot that meets a login wall asks for help; the person
   * takes control, does the part only they can do, and hands it back. While they hold it every
   * acting call from the bot is refused, because two drivers on one page is how a bot presses
   * Confirm on a form somebody was still filling in. Modelled on OpenBot's control state, which
   * lives beside the browser for the same reason this does: a takeover the browser does not know
   * about is not a takeover.
   */
  controlOf(agentId: string): ControlState {
    const state = this.control.get(agentId);
    if (!state) return { holder: 'bot', since: 0, requested: false };
    // An unanswered request belongs to a run that has long since ended; stop showing it.
    if (state.holder === 'bot' && state.requested && Date.now() - state.since > HELP_REQUEST_TTL_MS) {
      const cleared: ControlState = { holder: 'bot', since: Date.now(), requested: false };
      this.control.set(agentId, cleared);
      return cleared;
    }
    return state;
  }

  private setControl(agentId: string, state: ControlState) {
    this.control.set(agentId, state);
    this.emit({
      type: 'control',
      agentId,
      holder: state.holder,
      requested: state.requested,
      ...(state.instruction ? { instruction: state.instruction } : {}),
    });
  }

  /** The person takes the wheel. Every bot action on this browser is refused until they give it back. */
  takeControl(agentId: string) {
    const prior = this.control.get(agentId);
    this.setControl(agentId, {
      holder: 'human',
      since: Date.now(),
      requested: false,
      ...(prior?.instruction ? { instruction: prior.instruction } : {}),
    });
  }

  releaseControl(agentId: string) {
    this.setControl(agentId, { holder: 'bot', since: Date.now(), requested: false });
    // The page almost certainly moved while they were driving, so nothing the bot is still holding
    // describes it any more.
    this.looked.delete(agentId);
  }

  /** Throws when a person is driving. Called by every acting path, never by a read. */
  private assertBotHasControl(agentId: string) {
    if (this.controlOf(agentId).holder === 'human') throw new HumanHasControlError();
  }

  // ---------------------------------------------------------------- looking

  /**
   * The controls on the page, each with an opaque ref.
   *
   * A ref, not a selector the model made up. The element behind it is held in a world the page cannot
   * reach, so "click e12" cannot become a click on whatever the model wished were there, or on whatever
   * the page put there since: a control that is gone resolves to nothing.
   */
  async snapshot(agentId: string): Promise<string> {
    const page = await inPage(this.screen(agentId).view.webContents, takeSnapshot, 150);
    this.looked.add(agentId);
    const listed = page.controls.map((c) => `${c.ref}  ${c.role}  "${c.name}"${c.state ? `  [${c.state}]` : ''}`).join('\n');
    return `# ${page.title}\n${page.url}\n\n${listed || '(no controls found)'}${page.more ? `\n(${page.more} more further down; scroll and look again)` : ''}`;
  }

  address(agentId: string): string {
    return this.screens.get(agentId)?.view.webContents.getURL() ?? '';
  }

  async describeTarget(agentId: string, target: Target): Promise<PageControl | undefined> {
    const seen = await inPage(this.screen(agentId).view.webContents, describeControl, target).catch(() => null);
    if (seen) return seen;
    // Not on the page as given: the click will look for a control with this text, so judge the text.
    return target.selector ? { role: '', name: target.selector.replace(/^["']|["']$/g, '') } : undefined;
  }

  async readPage(agentId: string): Promise<string> {
    const page = await inPage(this.screen(agentId).view.webContents, readText, 14_000);
    return `# ${page.title}\n${page.url}\n\n${page.text}${page.cut ? `\n[… ${page.cut} more characters]` : ''}\n\n(${page.controls} links and controls; snapshot lists them with refs.)${this.newsOf(agentId)}`;
  }

  /** A picture of the page with every ref drawn on it, for a page that only makes sense to the eye. */
  async look(agentId: string): Promise<{ text: string; path: string }> {
    const text = await this.snapshot(agentId);
    const contents = this.screen(agentId).view.webContents;
    await inPage(contents, drawRefs);
    try {
      return { text, path: await this.screenshot(agentId) };
    } finally {
      await inPage(contents, eraseRefs).catch(() => {});
    }
  }

  /** Waits for a page to finish loading and then to stop moving, so the next look sees where the last act led. */
  private async settle(agentId: string): Promise<void> {
    const contents = this.screen(agentId).view.webContents;
    // A click that navigates takes a moment to say so.
    await new Promise((resolve) => setTimeout(resolve, 80));
    if (contents.isLoading()) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, 15_000);
        function done() {
          clearTimeout(timer);
          contents.off('did-stop-loading', done);
          resolve();
        }
        contents.on('did-stop-loading', done);
      });
    }
    await Promise.race([inPage(contents, untilQuiet, 300, 3000).catch(() => {}), new Promise((resolve) => setTimeout(resolve, 3500))]);
  }

  // ---------------------------------------------------------------- teaching

  /** Records what the user does on the bot's screen so it can be replayed as a skill. */
  async startTeaching(agentId: string): Promise<void> {
    await this.stopTeaching();
    await this.ensure(agentId);
    const wc = this.screen(agentId).view.webContents;
    const tag = `halo-${randomUUID()}:`;
    await injectRecorder(wc, tag);
    const timer = setInterval(() => {
      void this.drainTeaching(wc);
    }, 1500);
    this.teaching = { agentId, tag, startedAt: Date.now(), events: [], timer };
    this.emit({ type: 'teaching', agentId, recording: true, seconds: 0, steps: 0 });
  }

  private async drainTeaching(wc: Electron.WebContents) {
    if (!this.teaching) return;
    const events = await drainRecorder(wc);
    // Console streaming is the primary channel; this only catches anything it missed.
    for (const event of events) {
      const duplicate = this.teaching.events.some((seen) => seen.at === event.at && seen.kind === event.kind);
      if (!duplicate) this.teaching.events.push(event);
    }
  }

  teachingStatus(): { agentId: string; seconds: number; steps: number } | null {
    if (!this.teaching) return null;
    return {
      agentId: this.teaching.agentId,
      seconds: Math.round((Date.now() - this.teaching.startedAt) / 1000),
      steps: this.teaching.events.length,
    };
  }

  /** Stops recording and returns the trace as numbered steps, or null if nothing was captured. */
  async stopTeaching(): Promise<{ agentId: string; steps: string; count: number } | null> {
    const session = this.teaching;
    if (!session) return null;
    clearInterval(session.timer);
    this.teaching = null;
    const screen = this.screens.get(session.agentId);
    if (screen) {
      const tail = await drainRecorder(screen.view.webContents);
      session.events.push(...tail.filter((event) => !session.events.some((seen) => seen.at === event.at && seen.kind === event.kind)));
    }
    this.emit({ type: 'teaching', agentId: session.agentId, recording: false, seconds: 0, steps: session.events.length });
    if (session.events.length === 0) return { agentId: session.agentId, steps: '', count: 0 };
    return { agentId: session.agentId, steps: describeTrace(session.events), count: session.events.length };
  }

  // ----------------------------------------------------------------- acting

  async navigate(agentId: string, url: string) {
    this.assertBotHasControl(agentId);
    const page = await this.asBot(agentId, () => this.load(agentId, url));
    return { ...page, note: this.newsOf(agentId) };
  }

  /** The address bar, which is the person's whoever has the wheel. */
  async open(agentId: string, url: string) {
    const screen = this.screen(agentId);
    screen.forPerson += 1;
    try {
      return await this.load(agentId, url);
    } finally {
      screen.forPerson -= 1;
    }
  }

  private async asBot<T>(agentId: string, work: () => Promise<T>): Promise<T> {
    const screen = this.screen(agentId);
    screen.forBot += 1;
    try {
      return await work();
    } finally {
      screen.forBot -= 1;
    }
  }

  private async load(agentId: string, url: string) {
    const target = webUrl(url);
    if (!target) throw new Error(`${url} is not a web address`);
    const screen = this.screen(agentId);
    const contents = screen.view.webContents;
    let status = 0;
    const { refusals } = screen;
    const answered = (_event: unknown, _url: string, code: number) => void (status = code);
    contents.on('did-navigate', answered);
    try {
      await contents.loadURL(target.href).catch((error: unknown) => {
        // Aborted means another page or a download took its place, which is not a failure. Turned away at a
        // redirect is one to Chromium, and to the bot it is the answer.
        const message = String((error as Error).message ?? error);
        if (!message.includes('ERR_ABORTED') && screen.refusals === refusals) throw new Error(`${target.host} could not be opened: ${/ERR_[A-Z_]+/.exec(message)?.[0] ?? message}`, { cause: error });
      });
      // The page can send the bot on to another one by itself, and that one's answer is the one that counts.
      await this.settle(agentId);
    } finally {
      contents.off('did-navigate', answered);
    }
    return { url: contents.getURL(), title: contents.getTitle(), ...(status > 0 ? { status } : {}) };
  }

  async act(agentId: string, action: string, params: Record<string, unknown>): Promise<string> {
    this.assertBotHasControl(agentId);
    return this.asBot(agentId, () => this.carryOut(agentId, action, params));
  }

  private async carryOut(agentId: string, action: string, params: Record<string, unknown>): Promise<string> {
    const { view, leads } = this.screen(agentId);
    const contents = view.webContents;
    const text = typeof params.text === 'string' ? params.text : '';
    const ref = typeof params.ref === 'string' ? params.ref.trim() : '';
    if (ref && !this.looked.has(agentId)) throw new StaleRefError(ref);
    const target: Target = ref
      ? { ref }
      : typeof params.x === 'number' && typeof params.y === 'number'
        ? { x: params.x, y: params.y }
        : { selector: typeof params.selector === 'string' && params.selector ? params.selector : action === 'click' ? text : '' };
    const after = async (what: string) => {
      await this.settle(agentId);
      return `${what} Now on "${contents.getTitle()}" ${contents.getURL()}${this.newsOf(agentId)}`;
    };

    if (action === 'back') {
      const { navigationHistory: pages } = contents;
      if (!pages.canGoBack()) return 'There is no page to go back to.';
      // Going back asks nobody, and the page before may be one the person had open. It is the bot going
      // there, and not a page sending it, so where the page is does not count.
      if (!leads(pages.getEntryAtIndex(pages.getActiveIndex() - 1).url)) return `Not gone back.${this.newsOf(agentId)}`;
      pages.goBack();
      return after('Went back.');
    }
    if (action === 'scroll') return inPage(contents, scrollPage, typeof params.amount === 'number' ? params.amount : 600);
    if (action === 'press') {
      const key = typeof params.key === 'string' && params.key ? params.key : 'Enter';
      await this.pressKey(contents, key);
      return after(`Pressed ${key}.`);
    }

    if (!['click', 'hover', 'type', 'upload'].includes(action)) return `Unknown browser action: ${action}`;
    if (!ref && target.x === undefined && !target.selector && action !== 'type') return 'Say what to act on: a ref from a snapshot.';
    const place = await inPage(contents, locate, target);
    if (!place) {
      if (ref) throw new StaleRefError(ref);
      return `Nothing on this page matches ${target.selector ? `"${target.selector}"` : 'that spot'}. Take a snapshot and use a ref from it.`;
    }

    if (action === 'upload') return this.upload(agentId, contents, target, typeof params.path === 'string' ? params.path : text);
    if (action === 'hover') {
      await this.mouse(contents, 'mouseMoved', place);
      return after('Moved the pointer there.');
    }
    if (action === 'type') {
      if (place.kind === 'select') {
        const choice = await inPage(contents, chooseOption, target, text);
        return 'picked' in choice ? after(`Chose "${choice.picked}".`) : `There is no "${text}" to choose. The choices are: ${choice.options.join(', ')}.`;
      }
      if (place.kind !== 'text') return `That is a ${place.tag}, not something to type into. Take a snapshot and pick a textbox.`;
      if (place.clear) await this.click(contents, place);
      await inPage(contents, focusForTyping, target);
      // Over what is there: the old text is selected, so an empty string clears the field.
      if (text) await this.send(contents, 'Input.insertText', { text });
      else await this.pressKey(contents, 'Delete');
      if (params.submit === true) {
        await this.pressKey(contents, 'Enter');
        return after('Typed it and pressed Enter.');
      }
      return after('Typed it.');
    }

    if (place.kind === 'select') return 'That is a list of choices. Use type with the text of the one to choose.';
    if (place.kind === 'file') return 'That opens a file picker. Use upload with the path of a file in your box.';
    if (place.clear) await this.click(contents, place);
    else await inPage(contents, clickDirectly, target);
    return after('Clicked.');
  }

  /**
   * Real input events, through the browser's own protocol.
   *
   * A click made by script is marked as one, and pages that matter check; text set on a field skips
   * everything the page does while somebody types. These are the events a hand would cause, and they
   * need neither the window in front nor the page in view.
   */
  private async send(contents: Electron.WebContents, command: string, params: Record<string, unknown>): Promise<unknown> {
    if (!contents.debugger.isAttached()) {
      contents.debugger.attach('1.3');
      // The page believes it has the focus. Without that, what is typed and pressed in a window behind
      // another one waits for a focus that never comes.
      await contents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    }
    return contents.debugger.sendCommand(command, params);
  }

  private async mouse(contents: Electron.WebContents, type: 'mouseMoved' | 'mousePressed' | 'mouseReleased', at: { x: number; y: number }, held = false) {
    await this.send(contents, 'Input.dispatchMouseEvent', { type, x: at.x, y: at.y, button: type === 'mouseMoved' ? 'none' : 'left', buttons: held ? 1 : 0, clickCount: type === 'mouseMoved' ? 0 : 1 });
  }

  private async click(contents: Electron.WebContents, at: { x: number; y: number }) {
    await this.mouse(contents, 'mouseMoved', at);
    await this.mouse(contents, 'mousePressed', at, true);
    await this.mouse(contents, 'mouseReleased', at);
  }

  /** One key or a combination, "Control+A". */
  private async pressKey(contents: Electron.WebContents, combo: string) {
    const parts = combo.length > 1 ? combo.split('+').map((p) => p.trim()) : [combo];
    const name = (parts.pop() ?? '').toLowerCase();
    const modifiers = parts.reduce((all, p) => all | (MODIFIERS[p.toLowerCase()] ?? 0), 0);
    const known = KEYS[KEY_NAMES[name] ?? name];
    if (!known && [...name].length !== 1) throw new Error(`there is no key called ${combo}`);
    const key = known ?? { key: combo.length === 1 ? combo : name, code: /[a-z]/.test(name) ? `Key${name.toUpperCase()}` : '', vk: name.toUpperCase().charCodeAt(0), ...(modifiers & ~8 ? {} : { text: combo.length === 1 ? combo : name }) };
    const event = { key: key.key, code: key.code, windowsVirtualKeyCode: key.vk, modifiers };
    // Combinations the page never sees as text are editing commands, and Chromium wants those by name.
    const commands = modifiers === 2 ? { a: ['selectAll'], c: ['copy'], x: ['cut'], z: ['undo'] }[name] : undefined;
    await this.send(contents, 'Input.dispatchKeyEvent', { type: key.text && !(modifiers & 6) ? 'keyDown' : 'rawKeyDown', ...event, ...(key.text && !(modifiers & 6) ? { text: key.text } : {}), ...(commands ? { commands } : {}) });
    await this.send(contents, 'Input.dispatchKeyEvent', { type: 'keyUp', ...event });
  }

  /** Gives a file from the bot's box to a page. Nothing outside the box: that would be a way to send any file out. */
  private async upload(agentId: string, contents: Electron.WebContents, target: Target, path: string): Promise<string> {
    // A copy out of the bot's reach. The page opens the file when it pleases, by its path, and a path in
    // the box may lead to any file on the computer by then.
    const file = join(this.halfway(agentId, 'out'), randomUUID(), basename(path));
    try {
      await copyOutOfBox(this.boxDirFor(agentId), path, file);
    } catch {
      return `There is no file ${path || '(no path given)'} in your box. Copy it there first.`;
    }
    await inPage(contents, markForUpload, target, true);
    try {
      const { root } = (await this.send(contents, 'DOM.getDocument', { depth: 0 })) as { root: { nodeId: number } };
      const { nodeId } = (await this.send(contents, 'DOM.querySelector', { nodeId: root.nodeId, selector: '[data-halo-upload]' })) as { nodeId: number };
      if (!nodeId) return 'That is not a file field. Take a snapshot and pick the control listed as file.';
      await this.send(contents, 'DOM.setFileInputFiles', { files: [file], nodeId });
    } catch (error) {
      return `The page did not take the file: ${String((error as Error).message ?? error)}`;
    } finally {
      await inPage(contents, markForUpload, target, false).catch(() => {});
    }
    await this.settle(agentId);
    return `Gave the page ${basename(file)}. Check that it shows it.`;
  }

  // -------------------------------------------------------------- downloads

  /** What a page gives the bot lands in its box. Left alone, Chromium asks the user where to save it. */
  private wireDownloads(agentId: string, browserSession: Electron.Session) {
    if (this.downloadsWired.has(agentId)) return;
    this.downloadsWired.add(agentId);
    // Cut short when Halo was last closed.
    rmSync(this.halfway(agentId, 'in'), { recursive: true, force: true });
    browserSession.on('will-download', (_event, item) => {
      const name = basename(item.getFilename()).replace(/[<>:"/\\|?*\p{Cc}]/gu, '_').replace(/^[._]+/, '') || 'file';
      // Chromium writes where it is told and follows any link on the way, so it is not told about the box.
      const arriving = join(this.halfway(agentId, 'in'), randomUUID());
      mkdirSync(this.halfway(agentId, 'in'), { recursive: true });
      item.setSavePath(arriving);
      item.once('done', (_done, state) => {
        const size = Math.max(1, Math.round(item.getReceivedBytes() / 1024));
        const tell = (what: string) => void this.screens.get(agentId)?.downloads.push(what);
        const land = async () => {
          if (state !== 'completed') return tell(`${name} did not download (${state})`);
          const box = this.boxDirFor(agentId);
          let path = join('downloads', name);
          for (let n = 2; existsSync(join(box, path)); n++) path = join('downloads', `${basename(name, extname(name))} (${n})${extname(name)}`);
          await copyIntoBox(box, arriving, path);
          tell(`downloads/${basename(path)} (${size} KB)`);
        };
        // One after another, or two of one name take the same place.
        this.landing = this.landing
          .then(land)
          .catch((error: Error) => tell(`${name} could not be put in your box: ${error.message}`))
          .then(() => rmSync(arriving, { force: true }))
          .catch((error: unknown) => log('warn', 'download.left', { error: String(error) }));
      });
    });
  }

  /** Beside the box: files on their way between it and a page, where no command of the bot's gets to them. */
  private halfway(agentId: string, way: 'in' | 'out'): string {
    return join(this.boxDirFor(agentId), '..', 'halfway', way);
  }

  /** What happened on the page that the bot did not do itself and has not been told. */
  private newsOf(agentId: string): string {
    const screen = this.screens.get(agentId);
    const done = screen?.downloads.splice(0) ?? [];
    const led = (screen?.turnedAway.splice(0) ?? []).map((address) => address.slice(0, 400));
    return (
      (done.length ? `\n[Downloaded into your box: ${done.join(', ')}]` : '') +
      (led.length ? `\n[This page leads on to ${led.join(' and ')}, which is not on your list of sites, so it was not opened. If the job needs it, navigate there yourself and the user will be asked.]` : '')
    );
  }

  // ----------------------------------------------------------------- search

  /**
   * Searches in a browser window nobody sees, in a session of its own: no bot's logins go along, and a
   * search leaves no trace in any bot's browser.
   */
  async search(query: string): Promise<{ title: string; url: string; snippet: string }[] | 'blocked'> {
    const view = this.searchView();
    let blocked = false;
    for (const engine of ['https://www.bing.com/search?q=', 'https://search.brave.com/search?q=']) {
      await view.webContents.loadURL(engine + encodeURIComponent(query)).catch((error: unknown) => log('warn', 'search.load', { error: String(error) }));
      for (let tries = 0; tries < 12; tries++) {
        const found = await inPage(view.webContents, readResults).catch(() => ({ hits: [], blocked: false }));
        if (found.hits.length) return found.hits;
        if (found.blocked) {
          blocked = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
    }
    return blocked ? 'blocked' : [];
  }

  private searchView(): WebContentsView {
    if (this.searcher) clearTimeout(this.searcher.idle);
    const view =
      this.searcher?.view ??
      new WebContentsView({ webPreferences: { session: session.fromPartition('halo-search'), sandbox: true, contextIsolation: true, disableDialogs: true, backgroundThrottling: false } });
    if (!this.searcher) {
      view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      this.place(view, false);
      view.setBounds(OFFSCREEN);
    }
    this.searcher = { view, idle: setTimeout(() => this.closeSearch(), 3 * 60_000) };
    return view;
  }

  private closeSearch() {
    if (!this.searcher) return;
    clearTimeout(this.searcher.idle);
    this.remove(this.searcher.view);
    this.searcher = null;
  }

  async screenshot(agentId: string): Promise<string> {
    const { data } = (await this.send(this.screen(agentId).view.webContents, 'Page.captureScreenshot', { format: 'png' })) as { data: string };
    return putInBox(this.boxDirFor(agentId), join('screenshots', `screen-${Date.now()}.png`), Buffer.from(data, 'base64'));
  }

  /** Boots the screen on first ask, so the details pane shows a live picture instead of a blank box. */
  async thumbnail(agentId: string): Promise<string | null> {
    await this.ensure(agentId);
    const s = this.screens.get(agentId);
    if (!s) return null;
    const image = await s.view.webContents.capturePage();
    if (image.isEmpty()) return null;
    return image.resize({ width: 480 }).toDataURL();
  }

  /**
   * Everything this bot had in the browser, gone with the bot.
   *
   * Deleting a bot already removes its box, its transcript and its memory. Leaving its logins behind
   * in a session store is the failure the per-bot partition exists to prevent, one step later:
   * a deleted bot's cookies would otherwise sit on disk until the profile is wiped by hand.
   */
  async forget(agentId: string): Promise<void> {
    const screen = this.screens.get(agentId);
    if (screen) {
      this.screens.delete(agentId);
      try {
        this.remove(screen.view);
      } catch {
        /* already gone */
      }
    }
    this.looked.delete(agentId);
    this.control.delete(agentId);
    if (this.resumeState?.agentId === agentId) this.resumeState = null;
    if (this.visibleAgentId === agentId) this.visibleAgentId = null;
    if (this.previewAgentId === agentId) {
      this.previewAgentId = null;
      this.previewBounds = null;
    }
    try {
      await session.fromPartition(partitionFor(agentId)).clearStorageData();
    } catch {
      /* a partition that was never opened has nothing to clear */
    }
  }

  dispose() {
    this.closeSearch();
    for (const [, s] of this.screens) {
      this.remove(s.view);
    }
    this.screens.clear();
    if (this.backstageWindow && !this.backstageWindow.isDestroyed()) this.backstageWindow.destroy();
  }
}
