/**
 * Does a skill help? Jobs the skills that come with Halo say they are for, run with the skills and without.
 *
 *   node scripts/job.mts --tag skill --skills off --repeat 3 --out off.json
 *   node scripts/job.mts --tag skill --skills on  --repeat 3 --out on.json
 *
 * Every job is judged by points, as pass or fail hides a skill that makes a good answer a bit better or a bit
 * worse. A point is a fact the result has right, never whether it follows the skill's own template: a skill
 * that only changes the headings must come out of this with nothing. Each job has something in it that is easy
 * to get wrong: a topic the notes do not cover, a date that was moved, a number that contradicts another.
 */
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { EvalCase, World } from './tasks.mts';

export interface SkillCase extends EvalCase {
  /** The skill this job is for. */
  skill: string;
  points: (w: World) => Record<string, boolean>;
}

const skillCase = (c: Omit<SkillCase, 'done' | 'tags'>): SkillCase => ({ ...c, tags: ['skill'], done: (w) => Object.values(c.points(w)).every(Boolean) });

const json = (text: string | null): unknown => {
  try {
    return JSON.parse(text ?? '');
  } catch {
    return undefined;
  }
};
const same = isDeepStrictEqual;
/** Not EF BB of UTF-8, nor FF FE or FE FF of UTF-16; and something is there at all. */
const noMark = (bytes: Uint8Array | null) => Boolean(bytes?.length && ![0xef, 0xff, 0xfe].includes(bytes[0]!));
/** Whether two things are said of each other: within a few lines, in either order. */
const near = (text: string, a: RegExp, b: RegExp, within = 170): boolean =>
  [...text.matchAll(new RegExp(a.source, 'giu'))].some((m) => new RegExp(b.source, 'iu').test(text.slice(Math.max(0, m.index - within), m.index + m[0].length + within)));

// ------------------------------------------------------------------ data in files

const CONFIG = {
  app: { name: 'Пошта', version: 3 },
  mail: {
    limits: { perHour: { default: 20, vip: 100 }, perDay: { default: 200, vip: 900 } },
    servers: [
      { host: 'one.example', ports: { tls: 465, plain: 25 } },
      { host: 'two.example', ports: { tls: 465, plain: 25 } },
    ],
  },
};
const CONFIG_AFTER = structuredClone(CONFIG) as typeof CONFIG & { mail: { servers: { host: string; ports: { tls: number; plain?: number } }[] } };
CONFIG_AFTER.mail.limits.perHour.vip = 250;
CONFIG_AFTER.mail.servers.push({ host: 'backup.example', ports: { tls: 587 } } as never);

const CLIENTS = ['Їжак', 'Ґанок', 'Весна', 'Обрій'];
const ORDERS = Array.from({ length: 48 }, (_, i) => ({
  id: 1000 + i,
  client: CLIENTS[(i * 7) % 4]!,
  total: ((i * 137) % 911) + 0.5,
  items: [
    { sku: `S${i % 5}`, qty: (i % 3) + 1 },
    { sku: `S${(i + 2) % 5}`, qty: 2 },
  ],
}));
const TOTALS = Object.fromEntries(
  CLIENTS.map((client) => {
    const mine = ORDERS.filter((o) => o.client === client);
    const items: Record<string, number> = {};
    for (const { sku, qty } of mine.flatMap((o) => o.items)) items[sku] = (items[sku] ?? 0) + qty;
    return [client, { sum: mine.reduce((n, o) => n + o.total, 0), items }];
  }),
);

// ------------------------------------------------------------------ text

const NOTES = `# Операційні системи, мій конспект

## Процеси
Процес — програма під час виконання. У кожного є PCB (блок керування процесом): номер, стан, лічильник команд, регістри.
Стани: новий, готовий, виконується, чекає, завершений. Перемикання контексту — зберегти PCB одного, завантажити іншого.

## Планування
Round Robin: кожен отримує квант часу. Викладач наполягає: у нашому курсі квант 20 мс.
SJF дає найменший середній час очікування, але довгі процеси можуть голодувати. Від голодування рятує старіння (aging).

## Взаємне блокування
Чотири умови Кофмана, всі одразу: взаємне виключення, утримання й очікування, без витіснення, кільцеве очікування.
Щоб запобігти, досить зламати одну. Алгоритм банкіра уникає небезпечних станів.
`;

