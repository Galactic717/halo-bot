// Memory, routines, the todo list and questions for the user.
import { randomUUID } from 'node:crypto';
import type { Message, Routine, RoutineTrigger, Todo } from '../types.ts';
import type { MemoryFact, MemoryTier } from '../memory.ts';
// Type-only on the way back (scheduler imports Runner as a type), so this is not a runtime cycle.
import { enabledSlot } from '../scheduler.ts';
import { clampTrigger, MIN_INTERVAL_MINUTES, nextRun } from '../triggers.ts';
import { str, type Tool } from './core.ts';

export const PLANNING_TOOLS: Tool[] = [
  {
    schema: {
      name: 'UpdateMemory',
      description:
        'Write something durable about how the user works, their preferences, or facts you should not have to ask twice. This memory is loaded into every future turn.',
      parameters: {
        type: 'object',
        properties: {
          fact: { type: 'string', description: 'A self-contained statement, e.g. "The user ships on Fridays".' },
          tier: {
            type: 'string',
            enum: ['profile', 'log', 'note'],
            description:
              'profile = who the user is, kept in mind every turn. log = substantive history (default). note = minor detail that fades fast.',
          },
          forget: { type: 'string', description: 'Exact text of a recorded fact to drop. Pair with a fact to correct it.' },
        },
      },
    },
    async run(ctx, args) {
      const forget = str(args.forget);
      const fact = str(args.fact);
      if (forget) ctx.memory.forget(forget);
      if (fact) ctx.memory.add((str(args.tier, 'log') as MemoryTier) || 'log', fact);
      if (!forget && !fact) return { output: 'Give a fact to remember or a fact to forget.', isError: true };
      ctx.systemEvent({ kind: 'memory', label: 'Updated memory', chip: (fact || forget).slice(0, 60) });
      return { output: 'Memory updated.' };
    },
  },

  {
    schema: {
      name: 'SearchMemory',
      description: 'Look up something from before: facts you have recorded and everything said in this chat, however long ago. Use it when the user refers to something you do not see here.',
      parameters: { type: 'object', properties: { query: { type: 'string', description: 'A few words it would contain.' } }, required: ['query'] },
    },
    async run(ctx, args) {
      // In a room, what was said in the room; what was said in private stays there. Asked in private, all of it.
      const rooms = ctx.conversationId === ctx.agentId ? ctx.store.listChannels().filter((c) => c.memberIds.includes(ctx.agentId)).map((c) => c.id) : [];
      const said = [...rooms, ctx.conversationId].flatMap((id) => ctx.store.transcript(id)).sort((a, b) => a.createdAt - b.createdAt);
      const found = searchPast(str(args.query), ctx.memory.list(), said);
      return { output: found || `Nothing about "${str(args.query)}". Try other words for it.` };
    },
  },

  {
    schema: {
      name: 'CreateRoutine',
      description: 'Save a recurring task for yourself. It fires on a schedule and you run the prompt as if the user had sent it.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          prompt: { type: 'string' },
          every_minutes: { type: 'number', description: `Minutes between runs. ${MIN_INTERVAL_MINUTES} is the shortest Halo allows; anything less is raised to it.` },
          daily_at: { type: 'string', description: 'HH:MM, 24h' },
          weekdays_at: { type: 'string', description: 'HH:MM, Monday to Friday only' },
          weekly_on: { type: 'string', description: 'e.g. "mon 09:00"' },
          webhook: {
            type: 'boolean',
            description:
              'Instead of a schedule, fire when something calls in. Halo returns a loopback URL to give the user; anything that can POST to it starts this routine.',
          },
        },
        required: ['name', 'prompt'],
      },
    },
    surface: 'agent_write',
    async run(ctx, args) {
      const trigger = parseTrigger(args);
      if (!trigger) return { output: 'Give one of every_minutes, daily_at, weekdays_at, weekly_on, or webhook: true.', isError: true };
      const slot = enabledSlot(ctx.store.listRoutines());
      if (!slot.ok) return { output: `${slot.reason} Tell the user, and offer to switch one off.`, isError: true };
      const routine: Routine = {
        id: randomUUID(),
        agentId: ctx.agentId,
        name: str(args.name),
        prompt: str(args.prompt),
        triggers: [trigger],
        enabled: true,
        createdAt: Date.now(),
        nextRunAt: nextRun({ triggers: [trigger] }, Date.now(), ctx.store.getSettings().timezone),
      };
      ctx.store.saveRoutine(routine);
      ctx.emit({ type: 'routines', routines: ctx.store.listRoutines() });
      ctx.systemEvent({ kind: 'routine', label: 'Created routine', chip: routine.name });
      const how = trigger.kind === 'webhook' ? 'Its address is in the routine, on the right of the chat: tell the user to copy it from there.' : `It runs ${describeTrigger(trigger)}.`;
      return { output: `Routine "${routine.name}" saved. ${how}` };
    },
  },

  {
    schema: {
      name: 'ListRoutines',
      description: 'List your routines.',
      parameters: { type: 'object', properties: {} },
    },
    async run(ctx) {
      const rs = ctx.store.listRoutines().filter((r) => r.agentId === ctx.agentId);
      return {
        output: rs.map((r) => `- ${r.name} [${describeTriggers(r.triggers)}]${r.enabled ? '' : ' (disabled)'} id=${r.id}`).join('\n') || 'No routines.',
      };
    },
  },

  {
    schema: {
      name: 'DeleteRoutine',
      description: 'Delete one of your routines.',
      parameters: { type: 'object', properties: { routine_id: { type: 'string' } }, required: ['routine_id'] },
    },
    surface: 'agent_write',
    async run(ctx, args) {
      const routine = ctx.store.getRoutine(str(args.routine_id));
      if (!routine || routine.agentId !== ctx.agentId) return { output: 'You have no routine with that id. ListRoutines shows yours.', isError: true };
      ctx.store.deleteRoutine(routine.id);
      ctx.emit({ type: 'routines', routines: ctx.store.listRoutines() });
      return { output: `Deleted "${routine.name}".` };
    },
  },

  {
    schema: {
      name: 'TodoWrite',
      description: 'Keep a visible plan for a longer task. Replaces the current list.',
      parameters: {
        type: 'object',
        properties: {
          todos: {
            type: 'array',
            items: {
              type: 'object',
              properties: { content: { type: 'string' }, status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] } },
              required: ['content', 'status'],
            },
          },
        },
        required: ['todos'],
      },
    },
    async run(ctx, args) {
      const todos = (Array.isArray(args.todos) ? (args.todos as Record<string, unknown>[]) : [])
        .map((t): Todo => ({ content: str(t.content).trim(), status: t.status === 'completed' || t.status === 'in_progress' ? t.status : 'pending' }))
        .filter((t) => t.content)
        .slice(0, 30);
      ctx.store.saveTodos(ctx.agentId, todos);
      ctx.emit({ type: 'todos', agentId: ctx.agentId, todos });
      const left = todos.filter((t) => t.status !== 'completed').length;
      return { output: todos.length ? (left ? `The user sees the plan: ${left} of ${todos.length} left. Carry on with the next one.` : 'The user sees that every part is done.') : 'Cleared.' };
    },
  },
  {
    schema: {
      name: 'AskUser',
      description:
        'Ask the user a question with buttons instead of prose, when you genuinely need a decision. Their pick comes back as their next message, so this ends your turn — stop after calling it.',
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'A natural question, exactly as you would say it. Not "pick an option below".' },
          options: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                label: { type: 'string' },
                value: { type: 'string', description: 'What comes back as their reply. Defaults to the label.' },
                style: { type: 'string', enum: ['default', 'primary', 'danger'] },
              },
              required: ['label'],
            },
          },
          allow_custom: { type: 'boolean', description: 'Let them type their own answer too.' },
        },
        required: ['prompt', 'options'],
      },
    },
    async run(ctx, args) {
      const raw = Array.isArray(args.options) ? (args.options as Record<string, unknown>[]) : [];
      const options = raw
        .map((o) => ({
          label: str(o.label),
          value: str(o.value) || str(o.label),
          style: (str(o.style, 'default') as 'default' | 'primary' | 'danger') || 'default',
        }))
        .filter((o) => o.label);
      if (options.length === 0) return { output: 'Give at least one option.', isError: true };
      ctx.sendWidget({ prompt: str(args.prompt), options, allowCustom: args.allow_custom === true });
      return { output: 'Question sent. End your turn now — their answer arrives as the next message.' };
    },
  },
];

