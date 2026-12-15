import { useCallback, useEffect, useState } from 'react';
import type { Agent, BoxFile, BoxFileBody } from '../../host/types';
import { CloseIcon, FileIcon, FolderIcon } from './Icons';
import { Markdown, Speaker } from './Markdown';
import { Dialog, fileSize, when } from './ui';

/** What this bot has made, newest first. */
export function FilesPane({ agent, onOpen }: { agent: Agent; onOpen: (path: string) => void }) {
  const [files, setFiles] = useState<BoxFile[] | null>(null);
  const [query, setQuery] = useState('');

  const load = useCallback(() => void window.halo.files(agent.id).then(setFiles), [agent.id]);
  // Read again when the bot stops, because that is when there is something new.
  useEffect(load, [load, agent.status]);

  const shown = (files ?? []).filter((f) => f.path.toLowerCase().includes(query.trim().toLowerCase()));

  return (
    <div className="files">
      {(files?.length ?? 0) > 8 && <input className="input" type="search" value={query} placeholder="Find a file" aria-label="Find a file" onChange={(e) => setQuery(e.target.value)} />}
      {files && shown.length === 0 && <p className="empty-note">{query ? 'No file with that name.' : `Files ${agent.name} makes or is given show up here.`}</p>}
      {shown.map((file) => {
        const at = file.path.lastIndexOf('/');
        return (
          <button className="file-row" key={file.path} onClick={() => onOpen(file.path)}>
            <FileIcon size={15} />
            <span className="file-row__body">
              <span className="file-row__name">{file.path.slice(at + 1)}</span>
              <span className="file-row__about">
                {at > 0 ? `${file.path.slice(0, at)} · ` : ''}
                {fileSize(file.size)} · {when(file.at)}
              </span>
            </span>
          </button>
        );
      })}
      <button className="btn" onClick={() => void window.halo.boxDir(agent.id).then((dir) => window.halo.openPath(dir))}>
        <FolderIcon size={13} /> Open the folder
      </button>
    </div>
  );
}

/** One file, as it looks, without leaving the chat. */
export function FileViewer({ agentId, path, onClose }: { agentId: string; path: string; onClose: () => void }) {
  const [body, setBody] = useState<BoxFileBody | { kind: 'missing' } | null>(null);
  const name = path.split('/').pop()!;
  const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase();

  useEffect(() => {
    let current = true;
    setBody(null);
    window.halo.readFile(agentId, path).then(
      (read) => current && setBody(read),
      () => current && setBody({ kind: 'missing' }),
    );
    return () => {
      current = false;
    };
  }, [agentId, path]);

  const rows = body?.kind === 'text' && (ext === 'csv' || ext === 'tsv') ? table(body.text, ext === 'tsv' ? '\t' : undefined) : null;

  return (
    <Dialog label={name} className="modal--file" onClose={onClose}>
      <header className="viewer__head">
        <FileIcon size={15} />
        <span className="viewer__name" title={path}>
          {name}
        </span>
        <button className="btn" onClick={() => void window.halo.openFile(agentId, path)}>
          Open
        </button>
        <button className="btn" onClick={() => void window.halo.revealFile(agentId, path)}>
          Show in folder
        </button>
        <button className="btn" onClick={() => void window.halo.saveFileAs(agentId, path)}>
          Save a copy…
        </button>
        <button className="icon-button" onClick={onClose} aria-label="Close">
          <CloseIcon />
        </button>
      </header>
      <div className="viewer__body" tabIndex={0}>
        {body?.kind === 'image' && <img src={body.dataUrl} alt={name} />}
        {body?.kind === 'other' && <p className="empty-note">Halo does not show this kind of file. Open shows it in its own program.</p>}
        {body?.kind === 'missing' && <p className="empty-note">This file is not there any more.</p>}
        {rows && (
          <table className="viewer__table">
            <thead>
              <tr>{rows[0]!.map((cell, i) => <th key={i}>{cell}</th>)}</tr>
            </thead>
            <tbody>
              {rows.slice(1).map((row, i) => (
                <tr key={i}>{row.map((cell, j) => <td key={j}>{cell}</td>)}</tr>
              ))}
            </tbody>
          </table>
        )}
        {body?.kind === 'text' && !rows && (ext === 'md' ? <div className="viewer__doc"><Speaker.Provider value={agentId}><Markdown text={body.text} /></Speaker.Provider></div> : <pre>{body.text}</pre>)}
        {body?.kind === 'text' && body.cut && <p className="empty-note">Only the beginning is shown.</p>}
      </div>
    </Dialog>
  );
}

const MOST_ROWS = 500;

/** Rows of a CSV, quotes and all. Null when it is not really a table. */
export function table(text: string, separator?: string): string[][] | null {
  const head = text.slice(0, text.indexOf('\n') + 1 || text.length);
  const sep = separator ?? [',', ';', '\t'].reduce((best, s) => (head.split(s).length > head.split(best).length ? s : best), ',');
  const rows: string[][] = [[]];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length && rows.length <= MOST_ROWS; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') cell += text[++i];
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"' && !cell) quoted = true;
    else if (c === sep || c === '\n') {
      rows.at(-1)!.push(cell.replace(/\r$/, ''));
      cell = '';
      if (c === '\n') rows.push([]);
    } else cell += c;
  }
  if (cell || rows.at(-1)!.length) rows.at(-1)!.push(cell);
  const filled = rows.filter((r) => r.some((v) => v.trim()));
  return filled.length > 1 && filled[0]!.length > 1 ? filled : null;
}
