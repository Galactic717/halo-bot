import type { Store } from './store.ts';
import type { HaloEvent, Routine, RoutineRun, RoutineTrigger } from './types.ts';
import type { Runner } from './runner.ts';
import { fenceContent } from './fence.ts';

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

const DEFAULT_MAX_RUNS_PER_DAY = 24;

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

/**
 * How many routines may be switched on at once.
 *
 * OpenBot's cap, for OpenBot's reason: a conversation is an easy place to accumulate standing work
 * without noticing, and twenty is roughly where a person's own list stops being something they can
 * hold in their head. Switching one off frees a slot; deleting it is not required.
 */
export const MAX_ENABLED_ROUTINES = 20;

/** Applies the interval floor. Every path that builds a trigger goes through this one. */
export function clampTrigger(trigger: RoutineTrigger): RoutineTrigger {
  if (trigger.kind !== 'interval') return trigger;
  return { kind: 'interval', everyMinutes: Math.max(MIN_INTERVAL_MINUTES, Math.round(trigger.everyMinutes)) };
}

export function clampTriggers(triggers: RoutineTrigger[]): RoutineTrigger[] {
  return triggers.map(clampTrigger);
}

/**
 * Whether one more routine may be switched on, and what to say when it may not.
 *
 * `exceptId` is the routine being edited, so saving a change to one that is already on does not count
 * it twice against the cap.
 */
export function enabledSlot(routines: Routine[], exceptId?: string): { ok: true } | { ok: false; reason: string } {
  const on = routines.filter((r) => r.enabled && r.id !== exceptId).length;
  if (on < MAX_ENABLED_ROUTINES) return { ok: true };
  return {
    ok: false,
    reason: `${MAX_ENABLED_ROUTINES} routines are already switched on, which is the limit. Switch one off before adding another.`,
  };
}

/**
 * Consecutive failures before a routine is paused.
 *
 * A routine whose site moved or whose command no longer exists fails identically every time. Left
 * alone it burns tokens on a schedule and fills the history with the same line, and nobody reads a
 * history that is all the same line. Three is Hermes's default for the same reason.
 */
const FAILURE_STREAK_LIMIT = 3;

/**
 * Whether the app is in a state where firing a routine can possibly work.
 *
 * Checked before any model machinery is built, so a routine that fires while the model server is
 * down is skipped and left due rather than burnt as a failure — the alternative spends the daily
 * allowance and the failure streak on an outage that has nothing to do with the routine.
 */
export function preflight(settings: { provider: { model: string; baseUrl: string } }, providerHealthy: boolean | null): string | null {
  if (!settings.provider.model.trim()) return 'no model is configured';
  if (providerHealthy === false) return `the model server at ${settings.provider.baseUrl} is not answering`;
  return null;
}

const DAY_MS = 86_400_000;

/** True when a routine has already fired its daily allowance. */
export function isOverDailyCap(runs: RoutineRun[] | undefined, cap: number, now: number): boolean {
  return (runs ?? []).filter((run) => run.at >= now - DAY_MS).length >= cap;
}

/**
 * The runs worth keeping: the last twenty for the history, and every one of the last day for the cap.
 * Only the twenty were kept, so a cap of twenty-four was never reached.
 */
export function keepRuns(runs: RoutineRun[], now = Date.now()): RoutineRun[] {
  return runs.filter((run, i) => i >= runs.length - 20 || run.at >= now - DAY_MS).slice(-600);
}

export class Scheduler {
  private timer: NodeJS.Timeout | null = null;
  private store: Store;
  private runner: Runner;
  private emit: (event: HaloEvent) => void;
  /** Set by main from the provider health check, so a tick can tell an outage from a bad routine. */
  providerHealthy: boolean | null = null;
  private warnedBlocked = new Set<string>();
  /** Routines whose last firing has not finished. */
  private inFlight = new Set<string>();

  constructor(store: Store, runner: Runner, emit: (event: HaloEvent) => void) {
    this.store = store;
    this.runner = runner;
    this.emit = emit;
  }

  private next(routine: Pick<Routine, 'triggers'>, from = Date.now()) {
    return nextRun(routine, from, this.store.getSettings().timezone);
  }

