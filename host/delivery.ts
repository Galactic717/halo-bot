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
  // Letters of any alphabet count as letters: "Не так" is not "Так".
  return /^[^\p{L}\p{N}]*(?:ok(?:ay)?|all (?:good|well|done)|yes|correct|гаразд|все (?:гаразд|добре|вірно|правильно)|так)[^\p{L}\p{N}]*$/iu.test(text.trim());
}

/**
 * Whether the words ask for something to be made or changed, as opposed to found out. A guess, and one that
 * errs to "no": what depends on it is whether a bot may still act while it goes over its answer.
 */
export function asksForWork(request: string): boolean {
  return WORK_ENGLISH.test(request) || WORK_SLAVIC.test(request);
}

/**
 * Whether the words give the bot a job: something to make or change, or something to work out of a text or of
 * numbers. Wider than `asksForWork`, which decides what a bot may touch; this decides whether a skill is worth looking for.
 */
export function isJob(request: string): boolean {
  return asksForWork(request) || WORK_OUT.test(request);
}

const WORK_OUT =
  /(?<!\p{L})(?:summari[sz]e|sum up|count|calculate|compute|add up|analy[sz]e|extract|compare|query|порахуй|підрахуй|обчисли|підсумуй|узагальни|проаналізуй|порівняй|витягни|вичитай|посчитай|подсчитай|вычисли|подытожь|обобщи|проанализируй|сравни|извлеки)(?:те)?(?!\p{L})/iu;

// In English the same word is a thing as well ("what happened to the build"), so it counts where an order
// is given: at the start of a clause, after "and", "please", "you".
const WORK_ENGLISH =
  /(?:^|[.!?;:,)\n]\s*|\b(?:and|then|please|also|now|just|you|first|next|finally|me|want to|need to|have to)\s+)(?:write|save|create|make|build|generate|prepare|draft|compose|rename|move|copy|delete|remove|clean|fix|change|edit|update|add|append|insert|replace|sort|organi[sz]e|convert|merge|split|translate|fill|put|send|post|publish|install|run|set|schedule|remind|download|upload)\b/i;
const WORK_SLAVIC = new RegExp(
  `(?<!\\p{L})(?:${[
    'напиши|запиши|допиши|перепиши|збережи|створи|зроби|підготуй|склади|перейменуй|перемісти|скопіюй|видали|прибери|виправ|зміни|онови|додай|постав|відсортуй|впорядкуй|перетвори|конвертуй|обʼєднай|об.єднай|заповни|заміни|переклади|надішли|відправ|запусти|встанови|згенеруй|нагадай|поклади',
    'сохрани|создай|сделай|подготовь|составь|переименуй|перемести|скопируй|удали|убери|исправь|измени|обнови|добавь|поставь|отсортируй|преобразуй|объедини|заполни|замени|переведи|отправь|установи|напомни|положи',
  ].join('|')})(?:те|ть)?(?!\\p{L})`,
  'iu',
);

const ABOUT_IT = /(?<!\p{L})(?:match|hold|correct|accurate|complete|fine|good|in order|as (?:asked|requested)|збіга|відповіда|правильн|вірн|добре|гаразд|готов|виконан)/iu;
const HOWEVER = /(?<!\p{L})(?:not|no|wrong|missing|but|except|however|не|ні|але|крім|бракує|помилк\p{L}*)(?!\p{L})|n['’]t(?!\p{L})/iu;

/**
 * "Yes, everything matches what was asked", said about an answer instead of the answer itself. A short
 * answer is not one: "$42.50" may be exactly what the long one should have been.
 */
export function isRemark(text: string, answer: string): boolean {
  if (isAllWell(text)) return true;
  return text.length < answer.length / 2 && !/\p{N}/u.test(text) && ABOUT_IT.test(text) && !HOWEVER.test(text);
}
