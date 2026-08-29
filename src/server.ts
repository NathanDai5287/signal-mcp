import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { clampLimit, type SignalConfig } from './config.js';
import type { SignalReader } from './types.js';
import type { Attachment, Conversation, Message, MessageCursor } from './types.js';

const id = z.string().min(1).max(128).regex(/^[A-Za-z0-9._:+/=-]+$/, 'invalid Signal identifier');
const timestamp = z.number().int().nonnegative();
const cursorSchema = z.string().min(1).max(256).refine((value) => {
  try {
    decodeCursor(value);
    return true;
  } catch {
    return false;
  }
}, 'invalid cursor');
const MAX_TOOL_RESULT_BYTES = 750_000;

function toolResultByteLength(serialized: string): number {
  return Buffer.byteLength(JSON.stringify({
    content: [{ type: 'text', text: serialized }],
  }), 'utf8');
}

function result(value: unknown) {
  const serialized = JSON.stringify(value);
  if (toolResultByteLength(serialized) > MAX_TOOL_RESULT_BYTES) {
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

function conversationNotFound() {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify({ error: 'Conversation not found' }) }],
    isError: true,
  };
}

function compactConversation(conversation: Conversation) {
  return {
    id: conversation.id,
    name: conversation.name,
    type: conversation.type === 'private' ? 'direct' : conversation.type,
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
): { messages: Message[]; sizeTruncated: boolean; cursorBoundary?: Message } {
  const ordered = direction === 'older' ? [...messages].reverse() : messages;
  const candidateFor = (count: number): Message[] => {
    const candidate = ordered.slice(0, count);
    return direction === 'older' ? candidate.reverse() : candidate;
  };
  const fits = (count: number): boolean => {
    const candidate = candidateFor(count);
    const boundary = direction === 'older' ? candidate[0] : candidate.at(-1);
    const payload = {
      ...envelope,
      messages: candidate.map((item) => compactMessage(item, includeConversationId)),
      hasMore: true,
      sizeTruncated: true,
      nextCursor: boundary ? encodeCursor(boundary) : undefined,
    };
    return toolResultByteLength(JSON.stringify(payload)) <= MAX_TOOL_RESULT_BYTES;
  };

  let low = 0;
  let high = ordered.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(middle)) low = middle;
    else high = middle - 1;
  }
  const kept = candidateFor(low);
  const sizeTruncated = kept.length < messages.length;
  const cursorBoundary = kept.length
    ? (direction === 'older' ? kept[0] : kept.at(-1))
    : ordered[0];
  return { messages: kept, sizeTruncated, cursorBoundary };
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
      description: 'List recent direct and group Signal conversations. Returns metadata, never message bodies. If hasMore is true, raise limit up to its advertised maximum; rows beyond that configured cap are unavailable.',
      inputSchema: z.object({
        query: z.string().trim().min(1).max(200).optional().describe('Optional literal name substring'),
        kind: z.enum(['all', 'direct', 'group']).default('all').describe('Conversation kind; returned type uses direct or group'),
        limit: z.number().int().min(1).max(config.maxConversations)
          .default(Math.min(25, config.maxConversations))
          .describe(`Maximum conversations to return (default ${Math.min(25, config.maxConversations)}, max ${config.maxConversations})`),
      }),
      annotations: readOnly,
    },
    async ({ query, kind, limit }) => {
      try {
        const requestedLimit = clampLimit(limit, 25, config.maxConversations);
        const conversations = reader.listConversations(
          query,
          kind,
          requestedLimit + 1,
        );
        return result({
          conversations: conversations.slice(0, requestedLimit).map(compactConversation),
          hasMore: conversations.length > requestedLimit,
        });
      } catch {
        return failure();
      }
    },
  );

  server.registerTool(
    'signal_get_messages',
    {
      title: 'Get Signal messages',
      description: 'Get a bounded chronological page from one exact Signal conversation. Null, empty, and default fields are omitted; scoped messages omit conversationId. sizeTruncated and nextCursor appear only when more data exists.',
      inputSchema: z.object({
        conversation_id: id.describe('Exact ID returned by signal_list_conversations'),
        before: timestamp.optional().describe('Exclusive Unix timestamp in milliseconds'),
        after: timestamp.optional().describe('Exclusive Unix timestamp in milliseconds'),
        cursor: cursorSchema.optional().describe('Opaque cursor returned by the previous page'),
        direction: z.enum(['older', 'newer']).default('older'),
        limit: z.number().int().min(1).max(config.maxMessages)
          .default(Math.min(50, config.maxMessages))
          .describe(`Maximum messages to return (default ${Math.min(50, config.maxMessages)}, max ${config.maxMessages})`),
      }).refine(({ before, after }) => before === undefined || after === undefined || after < before, {
        message: 'after must be less than before',
      }),
      annotations: readOnly,
    },
    async ({ conversation_id, before, after, cursor, direction, limit }) => {
      try {
        const conversation = reader.getConversation(conversation_id);
        if (!conversation) return conversationNotFound();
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
        const { messages, sizeTruncated, cursorBoundary } = boundedMessages(page.messages, direction, envelope, false);
        const hasMore = page.hasMore || sizeTruncated;
        return result({
          conversation: compactedConversation,
          messages: messages.map((message) => compactMessage(message, false)),
          hasMore,
          sizeTruncated: sizeTruncated || undefined,
          nextCursor: hasMore && cursorBoundary ? encodeCursor(cursorBoundary) : undefined,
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
      description: 'Search message bodies for a literal substring, preferably within one exact conversation or date range. Null, empty, and default fields are omitted; scoped messages omit conversationId. sizeTruncated and nextCursor appear only when more data exists.',
      inputSchema: z.object({
        query: z.string().trim().min(1).max(500),
        conversation_id: id.optional().describe('Exact ID returned by signal_list_conversations; omit only for global search'),
        before: timestamp.optional().describe('Exclusive Unix timestamp in milliseconds; must be greater than after'),
        after: timestamp.optional().describe('Exclusive Unix timestamp in milliseconds; must be less than before'),
        cursor: cursorSchema.optional().describe('Opaque cursor returned by the previous page'),
        direction: z.enum(['older', 'newer']).default('older'),
        limit: z.number().int().min(1).max(config.maxMessages)
          .default(Math.min(50, config.maxMessages))
          .describe(`Maximum messages to return (default ${Math.min(50, config.maxMessages)}, max ${config.maxMessages})`),
      }).refine(({ before, after }) => before === undefined || after === undefined || after < before, {
        message: 'after must be less than before',
      }),
      annotations: readOnly,
    },
    async ({ query, conversation_id, before, after, cursor, direction, limit }) => {
      try {
        if (conversation_id && !reader.getConversation(conversation_id)) {
          return conversationNotFound();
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
        const { messages, sizeTruncated, cursorBoundary } = boundedMessages(
          page.messages,
          direction,
          envelope,
          includeConversationId,
        );
        const hasMore = page.hasMore || sizeTruncated;
        return result({
          messages: messages.map((message) => compactMessage(message, includeConversationId)),
          hasMore,
          sizeTruncated: sizeTruncated || undefined,
          nextCursor: hasMore && cursorBoundary ? encodeCursor(cursorBoundary) : undefined,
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
      description: 'Retrieve one exact message, including quote and attachment metadata, from an exact conversation. Null, empty, default, internal, and redundant conversation fields are omitted.',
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
