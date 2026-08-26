import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { createServer } from '../src/server.js';
import type { Conversation, Message, MessageQuery, SignalReader } from '../src/types.js';

const conversation: Conversation = {
  id: 'conversation-1', name: 'Test chat', type: 'private', serviceId: 'service-1',
  groupId: null, memberCount: null, lastActivityAt: 1_700_000_000_000,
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
  getMessages(query: MessageQuery): Message[] { this.lastQuery = query; return [message]; }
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
  const content = response.content[0];
  assert.equal(content.type, 'text');
  if (content.type === 'text') assert.match(content.text, /hello world/);

  await client.close();
  await server.close();
});
