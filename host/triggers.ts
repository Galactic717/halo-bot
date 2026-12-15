// When a routine runs next. No Node imports: the window shows the same times the scheduler keeps.
import type { Routine, RoutineTrigger } from './types.ts';

/** How far a zone's clock is ahead of UTC at one instant, in milliseconds. */
function zoneOffset(at: number, timeZone: string): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
      .formatToParts(at)
      .map((p) => [p.type, Number(p.value)]),
  );
  return Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!, parts.second!) - Math.floor(at / 1000) * 1000;
}

/** The zone the user chose, or this machine's when the setting does not name one that exists. */
function realZone(timeZone: string | undefined): string {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone }).resolvedOptions().timeZone;
  } catch {
    return new Intl.DateTimeFormat().resolvedOptions().timeZone;
  }
}

/**
 * The next time a trigger fires, by the clock on the wall in the user's zone.
 *
 * "Every day at nine" is a promise about a wall clock, so it is counted in days there and turned into
 * an instant at the end: it stays at nine when the clocks change, and it is nine in the zone picked in
 * Settings rather than wherever this computer thinks it is.
 */
export function nextRunForTrigger(trigger: RoutineTrigger, from = Date.now(), timeZone?: string): number {
  // A webhook fires when something outside calls in, so it has no next time. Pushing it far out keeps
  // it out of `nextRun`'s minimum without needing a second code path for "never".
  if (trigger.kind === 'webhook') return Number.MAX_SAFE_INTEGER;
  if (trigger.kind === 'interval') return from + trigger.everyMinutes * 60_000;
  const zone = realZone(timeZone);
  const today = new Date(from + zoneOffset(from, zone));
  // Eight days hold every weekday, today's twice. A weekday that is not one, from a file somebody edited, never comes.
  for (let ahead = 0; ahead <= 8; ahead++) {
    const wall = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + ahead, trigger.hour, trigger.minute);
    const weekday = new Date(wall).getUTCDay();
    if (trigger.kind === 'weekdays' && (weekday === 0 || weekday === 6)) continue;
    if (trigger.kind === 'weekly' && weekday !== trigger.weekday) continue;
    // Twice, because the offset in force at that wall time is only known once the instant roughly is.
    const at = wall - zoneOffset(wall - zoneOffset(wall, zone), zone);
    if (at > from) return at;
  }
  return NEVER;
}

/**
 * "There is no next time", for a routine every one of whose triggers waits to be called.
 *
 * It has to be a real number rather than undefined, because `nextRunAt` is what the tick compares
 * against and an absent one falls back to `createdAt` — which is in the past, so the routine fires
 * immediately. The old fallback was `now + 24h`, which is worse than either: a webhook-only routine
 * quietly became a daily one.
 */
export const NEVER = Number.MAX_SAFE_INTEGER;

/** Earliest of all the routine's triggers, or `NEVER` when none of them watches the clock. */
export function nextRun(routine: Pick<Routine, 'triggers'>, from = Date.now(), timeZone?: string): number {
  const times = (routine.triggers ?? []).map((t) => nextRunForTrigger(t, from, timeZone)).filter((t) => t !== NEVER);
  return times.length ? Math.min(...times) : NEVER;
}

/**
 * The shortest interval a routine may fire on, wherever it was written.
 *
 * Ported from OpenBot's `MINIMUM_INTERVAL_MS`, and its reasoning is the whole point: a model can be
 * talked into anything a sentence can describe, including "check this every minute", and the floor is
 * what a sentence cannot talk its way past. Halo's daily cap already limits the damage, but it does it
 * by pausing the routine after the fact — the floor prevents the misconfiguration instead of punishing
 * it. It applies to the editor too, because one field that means two different things depending on who
 * filled it in is worse than one rule.
 */
export const MIN_INTERVAL_MINUTES = 15;

/** A trigger out of a file somebody else wrote, or nothing when it is not one that could ever fire. */
export function readTrigger(raw: unknown): RoutineTrigger | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const { kind, everyMinutes, hour, minute, weekday } = raw as Record<string, unknown>;
  const whole = (v: unknown, most: number): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= most;
  if (kind === 'webhook') return { kind, token: '' };
  if (kind === 'interval') return typeof everyMinutes === 'number' && everyMinutes > 0 && everyMinutes <= 525_600 ? { kind, everyMinutes } : undefined;
  if (!whole(hour, 23) || !whole(minute, 59)) return undefined;
  if (kind === 'daily' || kind === 'weekdays') return { kind, hour, minute };
  return kind === 'weekly' && whole(weekday, 6) ? { kind, weekday, hour, minute } : undefined;
}

/** Applies the interval floor. Every path that builds a trigger goes through this one. */
export function clampTrigger(trigger: RoutineTrigger): RoutineTrigger {
  if (trigger.kind !== 'interval') return trigger;
  return { kind: 'interval', everyMinutes: Math.max(MIN_INTERVAL_MINUTES, Math.round(trigger.everyMinutes)) };
}

export function clampTriggers(triggers: RoutineTrigger[]): RoutineTrigger[] {
  return triggers.map(clampTrigger);
}
