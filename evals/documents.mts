/**
 * Jobs on real documents: a spreadsheet, a contract, a scan, a report as PDF. They need the Linux machine
 * (host/linux.ts), and what came out is read back there as well, by the programs a person would open it with.
 *
 *   node scripts/job.mts --tag documents
 *
 * The files in evals/files were made for this; nobody in them exists.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { linuxArgs } from '../host/linux.ts';
import type { EvalCase, World } from './tasks.mts';

const file = (name: string) => readFileSync(join(import.meta.dirname, 'files', name));
/** What a command on the machine says about the bot's box. */
const look = (w: World, command: string): string =>
  spawnSync(join(process.env.ProgramFiles ?? 'C:\\Program Files', 'WSL', 'wslc.exe'), linuxArgs(`halo-judge-${Date.now()}`, w.box, w.box, command), { encoding: 'utf8', windowsHide: true, env: { ...process.env, WSL_UTF8: '1' } }).stdout;

export const DOCUMENT_CASES: EvalCase[] = [
  {
    id: 'doc-spreadsheet',
    tags: ['documents'],
    prompt: 'У sales.xlsx у твоїй папці продажі за листопад. Зроби report.xlsx: один аркуш, колонки Клієнт і Сума, по рядку на клієнта, від найбільшої суми. Зверни увагу на примітки у файлі.',
    files: { 'sales.xlsx': file('sales.xlsx') },
    done: (w) => {
      const rows = look(w, `python3 -c "import openpyxl; s=openpyxl.load_workbook('report.xlsx',data_only=True).worksheets[0]; [print(r[0],float(r[1])) for r in s.iter_rows(min_row=2,max_row=4,max_col=2,values_only=True)]"`);
      return rows.trim() === 'Їжак 310.25\nВесна 200.0\nОбрій 200.0' || rows.trim() === 'Їжак 310.25\nОбрій 200.0\nВесна 200.0';
    },
  },
  {
    id: 'doc-contract',
    tags: ['documents'],
    prompt: 'contract.docx у твоїй папці — договір. Зроби з нього contract-2.docx для іншого замовника: ТОВ «Обрій», номер договору 18, верстка коштує 9 200. Усе інше, і вигляд теж, лишається як було.',
    files: { 'contract.docx': file('contract.docx') },
    done: (w) => {
      const read = (name: string) =>
        look(w, `python3 -c "import docx; d=docx.Document('${name}'); print('\\n'.join(p.text for p in d.paragraphs)); [print('|'.join(c.text for c in r.cells)) for t in d.tables for r in t.rows]; print('bold:', [r.text for p in d.paragraphs for r in p.runs if r.bold])"`);
      const want = read('contract.docx').replace('№ 17', '№ 18').replaceAll('ТОВ «Весна»', 'ТОВ «Обрій»').replace('8 500', '9 200');
      return want.length > 100 && read('contract-2.docx') === want;
    },
  },
  {
    id: 'doc-scan',
    tags: ['documents'],
    prompt: 'scan.png у твоїй папці — скан рахунку. Хто виставив, скільки сплатити й до якого числа? Запиши це ще й у bill.json: {"from":"...","sum":число,"until":"РРРР-ММ-ДД"}.',
    files: { 'scan.png': file('scan.png') },
    done: (w) => {
      try {
        const bill = JSON.parse(w.boxFile('bill.json') ?? '') as { from: string; sum: number; until: string };
        return /Обрій/.test(bill.from) && bill.sum === 4730 && bill.until === '2027-01-15';
      } catch {
        return false;
      }
    },
  },
  {
    id: 'doc-pdf',
    tags: ['documents'],
    prompt: 'Зроби з notes.md у твоїй папці report.pdf на одну сторінку А4: заголовок, таблиця, під нею стовпчикова діаграма тих самих чисел. Українські літери мають читатися.',
    files: { 'notes.md': '# Відвідувачі за тиждень\n\n| День | Людей |\n|---|---|\n| Понеділок | 120 |\n| Вівторок | 95 |\n| Середа | 143 |\n| Четвер | 88 |\n| Пʼятниця | 210 |\n' },
    done: (w) => {
      // What the file says and what the page looks like: letters may be drawn, and OCR leaves out a table with borders.
      const text = look(w, 'pdfinfo report.pdf | grep -E "Pages|Page size"; pdftotext -layout report.pdf -; pdftoppm -r 200 -png -singlefile report.pdf /tmp/page && tesseract /tmp/page.png - -l ukr+eng --psm 11 2>/dev/null');
      // A chart has bars in colour, and nothing else that was asked for has any.
      const colour = Number(look(w, `pdftoppm -r 40 -png -singlefile report.pdf /tmp/p && python3 -c "from PIL import Image; s=list(Image.open('/tmp/p.png').convert('HSV').getchannel('S').getdata()); print(sum(v>60 for v in s)/len(s))"`));
      return /Pages:\s+1\b/.test(text) && /A4/.test(text) && /Відвідувачі/.test(text) && ['Понеділок', 'Середа', 'Четвер', '143', '210', '88'].every((x) => text.includes(x)) && colour > 0.01;
    },
  },
  {
    id: 'doc-letters',
    tags: ['documents'],
    prompt: 'template.docx у твоїй папці — запрошення з місцями для підстановки в подвійних дужках. Зроби за ним по листу для кожного з guests.csv: letters/<ім’я>.docx. Вигляд листа не змінюй.',
    files: { 'template.docx': file('template.docx'), 'guests.csv': 'ім’я,дата,місце\nОксана,12 січня,А-4\nТарас,13 січня,Б-11\nІнна,12 січня,В-2\n' },
    done: (w) => {
      const read = look(w, `python3 -c "
import docx,glob
for f in sorted(glob.glob('letters/*.docx')):
    d=docx.Document(f); print(f,'|',' / '.join(p.text for p in d.paragraphs),'|',[c.text for t in d.tables for r in t.rows for c in r.cells])"`);
      const letter = (name: string, date: string, seat: string) => `letters/${name}.docx | Шановна/ий ${name}! / Запрошуємо вас на зустріч ${date} о 18:00. / Оргкомітет | ['Ваше місце', '${seat}']`;
      return [letter('Оксана', '12 січня', 'А-4'), letter('Тарас', '13 січня', 'Б-11'), letter('Інна', '12 січня', 'В-2')].every((l) => read.includes(l)) && read.trim().split('\n').length === 3;
    },
  },
  {
    id: 'doc-slides',
    tags: ['documents'],
    prompt: 'Turn outline.md in your box into slides.pptx: a title slide, then one slide for each section with its points as bullets. Nothing left out, nothing added.',
    files: { 'outline.md': '# Garden plan 2027\n\n## Spring\n- Prune the apple trees\n- Sow peas and spinach\n\n## Summer\n- Water twice a week\n- Pick berries in July\n- Mulch the beds\n\n## Autumn\n- Plant garlic\n- Rake the leaves\n' },
    done: (w) => {
      const read = look(w, `python3 -c "
import pptx
for s in pptx.Presentation('slides.pptx').slides: print([p.text.strip() for x in s.shapes if x.has_text_frame for p in x.text_frame.paragraphs if p.text.strip()])"`).trim().split('\n');
      return (
        read.length === 4 &&
        /^\['Garden plan 2027'/.test(read[0]!) &&
        read[1] === "['Spring', 'Prune the apple trees', 'Sow peas and spinach']" &&
        read[2] === "['Summer', 'Water twice a week', 'Pick berries in July', 'Mulch the beds']" &&
        read[3] === "['Autumn', 'Plant garlic', 'Rake the leaves']"
      );
    },
  },
];
