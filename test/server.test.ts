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
  listConversations(): Conversation[] { return [conversation]; }
  getConversation(id: string): Conversation | null { return id === conversation.id ? conversation : null; }
  getMessages(query: MessageQuery) { this.lastQuery = query; return { messages: [message], hasMore: false }; }
  getMessage(conversationId: string, messageId: string): Message | null {
    return conversationId === conversation.id && messageId === message.id ? message : null;
  }
  close(): void {}
}

test('MCP tools list conversations and clamp retrieval limits', async () => {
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

  const response = await client.callTool({
    name: 'signal_get_messages',
    arguments: { conversation_id: conversation.id, limit: 999 },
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
        type: conversation.type,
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
  assert.equal(missingContent.type, 'text');
  if (missingContent.type === 'text') {
    assert.deepEqual(JSON.parse(missingContent.text), { messages: [], hasMore: false });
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

test('an oversized first message is never returned', async () => {
  const reader = new FakeReader();
  const huge = { ...message, body: 'x'.repeat(800_000) };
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