  start() {
    for (const r of this.store.listRoutines()) {
      if (!r.enabled) continue;
      // The second half is a repair, not a schedule: a version of this file that had no "never"
      // wrote `now + 24h` onto webhook-only routines, and every one of those has been firing daily
      // ever since. Recomputing on start clears it without asking anybody to notice.
      const clockless = (r.triggers ?? []).every((t) => t.kind === 'webhook');
      if (!r.nextRunAt || (clockless && r.nextRunAt !== NEVER)) this.store.saveRoutine({ ...r, nextRunAt: this.next(r) });
    }
    this.timer = setInterval(() => this.tick(), 20_000);
    this.tick();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** The user moved to another zone: "nine o'clock" is a different moment now. */
  reschedule() {
    for (const r of this.store.listRoutines()) this.store.saveRoutine({ ...r, nextRunAt: this.next(r) });
    this.changed();
  }

  private changed() {
    this.emit({ type: 'routines', routines: this.store.listRoutines() });
  }

  /** Looks for what is due. Also called when the computer wakes up, rather than up to 20 seconds later. */
  tick() {
    const now = Date.now();
    for (const routine of this.store.listRoutines()) {
      if (!routine.enabled || (routine.nextRunAt ?? this.next(routine, routine.createdAt)) > now) continue;
      const agent = this.store.getAgent(routine.agentId);
      if (!agent) {
        this.store.deleteRoutine(routine.id);
        this.changed();
        continue;
      }
      // Nothing can run right now: leave it due and say so once, rather than spending the daily
      // allowance and the failure streak on an outage it did not cause.
      const settings = this.store.getSettings();
      const blocked = preflight({ provider: { ...settings.provider, model: agent.model || settings.provider.model } }, this.providerHealthy);
      if (blocked) {
        if (!this.warnedBlocked.has(routine.id)) {
          this.warnedBlocked.add(routine.id);
          this.runner.systemEvent(routine.agentId, { kind: 'routine', label: `"${routine.name}" is waiting — ${blocked}` });
        }
        continue;
      }
      this.warnedBlocked.delete(routine.id);
      // Still busy with the last one: it stays due and runs once when that ends, instead of piling up.
      if (this.inFlight.has(routine.id)) continue;
      this.store.saveRoutine({ ...routine, nextRunAt: this.next(routine, now) });
      this.fire(routine.id, 'clock');
    }
  }

  /**
   * Runs a routine, whoever asked for it: the clock, a webhook, or the user trying it out.
   * Returns false when it may not run now.
   */
  fire(routineId: string, by: 'clock' | 'webhook' | 'test', payload = ''): boolean {
    const now = Date.now();
    const routine = this.store.getRoutine(routineId);
    if (!routine || !this.store.getAgent(routine.agentId)) return false;
    const cap = routine.maxRunsPerDay ?? DEFAULT_MAX_RUNS_PER_DAY;
    if (by !== 'test' && isOverDailyCap(routine.runs, cap, now)) {
      // Pause rather than hammer: the user gets one line, not a flood of turns.
      if (routine.enabled) {
        this.store.saveRoutine({ ...routine, enabled: false });
        this.runner.systemEvent(routine.agentId, { kind: 'routine', label: `Paused "${routine.name}" — it hit its limit of ${cap} runs in a day` });
        this.changed();
      }
      return false;
    }

    // Recorded now so the daily cap counts queued turns too, then corrected on finish.
    this.store.saveRoutine({ ...routine, lastRunAt: now, runs: keepRuns([...(routine.runs ?? []), { at: now, status: 'ok', note: 'running' }], now) });
    this.inFlight.add(routine.id);
    this.changed();
    // A routine that reports the same thing every hour is noise; with continuity on it can see what it
    // last said and stay quiet when nothing has moved.
    const prompt = [
      routine.prompt,
      payload.trim() ? `[What the caller sent along]\n${fenceContent('webhook', payload)}` : '',
      routine.continuity && routine.lastOutput ? `[What you reported last time]\n${routine.lastOutput}\n\nIf nothing has changed since then, answer with exactly: nothing new` : '',
    ]
      .filter(Boolean)
      .join('\n\n');
    const how = { clock: '', webhook: ' (webhook)', test: ' (test run)' }[by];
    this.runner.submitSystemTurn(routine.agentId, prompt, `Routine "${routine.name}"${how}`, 'routine', (ok, note) => {
      this.inFlight.delete(routine.id);
      this.finishRun(routine.id, now, ok, note, by === 'test');
    });
    return true;
  }

  /** Replaces the provisional entry with what actually happened, so the history is not a guess. */
  private finishRun(routineId: string, at: number, ok: boolean, note: string | undefined, test: boolean) {
    const routine = this.store.getRoutine(routineId);
    if (!routine) return;
    const runs = (routine.runs ?? []).map((run) => (run.at === at ? { at, status: ok ? ('ok' as const) : ('error' as const), ...(note ? { note: note.slice(0, 300) } : {}) } : run));
    // Somebody pressing Stop, or trying it out, says nothing about whether the routine works.
    const counts = !test && note !== 'stopped';
    const streak = ok ? 0 : (routine.failureStreak ?? 0) + (counts ? 1 : 0);
    const exhausted = counts && streak >= FAILURE_STREAK_LIMIT;
    const chip = note ? { chip: note.slice(0, 80) } : {};
    /*
     * Exactly two messages about a failing routine, ever: the first failure after a success, and the
     * one that switches it off. OpenBot calls this the fatigue rule and it is right — a routine whose
     * token expired in March fails cleanly every single night, and a line per firing is how a person
     * learns to skim past the one line that mattered. Silence in between is the feature.
     */
    if (!ok && counts && streak === 1) this.runner.systemEvent(routine.agentId, { kind: 'routine', label: `"${routine.name}" failed`, ...chip });
    if (exhausted) this.runner.systemEvent(routine.agentId, { kind: 'routine', label: `Paused "${routine.name}" — it failed ${streak} times in a row`, ...chip });
    this.store.saveRoutine({
      ...routine,
      runs,
      failureStreak: streak,
      ...(exhausted ? { enabled: false } : {}),
      ...(ok && routine.continuity && note ? { lastOutput: note.slice(0, 2000) } : {}),
    });
    this.changed();
  }
}
