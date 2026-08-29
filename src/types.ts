export type Conversation = {
  id: string;
  name: string;
  type: 'private' | 'group';
  approximateMemberCount: number | null;
  lastActivityAt: number | null;
};

export type Attachment = {
  isViewOnce: boolean;
  contentType?: string | null;
  fileName?: string | null;
  size?: number | null;
  duration?: number | null;
  downloaded?: boolean;
};

export type Message = {
  id: string;
  rowId: number;
  conversationId: string;
  sentAt: number;
  receivedAt: number | null;
  direction: 'incoming' | 'outgoing';
  sender: { serviceId: string | null; name: string };
  body: string | null;
  quote: { authorServiceId: string | null; authorName: string | null; text: string | null } | null;
  attachments: Attachment[];
};

export type MessageQuery = {
  conversationId?: string;
  query?: string;
  before?: number;
  after?: number;
  cursor?: MessageCursor;
  direction: 'older' | 'newer';
  limit: number;
};

export type MessageCursor = { receivedAt: number; rowId: number };
export type MessagePage = { messages: Message[]; hasMore: boolean };

export interface SignalReader {
  listConversations(query: string | undefined, kind: 'all' | 'direct' | 'group', limit: number): Conversation[];
  getConversation(id: string): Conversation | null;
  getMessages(query: MessageQuery): MessagePage;
  getMessage(conversationId: string, messageId: string): Message | null;
  close(): void;
}