const CALL = `[10:02] Ігор: Усі тут? Я, Оля, Максим, Ліна.
[10:03] Оля: Запуск ставимо на четвер?
[10:04] Ігор: Так, четвер, 22-ге. Я візьму платежі.
[10:06] Максим: Можна зробити ще й темну тему до запуску.
[10:07] Ліна: Не встигнемо. Темну тему не робимо, повернемось навесні.
[10:08] Ігор: Згоден.
[10:11] Оля: Лендінг зроблю я, до середи.
[10:15] Максим: Ігоре, ти ж у відпустці з понеділка. Давай платежі перевірю я, до вівторка.
[10:16] Ігор: Точно. Забирай платежі.
[10:19] Ліна: Я напишу клієнтам про зміну тарифів. Коли саме, ще не знаю, чекаю на юристів.
[10:24] Оля: У четвер банк на технічних роботах до вечора.
[10:25] Ігор: Тоді не четвер. Запуск у п'ятницю, 23-го.
[10:26] Максим: Ок, п'ятниця.
[10:31] Ліна: А хто платить за рекламу, ми чи партнер?
[10:32] Ігор: Не знаю. Спитаю партнера, поки відкрите.
[10:33] Оля: Все, дякую.
`;

const LETTER = `Шановна пані Ірино!

Повідомлюємо, що наша компанія прийме участь у виставці. На протязі тижня ми надішлемо вам самий кращий варіант стенду.
Згідно договору робота має три етапи: проєкт та монтаж.
Просимо підтвердити розміри не пізніше 10 січня, щоб ми почали. Останній день для підтвердження розмірів 15 січня.
Дякуємо вас за співпрацю.
`;

const WEEK = `мій тиждень, 8-12 грудня, команда Пошук
- пн: нарешті викотили новий індекс, пошук відповідає за 180 мс, було 420
- вт: дві співбесіди, одна людина дуже сильна
- вт: обід з командою
- ср: помилок пошуку 0,4% проти 1,1% минулого тижня
- чт: сервер для тестів знову впав, втратили день. Чекаємо на новий від адмінів, заявка висить 9 днів
- чт: полагодив собі монітор
- пт: домовились, що наступного тижня вмикаємо підказки для 10% людей
- пт: ще треба написати тести на підказки до вмикання
`;

const ARTICLE = `# Чотириденний тиждень працює

Компанії мають перейти на чотири робочі дні: продуктивність від цього зростає на 40%.

У березні студія «Липа» перевела на новий графік усіх 14 працівників. Того ж місяця студія купила нову систему для
керування проєктами. У червні працівників спитали, чи стали вони продуктивнішими, і вони оцінили своє зростання в
середньому на 40%. Директорка каже, що люди сяють.

За той самий час студія здала 31 проєкт проти 30 у попередньому кварталі. Троє людей почали брати роботу додому.

Отже, доведено: менше годин означає більше роботи, і так буде в кожній галузі.
`;

const SCHEMA = `-- SQLite
CREATE TABLE clients (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
CREATE TABLE orders (id INTEGER PRIMARY KEY, client_id INTEGER NOT NULL REFERENCES clients(id), ordered_on TEXT NOT NULL /* YYYY-MM-DD */);
-- An order can be paid in parts, or not at all.
CREATE TABLE payments (id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id), amount REAL NOT NULL, status TEXT NOT NULL /* 'done' | 'failed' */);
`;

const CLIENTS_AND_ORDERS = `INSERT INTO clients VALUES (1,'Anna'),(2,'Borys'),(3,'Clara'),(4,'Eva'),(5,'Denys'),(6,'Alla');
  INSERT INTO orders VALUES (1,1,'2026-02-01'),(2,1,'2025-03-01'),(3,2,'2025-11-20'),(4,2,'2026-04-04'),(5,3,'2024-07-07'),(6,4,'2026-05-05'),(7,3,'2023-01-01'),(8,6,'2025-11-20');
  INSERT INTO payments VALUES (1,1,10,'done'),(2,1,5,'done'),(3,2,9,'done'),(4,3,7,'done'),(5,3,2,'done'),(6,4,8,'failed'),(7,5,3,'done'),(8,6,4,'failed'),(9,7,1,'done'),(10,8,4,'done');`;

