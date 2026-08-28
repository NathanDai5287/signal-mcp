import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { clampLimit, type SignalConfig } from './config.js';
import type { SignalReader } from './types.js';
import type { Attachment, Conversation, Message, MessageCursor } from './types.js';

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

function compactConversation(conversation: Conversation) {
  return {
    id: conversation.id,
    name: conversation.name,
    type: conversation.type,
    approximateMemberCount: conversation.approximateMemberCount ?? undefined,
    lastActivityAt: conversation.lastActivityAt ?? undefined,
  };
}

function compactAttachment(attachment: Attachment) {
  if (attachment.isViewOnce) return { isViewOnce: true };
  return {
    contentType: attachment.contentType ?? undefined,
    fileName: attachment.fileName ?? undefined,
    size: attachment.size ?? undefined,
    duration: attachment.duration ?? undefined,
    downloaded: attachment.downloaded || undefined,
  };
}

function compactMessage(message: Message, includeConversationId: boolean) {
  const quote = message.quote ? {
    authorServiceId: message.quote.authorServiceId ?? undefined,
    authorName: message.quote.authorName ?? undefined,
    text: message.quote.text ?? undefined,
  } : undefined;
  return {
    id: message.id,
    conversationId: includeConversationId ? message.conversationId : undefined,
    sentAt: message.sentAt,
    receivedAt: message.receivedAt ?? undefined,
    direction: message.direction,
    sender: {
      serviceId: message.sender.serviceId ?? undefined,
      name: message.sender.name,
    },
    body: message.body ?? undefined,
    quote,
    attachments: message.attachments.length
      ? message.attachments.map(compactAttachment)
      : undefined,
  };
}

function encodeCursor(message: Message): string {
  const cursor = [message.receivedAt ?? message.sentAt, message.rowId];
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function decodeCursor(value: string | undefined): MessageCursor | undefined {
  if (!value) return undefined;
  try {
    const decoded = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as
      | [unknown, unknown]
      | Partial<MessageCursor>;
    const receivedAt = Array.isArray(decoded) ? decoded[0] : decoded.receivedAt;
    const rowId = Array.isArray(decoded) ? decoded[1] : decoded.rowId;
    if (!Number.isSafeInteger(receivedAt) || Number(receivedAt) < 0 ||
        !Number.isSafeInteger(rowId) || Number(rowId) < 0) {
      throw new Error('invalid cursor');
    }
    return { receivedAt: Number(receivedAt), rowId: Number(rowId) };
  } catch {
    throw new Error('invalid cursor');
  }
}

function boundedMessages(
  messages: Message[],
  direction: 'older' | 'newer',
  envelope: Record<string, unknown>,
  includeConversationId: boolean,
): { messages: Message[]; sizeTruncated: boolean } {
  const kept: Message[] = [];
  const ordered = direction === 'older' ? [...messages].reverse() : messages;
  for (const message of ordered) {
    const candidate = direction === 'older' ? [message, ...kept] : [...kept, message];
    const boundary = direction === 'older' ? candidate[0] : candidate.at(-1);
    const payload = {
      ...envelope,
      messages: candidate.map((item) => compactMessage(item, includeConversationId)),
      hasMore: true,
      sizeTruncated: true,
      nextCursor: boundary ? encodeCursor(boundary) : undefined,
    };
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
        return result({ conversations: conversations.map(compactConversation) });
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
        if (!conversation) return result({ messages: [], hasMore: false });
        const page = reader.getMessages({
          conversationId: conversation_id,
          before,
          after,
          cursor: decodeCursor(cursor),
          direction,
          limit: clampLimit(limit, 50, config.maxMessages),
        });
        const compactedConversation = compactConversation(conversation);
        const envelope = { conversation: compactedConversation, hasMore: page.hasMore };
        const { messages, sizeTruncated } = boundedMessages(page.messages, direction, envelope, false);
        const boundary = direction === 'older' ? messages[0] : messages.at(-1);
        const hasMore = page.hasMore || sizeTruncated;
        return result({
          conversation: compactedConversation,
          messages: messages.map((message) => compactMessage(message, false)),
          hasMore,
          sizeTruncated: sizeTruncated || undefined,
          nextCursor: hasMore && boundary ? encodeCursor(boundary) : undefined,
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
          return result({ messages: [], hasMore: false });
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
        const includeConversationId = conversation_id === undefined;
        const envelope = { hasMore: page.hasMore };
        const { messages, sizeTruncated } = boundedMessages(
          page.messages,
          direction,
          envelope,
          includeConversationId,
        );
        const boundary = direction === 'older' ? messages[0] : messages.at(-1);
        const hasMore = page.hasMore || sizeTruncated;
        return result({
          messages: messages.map((message) => compactMessage(message, includeConversationId)),
          hasMore,
          sizeTruncated: sizeTruncated || undefined,
          nextCursor: hasMore && boundary ? encodeCursor(boundary) : undefined,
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
        const message = reader.getMessage(conversation_id, message_id);
        return result({ message: message ? compactMessage(message, false) : null });
      } catch {
        return failure();
      }
    },
  );

  return server;
}
