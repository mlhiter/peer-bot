import type { InteractiveCard } from '@larksuiteoapi/node-sdk';

export interface InboundMessageEvent {
  eventKey: string;
  messageId: string;
  chatId: string;
  chatType: 'p2p' | 'group';
  senderOpenId: string;
  senderName?: string;
  text: string;
  parentId?: string;
  rootId?: string;
  threadId?: string;
  mentionedBot: boolean;
  createTimeMs: number;
}

export interface InboundCardActionEvent {
  eventKey: string;
  messageId: string;
  chatId: string;
  operatorOpenId: string;
  operatorName?: string;
  value: Record<string, unknown>;
}

export interface CardActionCallbackResponse {
  toast?: {
    type: 'info' | 'success' | 'warning' | 'error';
    content: string;
  };
  card?: {
    type: 'raw';
    data: InteractiveCard;
  };
}

export interface FeishuMessenger {
  sendCardToChat(
    chatId: string,
    card: InteractiveCard,
    replyToMessageId?: string
  ): Promise<string>;
  sendCardToOpenId(
    openId: string,
    card: InteractiveCard
  ): Promise<{ messageId: string; chatId: string | null }>;
  patchCard(messageId: string, card: InteractiveCard): Promise<void>;
  sendTextToChat(chatId: string, text: string, replyToMessageId?: string): Promise<string>;
  sendPostToChat?(chatId: string, markdown: string, replyToMessageId?: string): Promise<string>;
  sendTextToOpenId?(
    openId: string,
    text: string
  ): Promise<{ messageId: string; chatId: string | null }>;
  addReaction?(messageId: string, emojiType: string): Promise<string | null>;
  removeReaction?(messageId: string, reactionId: string): Promise<void>;
  resolveUserName(openId: string): Promise<string | null>;
}