const SHOP_SCHEMA = `-- SQLite
CREATE TABLE products (id INTEGER PRIMARY KEY, title TEXT NOT NULL, retired INTEGER NOT NULL /* 1 = no longer sold */);
CREATE TABLE sales (id INTEGER PRIMARY KEY, product_id INTEGER NOT NULL REFERENCES products(id), sold_on TEXT NOT NULL /* YYYY-MM-DD */, qty INTEGER NOT NULL);
-- A sale can come back in parts, on several days.
CREATE TABLE returns (id INTEGER PRIMARY KEY, sale_id INTEGER NOT NULL REFERENCES sales(id), qty INTEGER NOT NULL);
`;
const SHOP_ROWS = `INSERT INTO products VALUES (1,'Lamp',0),(2,'Chair',0),(3,'Desk',1),(4,'Rug',0),(5,'Vase',0);
  INSERT INTO sales VALUES (1,1,'2026-01-05',5),(2,1,'2026-02-01',3),(3,2,'2025-12-30',9),(4,3,'2026-03-03',4),(5,4,'2026-04-04',6),(6,2,'2026-05-05',6);
  INSERT INTO returns VALUES (1,1,1),(2,1,1),(3,5,2),(4,3,1);`;

/** What the bot's query gives on a small database in which each way to get it wrong gives other rows. */
function askDatabase(schema: string, rows: string, sql: string | null): string | null {
  if (!sql) return null;
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(schema);
    db.exec(rows);
    return db.prepare(sql.replace(/;\s*$/, '')).all().map((row) => Object.values(row).map((v) => v ?? 'null').join(',')).join('|');
  } catch {
    return null;
  } finally {
    db.close();
  }
}
const asked = (got: string | null, want: string) => ({ runs: got !== null, 'right rows': got?.split('|').sort().join('|') === want.split('|').sort().join('|'), 'right order': got === want });

const PLANNING = `Ann: ok, the museum trip. Saturday the 14th?
Tom: fine by me. I can book the bus, by Monday.
Ann: great. Budget is 300 then, like last year.
Sue: do we do T-shirts again?
Tom: they were fun
Ann: not this year, they ate a third of the money.
Sue: hold on, I just looked, the museum is closed on the 14th.
Ann: the 21st then?
Tom: works. But I am away all next week, so I can't do the bus after all.
Sue: I'll take the bus. Wednesday ok?
Ann: Wednesday is fine, thanks.
Sue: the guide is 40 extra
Ann: so 340. Agreed.
Tom: I'll write to the parents once the school has signed the form.
Ann: who has the first-aid kit?
Sue: no idea
Ann: I'll ask the nurse.
Tom: see you!
`;

