import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { clampLimit, type SignalConfig } from './config.js';
import type { SignalReader } from './types.js';
import type { Message } from './types.js';

const id = z.string().min(1).max(512);
const timestamp = z.number().int().nonnegative();

function result(value: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }],
  };
}

function failure(error: unknown) {
  const message = error instanceof Error ? error.message : 'Unknown error';
  return {
    content: [{ type: 'text' as const, text: `Signal query failed: ${message}` }],
    isError: true,
  };
}

const MAX_MESSAGE_RESULT_CHARS = 750_000;

function boundedMessages(messages: Message[]): { messages: Message[]; truncated: boolean } {
  const kept: Message[] = [];
  let size = 0;
  for (const message of messages) {
    const nextSize = JSON.stringify(message).length;
    if (kept.length > 0 && size + nextSize > MAX_MESSAGE_RESULT_CHARS) break;
    kept.push(message);
    size += nextSize;
  }
  return { messages: kept, truncated: kept.length < messages.length };
}

export function createServer(reader: SignalReader, config: Pick<SignalConfig, 'maxMessages' | 'maxConversations'>): McpServer {
  const server = new McpServer(
    { name: 'signal-mcp', version: '0.1.0' },
    {
      instructions: [
        'This server provides read-only access to the local user\'s private Signal Desktop messages.',
        'Use exact conversation IDs returned by signal_list_conversations.',
        'Keep retrievals narrowly scoped and do not reproduce private message content unless needed for the user\'s request.',
      ].join(' '),
    },
  );

  const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

  server.registerTool(
    'signal_list_conversations',
    {
      title: 'List Signal conversations',
      description: 'List recent direct and group Signal conversations. Returns metadata, never message bodies.',
      inputSchema: z.object({
        query: z.string().trim().min(1).max(200).optional().describe('Optional literal name substring'),
        kind: z.enum(['all', 'direct', 'group']).default('all'),
        limit: z.number().int().min(1).optional(),
      }),
      annotations: readOnly,
    },
    async ({ query, kind, limit }) => {
      try {
        const conversations = reader.listConversations(
          query,
          kind,
          clampLimit(limit, 25, config.maxConversations),
        );
        return result({ conversations, count: conversations.length });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'signal_get_messages',
    {
      title: 'Get Signal messages',
      description: 'Get a bounded chronological page of recent messages from one exact Signal conversation.',
      inputSchema: z.object({
        conversation_id: id.describe('Exact ID returned by signal_list_conversations'),
        before: timestamp.optional().describe('Exclusive Unix timestamp in milliseconds'),
        after: timestamp.optional().describe('Exclusive Unix timestamp in milliseconds'),
        limit: z.number().int().min(1).optional(),
      }).refine(({ before, after }) => before === undefined || after === undefined || after < before, {
        message: 'after must be less than before',
      }),
      annotations: readOnly,
    },
    async ({ conversation_id, before, after, limit }) => {
      try {
        const conversation = reader.getConversation(conversation_id);
        if (!conversation) return result({ conversation: null, messages: [], count: 0 });
        const found = reader.getMessages({
          conversationId: conversation_id,
          before,
          after,
          limit: clampLimit(limit, 50, config.maxMessages),
        });
        const { messages, truncated } = boundedMessages(found);
        return result({ conversation, messages, count: messages.length, truncated });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'signal_search_messages',
    {
      title: 'Search Signal messages',
      description: 'Search message bodies for a literal substring, optionally within one exact conversation or date range.',
      inputSchema: z.object({
        query: z.string().trim().min(1).max(500),
        conversation_id: id.optional(),
        before: timestamp.optional(),
        after: timestamp.optional(),
        limit: z.number().int().min(1).optional(),
      }).refine(({ before, after }) => before === undefined || after === undefined || after < before, {
        message: 'after must be less than before',
      }),
      annotations: readOnly,
    },
    async ({ query, conversation_id, before, after, limit }) => {
      try {
        if (conversation_id && !reader.getConversation(conversation_id)) {
          return result({ messages: [], count: 0 });
        }
        const found = reader.getMessages({
          conversationId: conversation_id,
          query,
          before,
          after,
          limit: clampLimit(limit, 50, config.maxMessages),
        });
        const { messages, truncated } = boundedMessages(found);
        return result({ messages, count: messages.length, truncated });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'signal_get_message',
    {
      title: 'Get one Signal message',
      description: 'Retrieve one exact message, including quote and attachment metadata, from an exact conversation.',
      inputSchema: z.object({
        conversation_id: id,
        message_id: id,
      }),
      annotations: readOnly,
    },
    async ({ conversation_id, message_id }) => {
      try {
        return result({ message: reader.getMessage(conversation_id, message_id) });
      } catch (error) {
        return failure(error);
      }
    },
  );

  return server;
}
