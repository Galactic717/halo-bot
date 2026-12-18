import { readTrigger } from './triggers.ts';
import type { Agent, Routine, RoutineTrigger } from './types.ts';

export interface PortableSkill {
  file: string;
  body: string;
}

export interface PortableBot {
  kind: 'halo-bot';
  version: 1;
  agent: Pick<Agent, 'name' | 'title' | 'description' | 'avatar'> & {
    model?: string;
    personaId?: string;
    persona?: string;
    /** It travels; the sites it may open are the user's and do not. A file can make a bot ask, not let it go. */
    asksBeforeNewSites?: boolean;
  };
  memory: string;
  skills: PortableSkill[];
  routines: { name: string; prompt: string; triggers: RoutineTrigger[]; enabled: boolean }[];
}

export function buildPortableBot(input: {
  agent: Agent;
  memory: string;
  skills: PortableSkill[];
  routines: Routine[];
}): PortableBot {
  return {
    kind: 'halo-bot',
    version: 1,
    agent: {
      name: input.agent.name,
      title: input.agent.title,
      description: input.agent.description,
      avatar: { color: input.agent.avatar.color, face: input.agent.avatar.face },
      ...(input.agent.model ? { model: input.agent.model } : {}),
      // The voice travels with the bot: a persona is most of what makes an exported bot recognisable.
      ...(input.agent.personaId ? { personaId: input.agent.personaId } : {}),
      ...(input.agent.persona ? { persona: input.agent.persona } : {}),
      ...(input.agent.asksBeforeNewSites ? { asksBeforeNewSites: true } : {}),
    },
    memory: input.memory,
    skills: input.skills,
    routines: input.routines.map((routine) => ({
      name: routine.name,
      prompt: routine.prompt,
      triggers: routine.triggers,
      enabled: routine.enabled,
    })),
  };
}

/** Returns null for anything that is not a Halo bot file, so a bad import fails loudly but safely. */
export function parsePortableBot(raw: unknown): PortableBot | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  if (value.kind !== 'halo-bot') return null;

  const agent = value.agent as Record<string, unknown> | undefined;
  if (!agent || typeof agent.name !== 'string' || agent.name.trim().length === 0) return null;

  const skills = Array.isArray(value.skills)
    ? (value.skills as Record<string, unknown>[])
        .filter((skill) => typeof skill?.file === 'string' && typeof skill?.body === 'string')
        // A recipe is a markdown file. Anything else in here is somebody trying to place a file.
        .filter((skill) => /^[\p{L}\p{N} _-]+\.md$/u.test(String(skill.file)))
        .map((skill) => ({ file: String(skill.file), body: String(skill.body) }))
    : [];

  const routines = Array.isArray(value.routines)
    ? (value.routines as Record<string, unknown>[])
        .filter((routine) => typeof routine?.name === 'string' && Array.isArray(routine.triggers))
        .map((routine) => ({
          name: String(routine.name),
          prompt: String(routine.prompt ?? ''),
          triggers: (routine.triggers as unknown[]).map(readTrigger).filter((t): t is RoutineTrigger => t !== undefined),
          enabled: routine.enabled !== false,
        }))
        .filter((routine) => routine.triggers.length > 0)
    : [];

  return {
    kind: 'halo-bot',
    version: 1,
    agent: {
      name: String(agent.name),
      title: String(agent.title ?? ''),
      description: String(agent.description ?? ''),
      avatar: {
        color: String((agent.avatar as Record<string, unknown>)?.color ?? 'blue'),
        face: Number((agent.avatar as Record<string, unknown>)?.face ?? 0),
      },
      ...(typeof agent.model === 'string' && agent.model ? { model: agent.model } : {}),
      ...(typeof agent.personaId === 'string' && agent.personaId ? { personaId: agent.personaId } : {}),
      ...(typeof agent.persona === 'string' && agent.persona ? { persona: agent.persona } : {}),
      ...(agent.asksBeforeNewSites === true ? { asksBeforeNewSites: true } : {}),
    },
    memory: typeof value.memory === 'string' ? value.memory : '',
    skills,
    routines,
  };
}
