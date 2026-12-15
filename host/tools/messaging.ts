// Talking in the conversation.
import { existsSync } from 'node:fs';
// Type-only on the way back (scheduler imports Runner as a type), so this is not a runtime cycle.
import { boxPath, str, type Tool } from './core.ts';

export const MESSAGING_TOOLS: Tool[] = [
  {
    schema: {
      name: 'SendMessage',
      description:
        'Send the user a message while you are still working: that you have started something long, what you have found so far, or a picture. Your last reply of the turn reaches them by itself, without this.',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'Markdown message shown in the chat.' },
          images: {
            type: 'array',
            description: 'Images from your box to show inside this message.',
            items: { type: 'string' },
          },
        },
        required: ['text'],
      },
    },
    async run(ctx, args) {
      const text = str(args.text).trim();
      // Only what is in the box: a path anywhere else would show, and confirm the existence of, any file here.
      const images = (Array.isArray(args.images) ? args.images : [])
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        .map((path) => ({ path: boxPath(ctx, path) }))
        .filter((image) => existsSync(image.path));
      if (!text && images.length === 0) return { output: 'Nothing sent: text was empty.', isError: true };
      ctx.sendMessage(text, images);
      return { output: `Delivered${images.length ? ` with ${images.length} image(s)` : ''}. If that was the result, you are done: end your turn. If not, carry on.` };
    },
  },

  {
    schema: {
      name: 'ReactToMessage',
      description: 'Put an emoji reaction on a message in this chat.',
      parameters: {
        type: 'object',
        properties: {
          message_id: { type: 'string', description: 'Id of the message to react to; omit for the latest user message.' },
          emoji: { type: 'string', description: 'A single emoji.' },
        },
        required: ['emoji'],
      },
    },
    async run(ctx, args) {
      const transcript = ctx.store.transcript(ctx.conversationId);
      const target = str(args.message_id)
        ? transcript.find((m) => m.id === str(args.message_id))
        : [...transcript].reverse().find((m) => m.role === 'user');
      if (!target) return { output: 'No such message.', isError: true };
      const reactions = [...new Set([...(target.reactions ?? []), str(args.emoji)])];
      ctx.store.updateMessage(ctx.conversationId, target.id, { reactions });
      ctx.emit({ type: 'message.patch', agentId: ctx.conversationId, messageId: target.id, reactions });
      return { output: 'Reaction added.' };
    },
  },
];
