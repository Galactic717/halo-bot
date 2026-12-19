// The bot's own box: its shell and its files.
import { existsSync, fstatSync, readFileSync } from 'node:fs';
import { relative, basename } from 'node:path';
import { entriesOf, fill, withBoxFile } from '../boxfile.ts';
import { linuxReady, runLinux } from '../linux.ts';
// Type-only on the way back (scheduler imports Runner as a type), so this is not a runtime cycle.
import { str, num, clip, boxOf, boxPath, fileKind, runShell, type Tool } from './core.ts';

export const WORKSPACE_TOOLS: Tool[] = [
  {
    schema: {
      name: 'Shell',
      description:
        "Run a PowerShell command in your box: your own sandboxed folder and shell. Use it for anything scriptable: files, git. It cannot see the user's files or other bots' boxes, and it has no network unless the user turned it on for you — use the browser and fetch tools for the web.",
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string' },
          cwd: { type: 'string', description: "Directory inside your box. Defaults to the box root." },
          timeout_ms: { type: 'number' },
          background: {
            type: 'boolean',
            description:
              'Set true for anything slow or never-ending (installs, builds, dev servers, watchers). Returns a shell id immediately; you are told when it finishes.',
          },
        },
        required: ['command'],
      },
    },
    surface: 'shell',
    async run(ctx, args) {
      const cwd = str(args.cwd) ? boxPath(ctx, str(args.cwd)) : boxOf(ctx);
      if (args.background === true) {
        const id = ctx.startBackground(str(args.command), cwd, true);
        return { output: `Started in the background as ${id}. Keep working; you will be told when it finishes.` };
      }
      const box = { dir: boxOf(ctx), network: ctx.store.getAgent(ctx.agentId)?.boxNetwork === true };
      const { code, out } = await runShell(str(args.command), cwd, ctx.signal, num(args.timeout_ms, 120_000), box);
      return { output: clip(`exit ${code}\n${out || '(no output)'}`), isError: code !== 0 };
    },
  },

  {
    schema: {
      name: 'Linux',
      description:
        'Run a bash command on your Linux machine. It has Python 3 with pandas, openpyxl, python-docx, python-pptx, pypdf and matplotlib, Node, LibreOffice (soffice), pandoc, pdftotext, OCR (tesseract scan.png - -l ukr+eng; without -l it reads English only), ffmpeg, ImageMagick and Chromium. For a PDF write HTML with @page{size:A4} and print it: chromium --headless --no-sandbox --no-pdf-header-footer --print-to-pdf=r.pdf r.html (pandoc has no PDF here). Your box is /box, and only what is written there is kept: each command gets a fresh machine. No network.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: "bash. A longer script: write it to a file first, or python3 - <<'PY' ... PY" },
          cwd: { type: 'string', description: 'Directory inside your box. Defaults to the box root.' },
          timeout_ms: { type: 'number' },
        },
        required: ['command'],
      },
    },
    surface: 'shell',
    async run(ctx, args) {
      const box = boxOf(ctx);
      // The box is /box there, and that is how a bot names a folder in it.
      const cwd = str(args.cwd).replace(/^\/box(?=\/|$)\/?/, '');
      const { code, out } = await runLinux(str(args.command), box, cwd ? boxPath(ctx, cwd) : box, ctx.signal, num(args.timeout_ms, 180_000));
      return { output: clip(`exit ${code}\n${out || '(no output)'}`), isError: code !== 0 };
    },
  },

  {
    schema: {
      name: 'Read',
      description: 'Read a text file from your box.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, offset: { type: 'number' }, limit: { type: 'number' } },
        required: ['path'],
      },
    },
    async run(ctx, args) {
      const p = boxPath(ctx, str(args.path));
      if (!existsSync(p)) return { output: `No such file: ${str(args.path)}`, isError: true };

      return withBoxFile(boxOf(ctx), p, 'r', (file) => {
        // An image is something to look at, not to read; other binaries would only pollute the context.
        const kind = fileKind(p, file);
        if (kind === 'image') return { output: `${basename(p)} is an image. Look at it below.`, imagePath: p };
        if (kind === 'binary') {
          return { output: `${basename(p)} is a binary file (${fstatSync(file).size} bytes). Use ${linuxReady() ? 'Linux' : 'Shell'} to inspect it.`, isError: true };
        }

        // The text as it is. With a number in front of every line, a small model took the numbers for part
        // of the file and wrote code to strip them; a mark at the very start did the same.
        const lines = readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/);
        const offset = Math.max(0, num(args.offset, 0));
        const limit = num(args.limit, 800);
        const end = Math.min(lines.length, offset + limit);
        const part = offset > 0 || end < lines.length ? `[lines ${offset + 1} to ${end} of ${lines.length}${end < lines.length ? `; offset ${end} reads on` : ''}]\n` : '';
        return { output: clip(`${part}${lines.slice(offset, end).join('\n')}`) };
      });
    },
  },

  {
    schema: {
      name: 'Write',
      description: 'Create or overwrite a file in your box.',
      parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
    },
    async run(ctx, args) {
      const p = boxPath(ctx, str(args.path));
      // Windows PowerShell takes a script without a mark at the start for the old code page, and every letter
      // in it that is not Latin for something else.
      const mark = /\.psm?1$/i.test(p) && /[^ -~\s]/.test(str(args.content)) ? '\uFEFF' : '';
      await withBoxFile(boxOf(ctx), p, 'w', (file) => fill(file, mark + str(args.content)));
      return { output: `Wrote ${str(args.content).length} characters to ${relative(boxOf(ctx), p) || basename(p)}` };
    },
  },

  {
    schema: {
      name: 'Edit',
      description: 'Replace an exact string inside a file in your box.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, old_string: { type: 'string' }, new_string: { type: 'string' }, all: { type: 'boolean', description: 'Replace every occurrence.' } },
        required: ['path', 'old_string', 'new_string'],
      },
    },
    async run(ctx, args) {
      const p = boxPath(ctx, str(args.path));
      if (!existsSync(p)) return { output: `No such file: ${str(args.path)}`, isError: true };
      let old = str(args.old_string);
      let next = str(args.new_string);
      if (!old) return { output: 'old_string is empty. Give the exact text to replace, or use Write for a new file.', isError: true };
      return withBoxFile(boxOf(ctx), p, 'r+', (file) => {
        const cur = readFileSync(file, 'utf8');
        // The model sees and writes plain newlines; a file made on Windows has the other kind.
        if (!cur.includes(old) && cur.includes('\r\n')) [old, next] = [old, next].map((s) => s.replace(/\r?\n/g, '\r\n')) as [string, string];
        const found = cur.split(old).length - 1;
        if (found === 0) return { output: 'old_string not found in the file. Read it again and copy the text exactly.', isError: true };
        if (found > 1 && args.all !== true) {
          return { output: `old_string is in the file ${found} times. Include more of the lines around it so it names one place, or set all to true.`, isError: true };
        }
        // Joined, not replace(): in a replacement string $& and $1 mean something, and code is full of them.
        fill(file, cur.split(old).join(next));
        return { output: found > 1 ? `Replaced in ${found} places.` : 'Edited.' };
      });
    },
  },

  {
    schema: {
      name: 'ListFiles',
      description: 'List files and folders in your box.',
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
    },
    async run(ctx, args) {
      const p = str(args.path) ? boxPath(ctx, str(args.path)) : boxOf(ctx);
      if (!existsSync(p)) return { output: 'No such directory.', isError: true };
      return withBoxFile(boxOf(ctx), p, 'r', async (folder) => {
        if (!fstatSync(folder).isDirectory()) return { output: `${basename(p)} is a file, not a folder. Use Read.`, isError: true };
        const entries = (await entriesOf(folder, p)).map((e) => (e.kind === 'folder' ? `${e.name}/` : e.kind === 'link' ? `${e.name} (a link)` : `${e.name} (${e.size} B)`));
        return { output: entries.join('\n') || '(empty)' };
      });
    },
  },
];