export function parseTrigger(args: Record<string, unknown>): RoutineTrigger | null {
  // A webhook routine waits to be called rather than watching the clock; the token is its whole address,
  // so it is generated here and never taken from the model.
  if (args.webhook === true) return { kind: 'webhook', token: randomUUID().replace(/-/g, '') };
  // The floor is applied here rather than trusted to the caller: this is the path a model writes.
  if (typeof args.every_minutes === 'number' && args.every_minutes > 0) {
    return clampTrigger({ kind: 'interval', everyMinutes: args.every_minutes });
  }

  const onWeekdays = clock(str(args.weekdays_at));
  if (onWeekdays) return { kind: 'weekdays', ...onWeekdays };

  const daily = clock(str(args.daily_at));
  if (daily) return { kind: 'daily', ...daily };

  const weekly = /^(sun|mon|tue|wed|thu|fri|sat)[a-z]*\s+(\S+)$/i.exec(str(args.weekly_on).trim());
  const at = weekly && clock(weekly[2]!);
  if (at) return { kind: 'weekly', weekday: DAYS.indexOf(weekly[1]!.toLowerCase()), ...at };
  return null;
}

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

/** `HH:MM` that exists. `99:99` used to be accepted and the routine never ran. */
function clock(text: string): { hour: number; minute: number } | null {
  const [, h, m] = /^(\d{1,2}):(\d{2})$/.exec(text.trim()) ?? [];
  const at = { hour: Number(h), minute: Number(m) };
  return at.hour < 24 && at.minute < 60 ? at : null;
}

