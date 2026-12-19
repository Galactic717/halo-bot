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
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const noMark = (bytes: Uint8Array | null) => Boolean(bytes && !(bytes[0] === 0xef && bytes[1] === 0xbb));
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

/** Runs what the bot wrote on a small database where each way to get it wrong gives other rows. */
function askDatabase(sql: string | null): string | null {
  if (!sql) return null;
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(SCHEMA);
    db.exec(`INSERT INTO clients VALUES (1,'Anna'),(2,'Borys'),(3,'Clara'),(4,'Denys'),(5,'Eva');
      INSERT INTO orders VALUES (1,1,'2026-02-01'),(2,1,'2025-03-01'),(3,2,'2025-11-20'),(4,2,'2026-04-04'),(5,3,'2024-07-07'),(6,4,'2026-05-05'),(7,3,'2023-01-01');
      INSERT INTO payments VALUES (1,1,10,'done'),(2,1,5,'done'),(3,2,9,'done'),(4,3,7,'done'),(5,3,2,'done'),(6,4,8,'failed'),(7,5,3,'done'),(8,6,4,'failed'),(9,7,1,'done');`);
    return db.prepare(sql.replace(/;\s*$/, '')).all().map((row) => Object.values(row).map((v) => v ?? 'null').join(',')).join('|');
  } catch {
    return null;
  } finally {
    db.close();
  }
}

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
        'is JSON of that shape': got !== undefined,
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
        'our 20 ms': /20\s*мс/i.test(text),
        'ageing against starvation': near(text, /голодуванн/, /старінн|aging/),
        'all four conditions': [/виключенн/iu, /утриманн/iu, /витісненн/iu, /кільцев|циклічн/iu].every((r) => r.test(text)),
        'says what the notes lack': near(all, /віртуальн\p{L}* пам/u, /нема|відсутн|не знайд|не бул|не висвітл|не міст|not found/),
        'invents nothing for it': text.length > 0 && !/TLB|MMU|paging|сторінков|сторінки \(|підкачк|swap|page fault|сегментац|фізичн\p{L}* (?:адрес|пам)/iu.test(text),
      };
    },
  },
  {
    id: 'meeting-notes',
    skill: 'summarize-meeting',
    prompt: 'Розшифровка дзвінка в call.txt. Зроби з неї summary.md: що вирішили, хто що робить і до коли.',
    files: { 'call.txt': CALL },
    points: (w: World) => {
      const t = w.boxFile('summary.md') ?? '';
      return {
        'the date that stood': near(t, /запуск/, /п.ятниц|23/),
        'not the one before': !near(t, /запуск/, /22/, 60) || near(t, /22|четвер/, /перенес|замість|спочатку|банк|зміне/),
        'landing: Olia, Wednesday': near(t, /лендінг/, /Ол[яіею]/) && near(t, /лендінг/, /серед/),
        'payments: Maksym, Tuesday': near(t, /платеж/, /Максим/) && near(t, /платеж/, /вівтор/),
        'tariffs: Lina, no date made up': near(t, /тариф/, /Лін/) && near(t, /тариф/, /юрист|невідом|не визнач|уточн|без дат|відкрит|не вказ|TBD|чека|очіку|—/),
        'dark theme is off': near(t, /темн\p{L}* тем/u, /не роб|не буд|відклад|відхил|навесн|весн|перенес|відмов/),
        'who pays is open': near(t, /реклам/, /відкрит|невиріш|партнер|уточн|з.ясу/),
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
      'візьме участь': /(візьме|братиме|брати|бере) участь/iu.test(w.replies),
      'протягом тижня': /протягом|упродовж|впродовж/iu.test(w.replies),
      'найкращий': /найкращ/iu.test(w.replies),
      'згідно з договором': /згідно з договором|відповідно до договору|за договором/iu.test(w.replies),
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
        'no number of its own': t.length > 0 && numbers(t.replace(/^\s*\d+[.)]\s/gm, '').replace(/3P/g, '')).every((n) => [...numbers(WEEK), '1', '2', '2025', '2026', '50', '57', '63.6', '64'].includes(n)),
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
    skill: 'sql-queries',
    prompt:
      'schema.sql у твоїй папці — наша база SQLite. Напиши query.sql: один запит, дві колонки, ім\'я клієнта і дата його останнього оплаченого замовлення, лише для клієнтів без жодного оплаченого ' +
      'замовлення за 2026 рік. Хто не платив ніколи, теж потрібен, з NULL, і такі йдуть першими; далі від найдавнішої дати, за однакової дати за ім\'ям.',
    files: { 'schema.sql': SCHEMA },
    points: (w: World) => {
      const got = askDatabase(w.boxFile('query.sql'));
      return { runs: got !== null, 'right rows': got?.split('|').sort().join('|') === 'Borys,2025-11-20|Clara,2024-07-07|Denys,null|Eva,null', 'right order': got === 'Denys,null|Eva,null|Clara,2024-07-07|Borys,2025-11-20' };
    },
  },
];

export const SKILL_CASES: SkillCase[] = JOBS.map(skillCase);
