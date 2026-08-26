import fs from 'node:fs';
import Database from '@signalapp/sqlcipher';
import type { SignalConfig } from './config.js';
import { resolveSignalKey } from './signal-key.js';
import type { Attachment, Conversation, Message, MessageQuery, SignalReader } from './types.js';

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

  constructor(config: SignalConfig) {
    if (!fs.existsSync(config.databasePath)) throw new Error('Signal database was not found; is Signal Desktop installed?');
    const key = resolveSignalKey(config.explicitKey, config.configPath, config.localStatePath);
    this.#db = new Database(config.databasePath, { cacheStatements: true });
    try {
      this.#db.pragma(`key = "x'${key}'"`);
      this.#db.pragma('cipher_compatibility = 4');
      this.#db.pragma('busy_timeout = 5000');
      this.#db.pragma('trusted_schema = OFF');
      this.#db.pragma('query_only = ON');
      this.#db.prepare('SELECT count(*) AS count FROM sqlite_master').get();
      const queryOnly = this.#db.pragma('query_only', { simple: true });
      if (queryOnly !== 1) throw new Error('Could not enforce SQLite query-only mode');
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  close(): void {
    this.#db.close();
  }

  listConversations(query: string | undefined, kind: 'all' | 'direct' | 'group', limit: number): Conversation[] {
    const clauses: string[] = ["c.type IN ('private', 'group')"];
    const params: Array<string | number> = [];
    if (query) {
      clauses.push("COALESCE(NULLIF(c.name, ''), NULLIF(c.profileFullName, ''), NULLIF(c.profileName, ''), c.e164, '') LIKE ? ESCAPE '\\'");
      params.push(`%${escapeLike(query)}%`);
    }
    if (kind === 'direct') clauses.push("c.type = 'private'");
    if (kind === 'group') clauses.push("c.type = 'group'");
    params.push(limit);
    const rows = this.#db.prepare(`
      SELECT c.id, COALESCE(NULLIF(c.name, ''), NULLIF(c.profileFullName, ''),
             NULLIF(c.profileName, ''), c.e164, 'Unnamed conversation') AS displayName,
             c.type, c.serviceId, c.groupId, c.members,
             (SELECT MAX(m.sent_at) FROM messages m WHERE m.conversationId = c.id) AS lastActivityAt
        FROM conversations c
       WHERE ${clauses.join(' AND ')}
       ORDER BY lastActivityAt DESC, displayName COLLATE NOCASE ASC
       LIMIT ?`).all<Row>(params);
    return rows.map((row) => this.#conversation(row));
  }

  getConversation(id: string): Conversation | null {
    const row = this.#db.prepare(`
      SELECT c.id, COALESCE(NULLIF(c.name, ''), NULLIF(c.profileFullName, ''),
             NULLIF(c.profileName, ''), c.e164, 'Unnamed conversation') AS displayName,
             c.type, c.serviceId, c.groupId, c.members,
             (SELECT MAX(m.sent_at) FROM messages m WHERE m.conversationId = c.id) AS lastActivityAt
        FROM conversations c WHERE c.id = ? AND c.type IN ('private', 'group') LIMIT 1`).get<Row>([id]);
    return row ? this.#conversation(row) : null;
  }

  getMessages(options: MessageQuery): Message[] {
    const clauses = ["m.type IN ('incoming', 'outgoing')", '(m.body IS NOT NULL OR m.hasAttachments = 1)'];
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
      clauses.push('m.sent_at < ?');
      params.push(options.before);
    }
    if (options.after !== undefined) {
      clauses.push('m.sent_at > ?');
      params.push(options.after);
    }
    params.push(options.limit);
    const rows = this.#db.prepare(`
      SELECT m.rowid AS rowId, m.id, m.conversationId, m.sent_at AS sentAt,
             m.received_at AS receivedAt, m.type, m.sourceServiceId, m.body,
             json_extract(m.json, '$.quote.text') AS quoteText,
             json_extract(m.json, '$.quote.authorAci') AS quoteAuthor
        FROM messages m
       WHERE ${clauses.join(' AND ')}
       ORDER BY m.sent_at DESC, m.rowid DESC
       LIMIT ?`).all<Row>(params);
    rows.reverse();
    return this.#hydrateMessages(rows);
  }

  getMessage(conversationId: string, messageId: string): Message | null {
    const row = this.#db.prepare(`
      SELECT m.rowid AS rowId, m.id, m.conversationId, m.sent_at AS sentAt,
             m.received_at AS receivedAt, m.type, m.sourceServiceId, m.body,
             json_extract(m.json, '$.quote.text') AS quoteText,
             json_extract(m.json, '$.quote.authorAci') AS quoteAuthor
        FROM messages m
       WHERE m.conversationId = ? AND m.id = ? AND m.type IN ('incoming', 'outgoing')
       LIMIT 1`).get<Row>([conversationId, messageId]);
    return row ? this.#hydrateMessages([row])[0] : null;
  }

  #conversation(row: Row): Conversation {
    return {
      id: text(row.id) ?? '',
      name: text(row.displayName) ?? 'Unnamed conversation',
      type: text(row.type) ?? 'unknown',
      serviceId: text(row.serviceId),
      groupId: text(row.groupId),
      memberCount: memberCount(text(row.members)),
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
          name: direction === 'outgoing' ? 'Me' : (senderId && names.get(senderId)) || 'Unknown sender',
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
             NULLIF(profileName, ''), e164) AS displayName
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
       WHERE messageId IN (${placeholders}) AND attachmentType IN ('attachment', 'sticker')
       ORDER BY messageId, orderInMessage`).all<Row>(messageIds);
    for (const row of rows) {
      const messageId = text(row.messageId);
      if (!messageId) continue;
      const list = result.get(messageId) ?? [];
      list.push({
        contentType: text(row.contentType),
        fileName: text(row.fileName),
        size: number(row.size),
        duration: number(row.duration),
        isViewOnce: number(row.isViewOnce) === 1,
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
