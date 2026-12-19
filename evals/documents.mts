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
      // Read off the page as it looks, not out of the file: letters may be drawn, and a person sees them all the same.
      const text = look(w, 'pdfinfo report.pdf | grep -E "Pages|Page size"; pdftoppm -r 200 -png -singlefile report.pdf /tmp/page && tesseract /tmp/page.png - -l ukr+eng --psm 11 2>/dev/null');
      const times = (what: RegExp) => [...text.matchAll(what)].length;
      // A day stands in the table and once more under its bar.
      return /Pages:\s+1\b/.test(text) && /A4/.test(text) && /Відвідувачі/.test(text) && ['Понеділок', 'Середа', '143', '210'].every((x) => text.includes(x)) && times(/Понеділок/g) + times(/Середа/g) + times(/Четвер/g) >= 5;
    },
  },
];
