import { createContext, memo, useContext, type ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

const PLUGINS = [remarkGfm];

/** Shows a file from a bot's box: the bot on screen, or the one named, for a room with several. */
export const OpenFile = createContext<(path: string, agentId?: string) => void>(() => {});
/** Whose words are being shown, so that a file they mention is looked for in their box. */
export const Speaker = createContext<string | undefined>(undefined);

/** The window never follows a link itself: the user's own browser does, and a file of the bot's opens here. */
function Link({ href = '', children }: { href?: string; children?: ReactNode }) {
  const openFile = useContext(OpenFile);
  const speaker = useContext(Speaker);
  return (
    <a
      href={href}
      title={href}
      onClick={(e) => {
        e.preventDefault();
        if (/^[a-z][a-z+.-]+:/i.test(href)) void window.halo.openPath(href);
        else if (href && !href.startsWith('#')) openFile(decodeURI(href).replace(/^\.?\//, ''), speaker);
      }}
    >
      {children}
    </a>
  );
}

const COMPONENTS = {
  a: Link,
  // A picture in a message is an address somebody else chose: fetching it would tell them it was read.
  img: ({ alt, src }: { alt?: string; src?: string | Blob }) => <span className="md-image">[picture: {alt || (typeof src === 'string' ? src : 'no description')}]</span>,
};

/** Drawn again only when the text changes; parsing it is most of what a long conversation costs. */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <ReactMarkdown remarkPlugins={PLUGINS} components={COMPONENTS}>
      {text}
    </ReactMarkdown>
  );
});

/** The words without the marks, for one line in a list. */
export function plain(text: string): string {
  return text
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/^\s*\|.*$/gm, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s*(#{1,6}|[-*+]|\d+\.|>)\s+/gm, '')
    .replace(/(\*\*|__|~~|`)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}
