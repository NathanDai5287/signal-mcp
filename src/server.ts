import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { clampLimit, type SignalConfig } from './config.js';
import type { SignalReader } from './types.js';
import type { Message, MessageCursor } from './types.js';

const id = z.string().min(1).max(128).regex(/^[A-Za-z0-9._:+/=-]+$/, 'invalid Signal identifier');
const timestamp = z.number().int().nonnegative();
const cursorSchema = z.string().min(1).max(256);
const MAX_TOOL_RESULT_BYTES = 750_000;

function result(value: unknown) {
  const serialized = JSON.stringify(value);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_TOOL_RESULT_BYTES) {
    return {
      content: [{ type: 'text' as const, text: JSON.stringify({ error: 'Result exceeded the server response limit' }) }],
      isError: true,
    };
  }
  return {
    content: [{ type: 'text' as const, text: serialized }],
  };
}

function failure() {
  return {
    content: [{ type: 'text' as const, text: 'Signal query failed' }],
    isError: true,
  };
}

function encodeCursor(message: Message): string {
  const cursor: MessageCursor = { receivedAt: message.receivedAt ?? message.sentAt, rowId: message.rowId };
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function decodeCursor(value: string | undefined): MessageCursor | undefined {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Partial<MessageCursor>;
    if (!Number.isSafeInteger(parsed.receivedAt) || parsed.receivedAt! < 0 ||
        !Number.isSafeInteger(parsed.rowId) || parsed.rowId! < 0) {
      throw new Error('invalid cursor');
    }
    return { receivedAt: parsed.receivedAt!, rowId: parsed.rowId! };
  } catch {
    throw new Error('invalid cursor');
  }
}

function boundedMessages(
  messages: Message[],
  direction: 'older' | 'newer',
  envelope: Record<string, unknown>,
): { messages: Message[]; sizeTruncated: boolean } {
  const kept: Message[] = [];
  const ordered = direction === 'older' ? [...messages].reverse() : messages;
  for (const message of ordered) {
    const candidate = direction === 'older' ? [message, ...kept] : [...kept, message];
    const payload = { ...envelope, messages: candidate };
    if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > MAX_TOOL_RESULT_BYTES) break;
    if (direction === 'older') kept.unshift(message);
    else kept.push(message);
  }
  return { messages: kept, sizeTruncated: kept.length < messages.length };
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
      } catch {
        return failure();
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
        cursor: cursorSchema.optional().describe('Opaque cursor returned by the previous page'),
        direction: z.enum(['older', 'newer']).default('older'),
        limit: z.number().int().min(1).optional(),
      }).refine(({ before, after }) => before === undefined || after === undefined || after < before, {
        message: 'after must be less than before',
      }),
      annotations: readOnly,
    },
    async ({ conversation_id, before, after, cursor, direction, limit }) => {
      try {
        const conversation = reader.getConversation(conversation_id);
        if (!conversation) return result({
          conversation: null, messages: [], count: 0, hasMore: false, sizeTruncated: false, nextCursor: null,
        });
        const page = reader.getMessages({
          conversationId: conversation_id,
          before,
          after,
          cursor: decodeCursor(cursor),
          direction,
          limit: clampLimit(limit, 50, config.maxMessages),
        });
        const envelope = { conversation, count: 0, hasMore: page.hasMore, sizeTruncated: false, nextCursor: null };
        const { messages, sizeTruncated } = boundedMessages(page.messages, direction, envelope);
        const boundary = direction === 'older' ? messages[0] : messages.at(-1);
        return result({
          conversation,
          messages,
          count: messages.length,
          hasMore: page.hasMore || sizeTruncated,
          sizeTruncated,
          nextCursor: boundary ? encodeCursor(boundary) : null,
        });
      } catch {
        return failure();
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
        cursor: cursorSchema.optional().describe('Opaque cursor returned by the previous page'),
        direction: z.enum(['older', 'newer']).default('older'),
        limit: z.number().int().min(1).optional(),
      }).refine(({ before, after }) => before === undefined || after === undefined || after < before, {
        message: 'after must be less than before',
      }),
      annotations: readOnly,
    },
    async ({ query, conversation_id, before, after, cursor, direction, limit }) => {
      try {
        if (conversation_id && !reader.getConversation(conversation_id)) {
          return result({ messages: [], count: 0, hasMore: false, sizeTruncated: false, nextCursor: null });
        }
        const page = reader.getMessages({
          conversationId: conversation_id,
          query,
          before,
          after,
          cursor: decodeCursor(cursor),
          direction,
          limit: clampLimit(limit, 50, config.maxMessages),
        });
        const envelope = { count: 0, hasMore: page.hasMore, sizeTruncated: false, nextCursor: null };
        const { messages, sizeTruncated } = boundedMessages(page.messages, direction, envelope);
        const boundary = direction === 'older' ? messages[0] : messages.at(-1);
        return result({
          messages,
          count: messages.length,
          hasMore: page.hasMore || sizeTruncated,
          sizeTruncated,
          nextCursor: boundary ? encodeCursor(boundary) : null,
        });
      } catch {
        return failure();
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
      } catch {
        return failure();
      }
    },
  );

  return server;
}
