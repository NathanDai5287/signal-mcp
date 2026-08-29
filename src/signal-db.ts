import fs from 'node:fs';
import Database from '@signalapp/sqlcipher';
import type { SignalConfig } from './config.js';
import { resolveSignalKey } from './signal-key.js';
import type { Attachment, Conversation, Message, MessagePage, MessageQuery, SignalReader } from './types.js';

type Row = Record<string, string | number | Uint8Array<ArrayBuffer> | null>;

function text(value: Row[string]): string | null {
  return typeof value === 'string' ? value : null;
}

function number(value: Row[string]): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function memberCount(members: string | null): number | null {
  if (!members) return null;
  return members.split(/\s+/).filter(Boolean).length;
}

export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

export class SignalDatabase implements SignalReader {
  readonly #db: Database;
  #closed = false;

  constructor(config: SignalConfig) {
    if (!fs.existsSync(config.databasePath)) throw new Error('Signal database was not found; is Signal Desktop installed?');
    let key = resolveSignalKey(config.explicitKey, config.configPath, config.localStatePath);
    this.#db = new Database(config.databasePath, { cacheStatements: true });
    try {
      this.#db.exec(`PRAGMA key = "x'${key}'";`);
      key = '';
      this.#db.pragma('cipher_compatibility = 4');
      this.#db.pragma('busy_timeout = 5000');
      this.#db.pragma('wal_autocheckpoint = 0');
      this.#db.pragma('trusted_schema = OFF');
      this.#db.pragma('query_only = ON');
      const tables = this.#db.prepare(`
        SELECT name FROM sqlite_master
         WHERE type = 'table' AND name IN ('conversations', 'messages', 'message_attachments')`).all<Row>();
      const tableNames = new Set(tables.map((row) => text(row.name)));
      if (!['conversations', 'messages', 'message_attachments'].every((name) => tableNames.has(name))) {
        throw new Error('Signal database schema is unsupported');
      }
      const requiredColumns: Record<string, string[]> = {
        conversations: ['id', 'name', 'profileFullName', 'profileName', 'type', 'members', 'serviceId', 'active_at'],
        messages: ['id', 'conversationId', 'sent_at', 'received_at', 'type', 'sourceServiceId', 'body', 'hasAttachments', 'json'],
        message_attachments: [
          'messageId', 'editHistoryIndex', 'attachmentType', 'orderInMessage', 'contentType',
          'fileName', 'size', 'duration', 'isViewOnce', 'path',
        ],
      };
      for (const [table, columns] of Object.entries(requiredColumns)) {
        const available = new Set(
          this.#db.prepare(`PRAGMA table_info(${table})`).all<Row>().map((row) => text(row.name)),
        );
        if (!columns.every((column) => available.has(column))) {
          throw new Error('Signal database schema is unsupported');
        }
      }
      const queryOnly = this.#db.pragma('query_only', { simple: true });
      if (queryOnly !== 1) throw new Error('Could not enforce SQLite query-only mode');
    } catch (error) {
      this.#db.close();
      this.#closed = true;
      throw error;
    } finally {
      key = '';
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#db.close();
    this.#closed = true;
  }

  listConversations(query: string | undefined, kind: 'all' | 'direct' | 'group', limit: number): Conversation[] {
    const clauses: string[] = ["c.type IN ('private', 'group')"];
    const params: Array<string | number> = [];
    if (query) {
      clauses.push("COALESCE(NULLIF(c.name, ''), NULLIF(c.profileFullName, ''), NULLIF(c.profileName, ''), '') LIKE ? ESCAPE '\\'");
      params.push(`%${escapeLike(query)}%`);
    }
    if (kind === 'direct') clauses.push("c.type = 'private'");
    if (kind === 'group') clauses.push("c.type = 'group'");
    params.push(limit);
    const rows = this.#db.prepare(`
      SELECT c.id, COALESCE(NULLIF(c.name, ''), NULLIF(c.profileFullName, ''),
             NULLIF(c.profileName, ''), 'Unnamed conversation') AS displayName,
             c.type, c.members, c.active_at AS lastActivityAt
        FROM conversations c
       WHERE ${clauses.join(' AND ')}
       ORDER BY lastActivityAt DESC, displayName COLLATE NOCASE ASC, c.id ASC
       LIMIT ?`).all<Row>(params);
    return rows.map((row) => this.#conversation(row));
  }

  getConversation(id: string): Conversation | null {
    const row = this.#db.prepare(`
      SELECT c.id, COALESCE(NULLIF(c.name, ''), NULLIF(c.profileFullName, ''),
             NULLIF(c.profileName, ''), 'Unnamed conversation') AS displayName,
             c.type, c.members, c.active_at AS lastActivityAt
        FROM conversations c WHERE c.id = ? AND c.type IN ('private', 'group') LIMIT 1`).get<Row>([id]);
    return row ? this.#conversation(row) : null;
  }

  getMessages(options: MessageQuery): MessagePage {
    const sortAt = 'COALESCE(m.received_at, m.sent_at)';
    const clauses = [
      "m.type IN ('incoming', 'outgoing')",
      `(m.body IS NOT NULL OR m.hasAttachments = 1 OR EXISTS (
        SELECT 1 FROM message_attachments ma
         WHERE ma.messageId = m.id AND ma.editHistoryIndex = -1
           AND ma.attachmentType IN ('attachment', 'sticker')
      ))`,
    ];
    const params: Array<string | number> = [];
    if (options.conversationId) {
      clauses.push('m.conversationId = ?');
      params.push(options.conversationId);
    }
    if (options.query) {
      clauses.push("m.body LIKE ? ESCAPE '\\'");
      params.push(`%${escapeLike(options.query)}%`);
    }
    if (options.before !== undefined) {
      clauses.push(`${sortAt} < ?`);
      params.push(options.before);
    }
    if (options.after !== undefined) {
      clauses.push(`${sortAt} > ?`);
      params.push(options.after);
    }
    if (options.cursor) {
      const operator = options.direction === 'older' ? '<' : '>';
      clauses.push(`(${sortAt} ${operator} ? OR (${sortAt} = ? AND m.rowid ${operator} ?))`);
      params.push(options.cursor.receivedAt, options.cursor.receivedAt, options.cursor.rowId);
    }
    params.push(options.limit + 1);
    const order = options.direction === 'older' ? 'DESC' : 'ASC';
    const rows = this.#db.prepare(`
      SELECT m.rowid AS rowId, m.id, m.conversationId, m.sent_at AS sentAt,
             m.received_at AS receivedAt, m.type, m.sourceServiceId, m.body,
             json_extract(m.json, '$.quote.text') AS quoteText,
             COALESCE(json_extract(m.json, '$.quote.authorAci'),
                      json_extract(m.json, '$.quote.authorUuid'),
                      json_extract(m.json, '$.quote.author')) AS quoteAuthor
        FROM messages m
       WHERE ${clauses.join(' AND ')}
       ORDER BY ${sortAt} ${order}, m.rowid ${order}
       LIMIT ?`).all<Row>(params);
    const hasMore = rows.length > options.limit;
    const pageRows = rows.slice(0, options.limit);
    if (options.direction === 'older') pageRows.reverse();
    return { messages: this.#hydrateMessages(pageRows), hasMore };
  }

  getMessage(conversationId: string, messageId: string): Message | null {
    const row = this.#db.prepare(`
      SELECT m.rowid AS rowId, m.id, m.conversationId, m.sent_at AS sentAt,
             m.received_at AS receivedAt, m.type, m.sourceServiceId, m.body,
             json_extract(m.json, '$.quote.text') AS quoteText,
             COALESCE(json_extract(m.json, '$.quote.authorAci'),
                      json_extract(m.json, '$.quote.authorUuid'),
                      json_extract(m.json, '$.quote.author')) AS quoteAuthor
        FROM messages m
       WHERE m.conversationId = ? AND m.id = ? AND m.type IN ('incoming', 'outgoing')
       LIMIT 1`).get<Row>([conversationId, messageId]);
    return row ? this.#hydrateMessages([row])[0] : null;
  }

  #conversation(row: Row): Conversation {
    return {
      id: text(row.id) ?? '',
      name: truncate(text(row.displayName), 500) ?? 'Unnamed conversation',
      type: text(row.type) === 'group' ? 'group' : 'private',
      approximateMemberCount: memberCount(text(row.members)),
      lastActivityAt: number(row.lastActivityAt),
    };
  }

  #hydrateMessages(rows: Row[]): Message[] {
    const ids = rows.map((row) => text(row.id)).filter((id): id is string => Boolean(id));
    const attachments = this.#attachments(ids);
    const serviceIds = new Set<string>();
    for (const row of rows) {
      const sender = text(row.sourceServiceId);
      const quoteAuthor = text(row.quoteAuthor);
      if (sender) serviceIds.add(sender);
      if (quoteAuthor) serviceIds.add(quoteAuthor);
    }
    const names = this.#names([...serviceIds]);
    return rows.map((row) => {
      const direction = text(row.type) === 'outgoing' ? 'outgoing' : 'incoming';
      const senderId = text(row.sourceServiceId);
      const quoteAuthor = text(row.quoteAuthor);
      const quoteText = text(row.quoteText);
      return {
        id: text(row.id) ?? String(number(row.rowId) ?? ''),
        rowId: number(row.rowId) ?? 0,
        conversationId: text(row.conversationId) ?? '',
        sentAt: number(row.sentAt) ?? 0,
        receivedAt: number(row.receivedAt),
        direction,
        sender: {
          serviceId: senderId,
          name: truncate(direction === 'outgoing' ? 'Me' : (senderId && names.get(senderId)) || 'Unknown sender', 500)!,
        },
        body: truncate(text(row.body), 20_000),
        quote: quoteAuthor || quoteText ? {
          authorServiceId: quoteAuthor,
          authorName: quoteAuthor ? names.get(quoteAuthor) ?? null : null,
          text: truncate(quoteText, 2_000),
        } : null,
        attachments: attachments.get(text(row.id) ?? '') ?? [],
      };
    });
  }

  #names(serviceIds: string[]): Map<string, string> {
    if (!serviceIds.length) return new Map();
    const placeholders = serviceIds.map(() => '?').join(',');
    const rows = this.#db.prepare(`
      SELECT serviceId, COALESCE(NULLIF(name, ''), NULLIF(profileFullName, ''),
             NULLIF(profileName, '')) AS displayName
        FROM conversations WHERE type = 'private' AND serviceId IN (${placeholders})`).all<Row>(serviceIds);
    return new Map(rows.flatMap((row) => {
      const id = text(row.serviceId);
      const name = text(row.displayName);
      return id && name ? [[id, name]] : [];
    }));
  }

  #attachments(messageIds: string[]): Map<string, Attachment[]> {
    const result = new Map<string, Attachment[]>();
    if (!messageIds.length) return result;
    const placeholders = messageIds.map(() => '?').join(',');
    const rows = this.#db.prepare(`
      SELECT messageId, contentType, fileName, size, duration, isViewOnce, path
        FROM message_attachments
       WHERE messageId IN (${placeholders}) AND editHistoryIndex = -1
         AND attachmentType IN ('attachment', 'sticker')
       ORDER BY messageId, orderInMessage`).all<Row>(messageIds);
    for (const row of rows) {
      const messageId = text(row.messageId);
      if (!messageId) continue;
      const list = result.get(messageId) ?? [];
      if (list.length >= 25) continue;
      const isViewOnce = number(row.isViewOnce) === 1;
      list.push(isViewOnce ? { isViewOnce: true } : {
        contentType: truncate(text(row.contentType), 200),
        fileName: truncate(text(row.fileName), 500),
        size: number(row.size),
        duration: number(row.duration),
        isViewOnce: false,
        downloaded: Boolean(text(row.path)),
      });
      result.set(messageId, list);
    }
    return result;
  }
}

function truncate(value: string | null, maximum: number): string | null {
  if (value === null || value.length <= maximum) return value;
  return `${value.slice(0, maximum - 1)}…`;
}
