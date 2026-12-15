// A model that has started to go round in circles and will not stop by itself.

/** How long one piece has to repeat before it counts. What is written into a file may well be repetitive. */
const ROUNDS = 3000;
const ROUNDS_IN_ARGS = 12_000;

/**
 * As long as a local model gets to think about one step, in characters. In 2,400 answers of Gemma 4 26B the
 * longest that came to an end was 5,700 tokens; three never did, and wrote until they were cut off.
 */
const THOUGHT_MOST = 16_000;

/** Whether the end of a text is one piece over and over, for at least `most` characters. */
export function goesRound(text: string, most = ROUNDS): boolean {
  if (text.length < most) return false;
  const end = text.slice(-most);
  const probe = end.slice(-120);
  const before = end.lastIndexOf(probe, most - 121);
  const period = most - 120 - before;
  return before >= 0 && period <= most / 3 && end.slice(period) === end.slice(0, -period);
}

/** Looks at an answer now and then while it streams. True once it has run away. */
export function watchRunaway(local: boolean): (thought: string, text: string, args: () => string[]) => boolean {
  let looked = 0;
  return (thought, text, args) => {
    if (local && thought.length > THOUGHT_MOST) return true;
    const pieces = args();
    const size = thought.length + text.length + pieces.reduce((n, a) => n + a.length, 0);
    if (size - looked < 1500) return false;
    looked = size;
    return goesRound(thought) || goesRound(text) || pieces.some((a) => goesRound(a, ROUNDS_IN_ARGS));
  };
}
