const SPECIAL = /[.*+?^${}()|[\]\\]/g;

/** Which of these names is @-mentioned in the text. Any alphabet, any case, whole names only. */
export function mentionedNames(names: string[], text: string): string[] {
  // Longest first, and each mention counted once: "@Ann Lee" is not also a mention of Ann.
  let rest = text;
  const hit = new Set<string>();
  for (const name of [...names].sort((a, b) => b.length - a.length)) {
    const mention = new RegExp(`(?<![\\p{L}\\p{N}_@])@${name.replace(SPECIAL, '\\$&')}(?![\\p{L}\\p{N}_])`, 'giu');
    if (!mention.test(rest)) continue;
    hit.add(name);
    rest = rest.replace(mention, ' ');
  }
  return names.filter((name) => hit.has(name));
}