const day = (at: number) => new Date(at).toISOString().slice(0, 10);

/**
 * The facts and messages that share the most words with the query, newest first among equals.
 *
 * Words are compared by their first letters, because in a language with cases the one in the question
 * is rarely the form that was said: "ціну", "цін" and "цінами" are one word here.
 */
export function searchPast(query: string, facts: MemoryFact[], messages: Message[]): string {
  const stems = (text: string) => new Set((text.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []).map((w) => (w.length > 5 ? w.slice(0, Math.max(4, Math.ceil(w.length * 0.6))) : w.length > 3 ? w.slice(0, w.length - 1) : w)));
  const wanted = [...stems(query)];
  if (wanted.length === 0) return '';
  const score = (text: string) => {
    const has = [...stems(text)];
    return wanted.filter((w) => has.some((h) => h.startsWith(w) || w.startsWith(h))).length / wanted.length;
  };
  const past = [
    ...facts.map((f) => ({ at: f.createdAt, text: f.text, line: `- ${day(f.createdAt)} · remembered: ${f.text}`, bonus: 0.1 })),
    ...messages
      .filter((m) => m.role !== 'system' && m.text.trim())
      .map((m) => ({ at: m.createdAt, text: m.text, line: `- ${day(m.createdAt)} · ${m.role === 'user' ? 'the user' : 'you'}: ${excerpt(m.text, wanted)}`, bonus: 0 })),
  ];
  return past
    .map((p) => ({ ...p, score: score(p.text) }))
    .filter((p) => p.score >= Math.min(0.5, 1 / wanted.length + 0.01) || (wanted.length === 1 && p.score === 1))
    .sort((a, b) => b.score + b.bonus - (a.score + a.bonus) || b.at - a.at)
    .slice(0, 12)
    .map((p) => p.line)
    .join('\n');
}

/** The part of a long message around the first word that was asked for. */
function excerpt(text: string, stems: string[]): string {
  const line = text.replace(/\s+/g, ' ').trim();
  if (line.length <= 400) return line;
  const at = Math.min(...stems.map((s) => line.toLowerCase().indexOf(s)).filter((i) => i >= 0), line.length);
  const from = Math.max(0, Math.min(at, line.length) - 120);
  return `${from > 0 ? '…' : ''}${line.slice(from, from + 400)}…`;
}

export function describeTrigger(t: RoutineTrigger): string {
  if (t.kind === 'webhook') return 'when its webhook is called';
  if (t.kind === 'interval') return `every ${t.everyMinutes} min`;
  const hh = String(t.hour).padStart(2, '0');
  const mm = String(t.minute).padStart(2, '0');
  if (t.kind === 'daily') return `daily at ${hh}:${mm}`;
  if (t.kind === 'weekdays') return `weekdays at ${hh}:${mm}`;
  return `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][t.weekday]} at ${hh}:${mm}`;
}

export function describeTriggers(triggers: RoutineTrigger[]): string {
  return triggers.map(describeTrigger).join(', ') || 'no schedule';
}
