// Reading a model's last words: an answer to pass on, a promise to act on, or an echo to leave out.

const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [];
const numbers = (text: string) => text.match(/\d+/g) ?? [];

/** How much of `text` the user has already been told, 0 to 1. */
export function alreadySaid(text: string, sent: Iterable<string>): number {
  const said = [...sent];
  const own = words(text);
  // "42" and "No" have no long words in them, and are the whole answer.
  if (own.length === 0) return said.some((s) => s.includes(text.trim())) ? 1 : 0;
  const before = new Set(said.flatMap(numbers));
  if (numbers(text).some((n) => !before.has(n))) return 0;
  const told = new Set(said.flatMap(words));
  return own.filter((w) => told.has(w)).length / own.length;
}

const CLOSER =
  /^\W*(?:all )?(?:done|sent|delivered|finished|completed?|task completed?|message (?:sent|delivered)|готово|надіслано|виконано|зроблено|отправлено)(?:[^\p{L}\p{N}][^\p{N}]{0,80})?$/iu;

/**
 * Whether the text a turn ends on only repeats what was already sent.
 *
 * After reporting through SendMessage a model often adds a line nobody needs: "Done, I have sent the
 * results." Saying it twice is an annoyance; leaving out the one line with the answer is the failure
 * that made people think the bot had done nothing. So only an echo is dropped, never something new.
 */
export function isEcho(text: string, sent: Iterable<string>): boolean {
  const told = [...sent];
  if (told.length === 0) return false;
  return CLOSER.test(text.trim()) || alreadySaid(text, told) >= 0.7;
}

/** A routine or a wake-up with nothing to tell ends on one of these, and nobody is disturbed. */
export function isNothingNew(text: string): boolean {
  return /^\W*(?:nothing(?: new| changed| to report)?|no (?:new )?(?:changes?|updates?|news)|no reply(?: needed)?|silent|нічого нового|без змін|ничего нового|без изменений)\W*$/iu.test(text.trim());
}

const SAYS_FUTURE = /(?<![\p{L}])(?:i(?:'|’)?ll|i will|i(?:'|’)?m going to|i am going to|let me|let(?:'|’)?s|зараз|спершу|спочатку|сейчас|сначала)(?![\p{L}])/iu;
const SAYS_ACT =
  /(?<![\p{L}])(?:start|begin|check|look|open|read|search|find|create|write|run|fetch|get|take|analy[sz]e|compare|gather|download|visit|перевірю|відкрию|зроблю|подивлюся|погляну|почну|пошукаю|знайду|створю|прочитаю|напишу|запущу|порівняю|зберу|проверю|открою|сделаю|посмотрю|начну|найду|создам|сравню|соберу)(?![\p{L}])/iu;

/**
 * Whether the text says what the bot is about to do instead of doing it.
 *
 * "Let me check the page." with no tool call is how small models stop short: the sentence is the whole
 * turn. It only counts when it is short and asks nothing.
 */
export function isPromise(text: string): boolean {
  const line = text.trim();
  return line.length > 0 && line.length < 400 && !line.endsWith('?') && SAYS_FUTURE.test(line) && SAYS_ACT.test(line);
}

/** Whether a bot asked to check its own work found nothing to change. Anything longer is an answer. */
export function isAllWell(text: string): boolean {
  return /^\W*(?:ok(?:ay)?|all (?:good|well|done)|yes|correct|гаразд|все (?:гаразд|добре|вірно|правильно)|так)\W*$/iu.test(text.trim());
}
