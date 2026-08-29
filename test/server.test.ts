import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { createServer } from '../src/server.js';
import type { Conversation, Message, MessageQuery, SignalReader } from '../src/types.js';

const conversation: Conversation = {
  id: 'conversation-1', name: 'Test chat', type: 'private',
  approximateMemberCount: null, lastActivityAt: 1_700_000_000_000,
};

const message: Message = {
  id: 'message-1', rowId: 1, conversationId: conversation.id, sentAt: 1_700_000_000_000,
  receivedAt: null, direction: 'incoming', sender: { serviceId: 'service-1', name: 'Test person' },
  body: 'hello world', quote: null, attachments: [],
};

class FakeReader implements SignalReader {
  lastQuery: MessageQuery | undefined;
  lastConversationLimit: number | undefined;
  listConversations(_query?: string, _kind?: 'all' | 'direct' | 'group', limit?: number): Conversation[] {
    this.lastConversationLimit = limit;
    return [conversation];
  }
  getConversation(id: string): Conversation | null { return id === conversation.id ? conversation : null; }
  getMessages(query: MessageQuery) { this.lastQuery = query; return { messages: [message], hasMore: false }; }
  getMessage(conversationId: string, messageId: string): Message | null {
    return conversationId === conversation.id && messageId === message.id ? message : null;
  }
  close(): void {}
}

test('MCP tools advertise and enforce retrieval limits', async () => {
  const reader = new FakeReader();
  const server = createServer(reader, { maxMessages: 10, maxConversations: 5 });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  const listed = await client.listTools();
  assert.deepEqual(listed.tools.map((tool) => tool.name), [
    'signal_list_conversations',
    'signal_get_messages',
    'signal_search_messages',
    'signal_get_message',
  ]);
  const getMessagesTool = listed.tools.find((tool) => tool.name === 'signal_get_messages');
  const listConversationsTool = listed.tools.find((tool) => tool.name === 'signal_list_conversations');
  assert.equal((getMessagesTool?.inputSchema.properties?.limit as { maximum?: number }).maximum, 10);
  assert.equal((getMessagesTool?.inputSchema.properties?.limit as { default?: number }).default, 10);
  assert.equal((listConversationsTool?.inputSchema.properties?.limit as { maximum?: number }).maximum, 5);
  assert.equal((listConversationsTool?.inputSchema.properties?.limit as { default?: number }).default, 5);

  const response = await client.callTool({
    name: 'signal_get_messages',
    arguments: { conversation_id: conversation.id, limit: 10 },
  });
  assert.equal(response.isError, undefined);
  assert.equal(reader.lastQuery?.limit, 10);
  assert.equal(reader.lastQuery?.direction, 'older');
  const content = response.content[0];
  assert.equal(content.type, 'text');
  if (content.type === 'text') {
    assert.deepEqual(JSON.parse(content.text), {
      conversation: {
        id: conversation.id,
        name: conversation.name,
        type: 'direct',
        lastActivityAt: conversation.lastActivityAt,
      },
      messages: [{
        id: message.id,
        sentAt: message.sentAt,
        direction: message.direction,
        sender: message.sender,
        body: message.body,
      }],
      hasMore: false,
    });
  }

  await client.close();
  await server.close();
});

test('not-found and search responses use compact contextual fields', async () => {
  const reader = new FakeReader();
  const server = createServer(reader, { maxMessages: 10, maxConversations: 5 });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  const missing = await client.callTool({
    name: 'signal_get_messages', arguments: { conversation_id: 'missing' },
  });
  const missingContent = missing.content[0];
  assert.equal(missing.isError, true);
  assert.equal(missingContent.type, 'text');
  if (missingContent.type === 'text') {
    assert.deepEqual(JSON.parse(missingContent.text), { error: 'Conversation not found' });
  }

  const missingSearch = await client.callTool({
    name: 'signal_search_messages',
    arguments: { query: 'hello', conversation_id: 'missing' },
  });
  assert.equal(missingSearch.isError, true);
  const missingSearchContent = missingSearch.content[0];
  assert.equal(missingSearchContent.type, 'text');
  if (missingSearchContent.type === 'text') {
    assert.deepEqual(JSON.parse(missingSearchContent.text), { error: 'Conversation not found' });
  }

  const globalSearch = await client.callTool({
    name: 'signal_search_messages',
    arguments: { query: 'hello', direction: 'newer', after: 1 },
  });
  assert.equal(reader.lastQuery?.query, 'hello');
  assert.equal(reader.lastQuery?.direction, 'newer');
  const globalContent = globalSearch.content[0];
  assert.equal(globalContent.type, 'text');
  if (globalContent.type === 'text') {
    const parsed = JSON.parse(globalContent.text);
    assert.equal(parsed.messages[0].conversationId, conversation.id);
    assert.equal('rowId' in parsed.messages[0], false);
    assert.equal('attachments' in parsed.messages[0], false);
    assert.equal('quote' in parsed.messages[0], false);
  }

  const scopedSearch = await client.callTool({
    name: 'signal_search_messages',
    arguments: { query: 'hello', conversation_id: conversation.id },
  });
  const scopedContent = scopedSearch.content[0];
  assert.equal(scopedContent.type, 'text');
  if (scopedContent.type === 'text') {
    const parsed = JSON.parse(scopedContent.text);
    assert.equal('conversationId' in parsed.messages[0], false);
  }

  await client.close();
  await server.close();
});

