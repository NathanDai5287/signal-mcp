import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from '@signalapp/sqlcipher';
import { SignalDatabase } from '../src/signal-db.js';

const KEY = '12'.repeat(32);

function fixture(): { reader: SignalDatabase; cleanup: () => void } {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'signal-mcp-test-'));
  const databasePath = path.join(directory, 'fixture.sqlite');
  const db = new Database(databasePath);
  db.pragma(`key = "x'${KEY}'"`);
  db.pragma('cipher_compatibility = 4');
  db.exec(`
    CREATE TABLE conversations (
      id TEXT PRIMARY KEY, name TEXT, profileFullName TEXT, profileName TEXT, e164 TEXT,
      type TEXT, serviceId TEXT, groupId TEXT, members TEXT, active_at INTEGER
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY, conversationId TEXT, sent_at INTEGER, received_at INTEGER,
      type TEXT, sourceServiceId TEXT, body TEXT, hasAttachments INTEGER, json TEXT
    );
    CREATE TABLE message_attachments (
      messageId TEXT, editHistoryIndex INTEGER, attachmentType TEXT, orderInMessage INTEGER,
      contentType TEXT, fileName TEXT, size INTEGER, duration REAL, isViewOnce INTEGER, path TEXT
    );
  `);
  const insertConversation = db.prepare(`
    INSERT INTO conversations
      (id, name, profileFullName, profileName, e164, type, serviceId, groupId, members, active_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  insertConversation.run(['conversation-1', 'Fixture chat', null, null, '+15555550100', 'private', 'sender-1', null, null, 200]);
  insertConversation.run(['sender-conversation', null, null, null, '+15555550101', 'private', 'sender-legacy', null, null, null]);
  const insertMessage = db.prepare(`
    INSERT INTO messages
      (id, conversationId, sent_at, received_at, type, sourceServiceId, body, hasAttachments, json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  insertMessage.run(['message-1', 'conversation-1', 10, 100, 'incoming', 'sender-legacy', 'first', 1,
    JSON.stringify({ quote: { text: 'old quote', authorUuid: 'sender-legacy' } })]);
  insertMessage.run(['message-2', 'conversation-1', 20, 100, 'incoming', 'sender-legacy', 'second', 0, '{}']);
  insertMessage.run(['message-3', 'conversation-1', 30, 100, 'incoming', 'sender-legacy', 'third', 0, '{}']);
  insertMessage.run(['message-4', 'conversation-1', 40, 200, 'incoming', 'sender-legacy', '100%_literal', 0, '{}']);
  const insertAttachment = db.prepare(`
    INSERT INTO message_attachments
      (messageId, editHistoryIndex, attachmentType, orderInMessage, contentType, fileName, size, duration, isViewOnce, path)
    VALUES (?, ?, 'attachment', ?, ?, ?, ?, ?, ?, ?)`);
  insertAttachment.run(['message-1', 0, 0, 'image/jpeg', 'stale.jpg', 1, null, 0, 'stale']);
  insertAttachment.run(['message-1', -1, 0, 'image/png', 'current.png', 2, null, 0, 'current']);
  insertAttachment.run(['message-1', -1, 1, 'image/jpeg', 'secret.jpg', 3, null, 1, 'secret']);
  db.close();

  const reader = new SignalDatabase({
    databasePath,
    configPath: path.join(directory, 'unused-config'),
    localStatePath: path.join(directory, 'unused-state'),
    explicitKey: KEY,
    maxMessages: 200,
    maxConversations: 100,
  });
  return { reader, cleanup: () => fs.rmSync(directory, { recursive: true, force: true }) };
}

test('SignalDatabase pages tied timestamps without skipping rows', () => {
  const { reader, cleanup } = fixture();
  try {
    const first = reader.getMessages({ conversationId: 'conversation-1', direction: 'older', before: 200, limit: 2 });
    assert.deepEqual(first.messages.map((message) => message.id), ['message-2', 'message-3']);
    assert.equal(first.hasMore, true);
    const boundary = first.messages[0];
    const second = reader.getMessages({
      conversationId: 'conversation-1', direction: 'older', limit: 2,
      before: 200,
      cursor: { receivedAt: boundary.receivedAt!, rowId: boundary.rowId },
    });
    assert.deepEqual(second.messages.map((message) => message.id), ['message-1']);
    assert.equal(second.hasMore, false);
  } finally {
    reader.close();
    cleanup();
  }
});

test('SignalDatabase forward paging returns the first rows after the bound', () => {
  const { reader, cleanup } = fixture();
  try {
    const page = reader.getMessages({ conversationId: 'conversation-1', direction: 'newer', after: 100, limit: 1 });
    assert.deepEqual(page.messages.map((message) => message.id), ['message-4']);
    assert.equal(page.hasMore, false);
  } finally {
    reader.close();
    cleanup();
  }
});

test('SignalDatabase returns only current attachments, redacts view-once metadata, and reads legacy quotes', () => {
  const { reader, cleanup } = fixture();
  try {
    const message = reader.getMessage('conversation-1', 'message-1');
    assert.ok(message);
    assert.equal(message.quote?.authorServiceId, 'sender-legacy');
    assert.equal(message.quote?.authorName, null);
    assert.deepEqual(message.attachments, [
      { contentType: 'image/png', fileName: 'current.png', size: 2, duration: null, isViewOnce: false, downloaded: true },
      { isViewOnce: true },
    ]);
  } finally {
    reader.close();
    cleanup();
  }
});

test('SignalDatabase search treats LIKE metacharacters literally and does not expose E.164 fallback names', () => {
  const { reader, cleanup } = fixture();
  try {
    const page = reader.getMessages({ query: '%_', direction: 'older', limit: 10 });
    assert.deepEqual(page.messages.map((message) => message.id), ['message-4']);
    const unnamed = reader.getConversation('sender-conversation');
    assert.equal(unnamed?.name, 'Unnamed conversation');
  } finally {
    reader.close();
    cleanup();
  }
});

test('SignalDatabase lists conversations in activity order and closes idempotently', () => {
  const { reader, cleanup } = fixture();
  try {
    const conversations = reader.listConversations(undefined, 'direct', 10);
    assert.deepEqual(conversations.map((item) => item.id), ['conversation-1', 'sender-conversation']);
    assert.equal(conversations[0].lastActivityAt, 200);
    reader.close();
    reader.close();
  } finally {
    reader.close();
    cleanup();
  }
});
