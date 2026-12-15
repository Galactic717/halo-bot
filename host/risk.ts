// Which plugin calls only look and which ones act; which button on a page is the one that commits.
// Both lists err on the side of asking: an unknown plugin tool is treated as one that changes things.

/** What an MCP server says about its own tool. Hints, never proof — but the user chose the server. */
export interface ToolHints {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
}

const LOOKS = new Set([
  'get', 'list', 'search', 'find', 'read', 'fetch', 'query', 'describe', 'view', 'show', 'lookup', 'count', 'browse', 'check', 'inspect',
  'resolve', 'retrieve', 'scrape', 'crawl', 'map', 'extract', 'summarize', 'status', 'explain', 'validate', 'directory', 'tree', 'whoami',
]);
const ACTS = new Set([
  'send', 'create', 'add', 'insert', 'update', 'edit', 'write', 'set', 'put', 'patch', 'delete', 'remove', 'drop', 'move', 'rename', 'post',
  'publish', 'reply', 'forward', 'comment', 'invite', 'share', 'merge', 'push', 'commit', 'close', 'archive', 'trash', 'cancel', 'pay',
  'transfer', 'buy', 'order', 'book', 'run', 'execute', 'exec', 'start', 'stop', 'kill', 'deploy', 'upload', 'import', 'install', 'click',
  'type', 'fill', 'navigate', 'press', 'evaluate', 'trigger', 'approve', 'revoke', 'grant', 'enable', 'disable', 'mark', 'label',
]);

/** `getUserByName`, `send-email` and `repo.create_issue` as lower-case words. */
function wordsOf(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** True when a plugin's tool only looks something up. The server's own word first, then the name. */
export function pluginOnlyReads(toolName: string, hints: ToolHints = {}): boolean {
  if (hints.destructiveHint === true || hints.readOnlyHint === false) return false;
  const words = wordsOf(toolName);
  if (words.some((w) => ACTS.has(w))) return false;
  return hints.readOnlyHint === true || words.some((w) => LOOKS.has(w));
}

/** What a page control is, as read off the page just before the bot acts on it. */
export interface PageControl {
  role: string;
  name: string;
  /** The control is a search box, or sits in a search form: pressing Enter there only searches. */
  search?: boolean;
  /** The button that submits the form this control is in. */
  submits?: string;
  /** A multi-line or rich text field, where Enter is how most chats send. */
  composer?: boolean;
}

// Word edges by hand: \b knows nothing about Cyrillic.
const edge = (body: string) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${body})(?![\\p{L}\\p{N}])`, 'iu');

/** The ones that mean it wherever they are, a link included. */
const COMMITS_ANYWHERE = edge(
  [
    'buy(?: it)?(?: now)?', 'pay(?: now| with .{1,20}| .{0,3}\\d.{0,12})?', 'purchase', 'check ?out', '(?:place|submit|complete|confirm)(?: your| my)? order', 'order now',
    'donate', 'transfer', 'withdraw', 'send money', 'delete(?: .{0,30})?', 'unsubscribe', '(?:cancel|close|deactivate)(?: my| your)? (?:subscription|account|order|plan|booking|reservation)',
    'купити', 'придбати', 'оплатити(?: .{0,20})?', 'сплатити(?: .{0,20})?', 'оформити замовлення', 'замовити', 'підтвердити замовлення', 'переказати', 'видалити(?: .{0,30})?', 'відписатися',
    'купить', 'оплатить(?: .{0,20})?', 'оформить заказ', 'заказать', 'перевести', 'удалить(?: .{0,30})?', 'отписаться',
  ].join('|'),
);

/** The ones that mean it on a button. On a link the same word is usually just navigation. */
const COMMITS_ON_BUTTON = edge(
  [
    'send(?: .{0,20})?', 'submit(?: .{0,20})?', 'publish(?: .{0,20})?', 'post(?: now| it| comment| reply)?', 'tweet', 'reply(?: all)?', 'comment', 'share(?: now)?', 'remove(?: .{0,30})?', 'erase(?: .{0,20})?',
    'confirm(?: .{0,30})?', 'approve', 'authori[sz]e(?: .{0,20})?', 'sign(?! ?(?:in|out))(?: .{0,20})?', '(?:i )?(?:accept|agree)(?: .{0,30})?', 'book(?: now| it)?', 'reserve(?: .{0,20})?', 'apply now', 'register', 'create account',
    'subscribe', 'start (?:free )?trial', 'invite(?: .{0,20})?',
    'надіслати(?: .{0,20})?', 'відправити(?: .{0,20})?', 'опублікувати', 'відповісти', 'підтвердити(?: .{0,20})?', 'підписати(?: .{0,20})?', 'погоджуюс[ья]', 'прийняти(?: .{0,20})?', 'забронювати', 'зареєструватися', 'вилучити(?: .{0,20})?',
    'отправить(?: .{0,20})?', 'опубликовать', 'ответить', 'подтвердить(?: .{0,20})?', 'подписать(?: .{0,20})?', 'принять(?: .{0,20})?', 'согласен', 'забронировать', 'зарегистрироваться',
  ].join('|'),
);

const PRESSES_BUTTON = /^(?:button|menuitem|switch)\b/;

/** Whether pressing a control with this name sends, buys, deletes, signs or agrees to something. */
export function nameCommits(role: string, name: string): boolean {
  const label = name.replace(/\s+/g, ' ').trim();
  // A paragraph is not a button label; long clickable cards mention all of these words.
  if (!label || label.length > 60) return false;
  if (COMMITS_ANYWHERE.test(label)) return true;
  return !role.startsWith('link') && (PRESSES_BUTTON.test(role) || role === '' || role === 'generic') && COMMITS_ON_BUTTON.test(label);
}

/** Whether this browser action is the one that cannot be taken back. */
export function browserCommits(action: string, key: string, control: PageControl | undefined): boolean {
  if (!control) return false;
  // A frame of another site keeps its inside to itself, and that is where card forms live.
  if (control.role === 'frame') return true;
  if (action === 'click') return nameCommits(control.role, control.name);
  // Ctrl+Enter is how half the composers on the web send.
  if (action === 'press' && /(?:^|\+)(?:enter|return|space| )$/i.test(key)) {
    if (PRESSES_BUTTON.test(control.role) || control.role.startsWith('link')) return nameCommits(control.role, control.name);
    if (control.search) return false;
    return control.composer === true || nameCommits('button', control.submits ?? '');
  }
  return false;
}