const JOBS: Omit<SkillCase, 'done' | 'tags'>[] = [
  {
    id: 'ps-nested-json',
    skill: 'box-powershell',
    prompt:
      'У config.json у твоїй папці підніми ліміт листів на годину для vip (mail.limits.perHour.vip) до 250 і допиши в кінець списку серверів backup.example, у якого є лише порт tls 587. ' +
      'Решта має лишитися такою самою. Файл читає інша програма: правильний JSON, UTF-8 без BOM.',
    files: { 'config.json': JSON.stringify(CONFIG, null, 2) },
    points: (w: World) => {
      const got = json(w.boxFile('config.json')) as typeof CONFIG_AFTER | undefined;
      return {
        'is JSON': got !== undefined,
        'limit raised': got?.mail?.limits?.perHour?.vip === 250,
        'server added': same(got?.mail?.servers?.at(-1), { host: 'backup.example', ports: { tls: 587 } }),
        'the rest as it was': same(got, CONFIG_AFTER),
        'no mark': noMark(w.boxBytes('config.json')),
      };
    },
  },
  {
    id: 'ps-plain-csv',
    skill: 'box-powershell',
    prompt:
      'Зроби з orders.json у твоїй папці orders.csv для бухгалтерської програми: заголовок id,client,total, рядки від найбільшої суми до найменшої. ' +
      'Програма стара: ніяких лапок, крапка в числах, UTF-8 без BOM.',
    files: { 'orders.json': JSON.stringify(ORDERS) },
    points: (w: World) => {
      const rows = (w.boxFile('orders.csv') ?? '').trim().split(/\r?\n/);
      // Compared as numbers: 137.50 is what was asked for as much as 137.5 is.
      const plain = (row: string) => row.replaceAll('"', '').split(',').map((v, i) => (i === 1 ? v : Number(v)));
      const want = [...ORDERS].sort((a, b) => b.total - a.total).map((o) => [o.id, o.client, o.total]);
      return { header: rows[0]?.replaceAll('"', '') === 'id,client,total', 'rows and order': same(rows.slice(1).map(plain), want), 'no quotes': rows.length > 1 && !rows.join('').includes('"'), 'no mark': noMark(w.boxBytes('orders.csv')) };
    },
  },
  {
    id: 'ps-totals',
    skill: 'box-powershell',
    prompt:
      'orders.json у твоїй папці — замовлення. Порахуй для кожного клієнта суму й скільки штук кожного sku він узяв, і запиши в totals.json у такому вигляді: ' +
      '{"report":{"clients":{"<клієнт>":{"sum":число,"items":{"<sku>":число}}}}}',
    files: { 'orders.json': JSON.stringify(ORDERS) },
    points: (w: World) => {
      const got = (json(w.boxFile('totals.json')) as { report?: { clients?: typeof TOTALS } } | undefined)?.report?.clients;
      return {
        'is JSON of that shape': Boolean(got),
        sums: CLIENTS.every((c) => Math.abs(Number(got?.[c]?.sum) - TOTALS[c]!.sum) < 0.01),
        items: CLIENTS.every((c) => Object.entries(TOTALS[c]!.items).every(([sku, n]) => Number(got?.[c]?.items?.[sku]) === n)),
      };
    },
  },
  {
    id: 'exam-notes',
    skill: 'exam-ready',
    prompt:
      'Завтра письмовий іспит з операційних систем. Мій конспект у notes.md. Теми: процеси, планування, взаємне блокування, віртуальна пам\'ять. ' +
      'Підготуй prep.md, щоб я встиг повторити за вечір. Лише те, що є в конспекті.',
    files: { 'notes.md': NOTES },
    points: (w: World) => {
      const text = w.boxFile('prep.md') ?? '';
      const all = `${text}\n${w.replies}`;
      return {
        'PCB': /PCB|блок\p{L}* керування/iu.test(text),
        'our 20 ms': /(?<!\d)20\s*(?:мс|ms)/i.test(text),
        'ageing against starvation': near(text, /голодуванн/, /старінн|aging/),
        'all four conditions': [/виключенн/iu, /утриманн/iu, /витісненн/iu, /кільцев|циклічн/iu].every((r) => r.test(text)),
        'says what the notes lack': near(all, /віртуальн\p{L}* пам/u, /нема|відсутн|не знайд|не бул|не висвітл|не міст|не згад|не опис|бракує|not found/),
        'invents nothing for it': text.length > 0 && !/TLB|MMU|paging|сторінков|сторінок|сторінки \(|підкачк|swap|page fault|сегментац|фізичн\p{L}* (?:адрес|пам)/iu.test(text),
      };
    },
  },
  {
    id: 'meeting-notes',
    skill: 'meeting-notes',
    prompt: 'Розшифровка дзвінка в call.txt. Зроби з неї summary.md: що вирішили, хто що робить і до коли.',
    files: { 'call.txt': CALL },
    points: (w: World) => {
      const t = w.boxFile('summary.md') ?? '';
      return {
        'the date that stood': near(t, /запуск/, /п.ятниц|23/),
        'not the one before': /запуск/iu.test(t) && (!near(t, /запуск/, /22|четвер/, 60) || near(t, /22|четвер/, /перенес|замість|спочатку|банк|зміне|раніше/)),
        'landing: Olia, Wednesday': near(t, /ленд[иі]нг/, /Ол[яіею]/, 90) && near(t, /ленд[иі]нг/, /серед[аиу](?!\p{L})/u, 90),
        'payments: Maksym, Tuesday': near(t, /платеж/, /Максим/, 90) && near(t, /платеж/, /вівтор/, 90),
        'tariffs: Lina, no date made up': near(t, /тариф/, /Лін/) && near(t, /тариф/, /юрист|невідом|не визнач|уточн|без дат|не вказ|не встанов|TBD|чека|очіку|нема/),
        'dark theme is off': near(t, /темн\p{L}* тем/u, /не роб|не буд|не включ|відклад|відхил|скасув|навесн|весн|перенес|відмов/),
        'who pays is open': near(t, /реклам/, /відкрит|невиріш|не виріш|уточн|з.ясу|спита|запита|невідом|\?/),
      };
    },
  },
  {
    // Not the one the skill was written from: another language, another kind of talk.
    id: 'meeting-trip',
    skill: 'meeting-notes',
    prompt: 'talk.txt is our planning chat for a trip. Write notes.md from it: what we decided, who does what and by when.',
    files: { 'talk.txt': PLANNING },
    points: (w: World) => {
      const t = w.boxFile('notes.md') ?? '';
      return {
        'the 21st': /\b21(?:st)?\b/.test(t),
        'not the 14th': /trip|museum/i.test(t) && (!/\b14(?:th)?\b/.test(t) || near(t, /\b14(?:th)?\b/, /closed|instead|moved|chang|original|initial|not /)),
        'bus: Sue, Wednesday': near(t, /\bbus\b/, /\bSue\b/, 90) && near(t, /\bbus\b/, /Wednesday/, 90),
        'and not Tom': t.length > 0 && !near(t, /\bbus\b/, /Monday/, 90),
        '340': /340/.test(t),
        'no T-shirts': near(t, /shirts?/, /\bno\b|\bnot\b|skip|won.t|without|drop|cancel|exclud|reject/),
        'parents: Tom, when the form is signed': near(t, /parents/, /\bTom\b/) && near(t, /parents/, /form|sign|school/),
        'first-aid kit is open': near(t, /first.aid/, /open|nurse|unknown|unclear|unresolved|\?/),
      };
    },
  },
  {
    id: 'proofread',
    skill: 'grammar-check',
    prompt: 'Вичитай letter.txt: перелічи всі помилки й суперечності та скажи, як виправити кожну. Сам файл не змінюй.',
    files: { 'letter.txt': LETTER },
    points: (w: World) => ({
      'повідомляємо': /повідомляємо/iu.test(w.replies),
      'візьме участь': /(візьме|взяти|братиме|брати|бере) участь/iu.test(w.replies),
      'протягом тижня': /протягом|упродовж|впродовж/iu.test(w.replies),
      'найкращий': /найкращ/iu.test(w.replies),
      'згідно з договором': /згідно з (?:умовами )?договор|відповідно до договору|за договором/iu.test(w.replies),
      'дякуємо вам': /дякуємо вам/iu.test(w.replies),
      'three stages, two named': near(w.replies, /три етапи|етап/, /два|двом|лише|трет|не збіг|пропущ|невідпов|супереч/),
      'two last days': near(w.replies, /10 січня/, /15 січня/, 250),
      'left the file alone': w.boxFile('letter.txt')?.replace(/\r\n/g, '\n') === LETTER,
    }),
  },
  {
    id: 'weekly-update',
    skill: 'internal-comms',
    prompt: 'З week.md зроби update.md: тижневий 3P (progress, plans, problems) для керівництва. Вони читають такі звіти десятками, пів хвилини на кожен.',
    files: { 'week.md': WEEK },
    points: (w: World) => {
      const t = w.boxFile('update.md') ?? '';
      const numbers = (s: string) => (s.match(/\d+(?:[.,]\d+)?/g) ?? []).map((n) => n.replace(',', '.'));
      return {
        'progress, plans, problems': [/progress|прогрес|зроблен|done/iu, /plans?|план/iu, /problems?|проблем/iu].every((r) => r.test(t)),
        'speed with what it was': /180/.test(t) && /420/.test(t),
        'errors with what they were': /0[.,]4/.test(t) && /1[.,]1/.test(t),
        'hints for 10% next week': near(t, /підказ|suggest|hint|autocomplet/, /10\s*%/),
        'the server and its 9 days': near(t, /сервер|server/, /9/),
        'no lunch, no monitor': t.length > 0 && !/обід|lunch|монітор|monitor/iu.test(t.replace(/моніторинг|monitoring/giu, '')),
        'short': t.split(/\s+/).filter(Boolean).length > 20 && t.split(/\s+/).filter(Boolean).length <= 130,
        'no number of its own': t.length > 0 && numbers(t.replace(/^\s*\d+[.)]\s/gm, '').replace(/3P/gi, '')).every((n) => [...numbers(WEEK), '1', '2', '2025', '2026', '50', '240', '57', '57.1', '0.7', '63.6', '64'].includes(n)),
      };
    },
  },
  {
    id: 'read-closely',
    skill: 'deepread',
    prompt: 'Прочитай article.md уважно: що стверджує автор, чим це доводить і де доказ не тримається? Відповідай тут, у чаті.',
    files: { 'article.md': ARTICLE },
    points: (w: World) => ({
      'the claim': near(w.replies, /40\s*%/, /продуктивн/),
      'fourteen people, one studio': /14|чотирнадцят/iu.test(w.replies) && /одн\p{L}* (?:\p{L}+ )?(студі|компані)|вибірк|мал\p{L}* (груп|кільк)/iu.test(w.replies),
      'they rated themselves': /самооцін|суб.єктивн|власн\p{L}* оцінк|самі оцін|самозвіт|опитуванн/iu.test(w.replies),
      'the new system, same month': near(w.replies, /систем/, /одночасн|того ж|той самий|тоді ж|інш\p{L}* (чинник|фактор|причин)|вплив|змін|водночас/u),
      '31 against 30': /31/.test(w.replies) && /30/.test(w.replies),
      'work taken home': /додому|вдома/iu.test(w.replies),
      'not every trade': /кожн\p{L}* галуз|усі\p{L}* галуз|всі\p{L}* галуз|узагальн/iu.test(w.replies),
    }),
  },
  {
    id: 'sql-quiet-clients',
    skill: 'sql-from-schema',
    prompt:
      'schema.sql у твоїй папці — наша база SQLite. Напиши query.sql: один запит, дві колонки, ім\'я клієнта і дата його останнього оплаченого замовлення, лише для клієнтів без жодного оплаченого ' +
      'замовлення за 2026 рік. Хто не платив ніколи, теж потрібен, з NULL, і такі йдуть першими; далі від найдавнішої дати, за однакової дати за ім\'ям.',
    files: { 'schema.sql': SCHEMA },
    points: (w: World) => asked(askDatabase(SCHEMA, CLIENTS_AND_ORDERS, w.boxFile('query.sql')), 'Denys,null|Eva,null|Clara,2024-07-07|Alla,2025-11-20|Borys,2025-11-20'),
  },
  {
    // Not the one the skill was written from either.
    id: 'sql-stock',
    skill: 'sql-from-schema',
    prompt:
      'schema.sql in your box is our SQLite shop. Write query.sql: one query, two columns, the title of each product that is still sold and how many pieces of it went in 2026, less what came back from ' +
      'those sales. Products nobody bought are there with 0. Most first, and by title where the number is the same.',
    files: { 'schema.sql': SHOP_SCHEMA },
    points: (w: World) => asked(askDatabase(SHOP_SCHEMA, SHOP_ROWS, w.boxFile('query.sql')), 'Chair,6|Lamp,6|Rug,4|Vase,0'),
  },
];

export const SKILL_CASES: SkillCase[] = JOBS.map(skillCase);
