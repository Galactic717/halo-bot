import type { Store } from './store.ts';
import type { HaloEvent, Routine, RoutineRun } from './types.ts';
import type { Runner } from './runner.ts';
import { fenceContent } from './fence.ts';
import { NEVER, nextRun } from './triggers.ts';

const DEFAULT_MAX_RUNS_PER_DAY = 24;

/**
 * How many routines may be switched on at once.
 *
 * OpenBot's cap, for OpenBot's reason: a conversation is an easy place to accumulate standing work
 * without noticing, and twenty is roughly where a person's own list stops being something they can
 * hold in their head. Switching one off frees a slot; deleting it is not required.
 */
export const MAX_ENABLED_ROUTINES = 20;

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
      // A bot that runs on somebody else's agent does not need the model here.
      const blocked = agent.endpoint ? null : preflight({ provider: { ...settings.provider, model: agent.model || settings.provider.model } }, this.providerHealthy);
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