test('pagination emits compact cursors and accepts legacy cursors', async () => {
  const reader = new FakeReader();
  reader.getMessages = (query: MessageQuery) => {
    reader.lastQuery = query;
    return { messages: [message], hasMore: true };
  };
  const server = createServer(reader, { maxMessages: 10, maxConversations: 5 });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  const response = await client.callTool({
    name: 'signal_get_messages', arguments: { conversation_id: conversation.id },
  });
  const content = response.content[0];
  assert.equal(content.type, 'text');
  if (content.type === 'text') {
    const parsed = JSON.parse(content.text);
    const decoded = JSON.parse(Buffer.from(parsed.nextCursor, 'base64url').toString('utf8'));
    assert.deepEqual(decoded, [message.sentAt, message.rowId]);
  }

  const legacyCursor = Buffer.from(JSON.stringify({
    receivedAt: message.sentAt,
    rowId: message.rowId,
  })).toString('base64url');
  await client.callTool({
    name: 'signal_get_messages',
    arguments: { conversation_id: conversation.id, cursor: legacyCursor },
  });
  assert.deepEqual(reader.lastQuery?.cursor, { receivedAt: message.sentAt, rowId: message.rowId });

  await client.close();
  await server.close();
});

test('invalid cursors are rejected as invalid tool arguments', async () => {
  const reader = new FakeReader();
  const server = createServer(reader, { maxMessages: 10, maxConversations: 5 });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  const response = await client.callTool({
    name: 'signal_get_messages',
    arguments: { conversation_id: conversation.id, cursor: 'not-a-cursor' },
  });
  assert.equal(response.isError, true);
  const content = response.content[0];
  assert.equal(content.type, 'text');
  if (content.type === 'text') assert.match(content.text, /invalid cursor/i);
  assert.equal(reader.lastQuery, undefined);

  await client.close();
  await server.close();
});

test('conversation lists expose pagination and normalized types', async () => {
  const reader = new FakeReader();
  reader.listConversations = (_query, _kind, limit) => {
    reader.lastConversationLimit = limit;
    return Array.from({ length: 6 }, (_, index) => ({
      ...conversation,
      id: `conversation-${index}`,
    }));
  };
  const server = createServer(reader, { maxMessages: 10, maxConversations: 5 });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  const response = await client.callTool({ name: 'signal_list_conversations', arguments: {} });
  const content = response.content[0];
  assert.equal(content.type, 'text');
  if (content.type === 'text') {
    const parsed = JSON.parse(content.text);
    assert.equal(parsed.conversations.length, 5);
    assert.equal(parsed.conversations[0].type, 'direct');
    assert.equal(parsed.hasMore, true);
  }
  assert.equal(reader.lastConversationLimit, 6);

  await client.close();
  await server.close();
});

test('single-message results omit null, empty, false, and internal metadata', async () => {
  const reader = new FakeReader();
  reader.getMessage = () => ({
    ...message,
    receivedAt: message.sentAt + 1,
    sender: { serviceId: null, name: 'Unknown sender' },
    body: null,
    quote: { authorServiceId: null, authorName: 'Quoted person', text: null },
    attachments: [
      {
        isViewOnce: false,
        contentType: null,
        fileName: 'note.txt',
        size: null,
        duration: 0,
        downloaded: false,
      },
      { isViewOnce: true },
    ],
  });
  const server = createServer(reader, { maxMessages: 10, maxConversations: 5 });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  const response = await client.callTool({
    name: 'signal_get_message',
    arguments: { conversation_id: conversation.id, message_id: message.id },
  });
  const content = response.content[0];
  assert.equal(content.type, 'text');
  if (content.type === 'text') {
    assert.deepEqual(JSON.parse(content.text), {
      message: {
        id: message.id,
        sentAt: message.sentAt,
        receivedAt: message.sentAt + 1,
        direction: message.direction,
        sender: { name: 'Unknown sender' },
        quote: { authorName: 'Quoted person' },
        attachments: [{ fileName: 'note.txt', duration: 0 }, { isViewOnce: true }],
      },
    });
  }

  await client.close();
  await server.close();
});

test('wire-oversized first messages are skipped with a progress cursor', async () => {
  const reader = new FakeReader();
  const huge = { ...message, body: '"'.repeat(400_000) };
  reader.getMessages = (query: MessageQuery) => {
    reader.lastQuery = query;
    return { messages: [huge], hasMore: false };
  };
  const server = createServer(reader, { maxMessages: 10, maxConversations: 5 });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  const response = await client.callTool({
    name: 'signal_get_messages', arguments: { conversation_id: conversation.id },
  });
  const content = response.content[0];
  assert.equal(content.type, 'text');
  if (content.type === 'text') {
    const parsed = JSON.parse(content.text);
    assert.deepEqual(parsed.messages, []);
    assert.equal(parsed.sizeTruncated, true);
    assert.equal(parsed.hasMore, true);
    assert.equal(typeof parsed.nextCursor, 'string');
    const decoded = JSON.parse(Buffer.from(parsed.nextCursor, 'base64url').toString('utf8'));
    assert.deepEqual(decoded, [huge.sentAt, huge.rowId]);
  }

  await client.close();
  await server.close();
});

test('tool failures never disclose raw error details', async () => {
  const reader = new FakeReader();
  reader.getMessage = () => { throw new Error('SQL failed at C:\\Users\\private\\db.sqlite'); };
  const server = createServer(reader, { maxMessages: 10, maxConversations: 5 });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  const response = await client.callTool({
    name: 'signal_get_message',
    arguments: { conversation_id: conversation.id, message_id: message.id },
  });
  assert.equal(response.isError, true);
  const content = response.content[0];
  assert.equal(content.type, 'text');
  if (content.type === 'text') assert.equal(content.text, 'Signal query failed');

  await client.close();
  await server.close();
});
