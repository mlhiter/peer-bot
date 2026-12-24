import * as Lark from '@larksuiteoapi/node-sdk';
import type { InteractiveCard } from '@larksuiteoapi/node-sdk';
import type { PeerBotConfig } from '../config.js';
import { logger } from '../utils/logger.js';
import type {
  CardActionCallbackResponse,
  FeishuMessenger,
  InboundCardActionEvent,
  InboundMessageEvent,
} from './types.js';

function extractPlainTextFromMessageContent(messageType: string, rawContent: string): string {
  if (!rawContent) return '';
  try {
    const parsed = JSON.parse(rawContent) as Record<string, any>;
    if (messageType === 'text' && typeof parsed.text === 'string') {
      return parsed.text;
    }
    if (messageType === 'post') {
      // Feishu rich-text post format: { title, content: [[{ tag: 'text'|'a'|'at', text, href }]] }
      const localeBody =
        parsed.content && Array.isArray(parsed.content)
          ? parsed
          : (parsed.zh_cn ?? parsed.en_us ?? Object.values(parsed)[0]);
      if (localeBody && typeof localeBody === 'object') {
        const parts: string[] = [];
        if (typeof localeBody.title === 'string' && localeBody.title.trim()) {
          parts.push(localeBody.title.trim());
        }
        if (Array.isArray(localeBody.content)) {
          for (const paragraph of localeBody.content) {
            if (!Array.isArray(paragraph)) continue;
            const line = paragraph
              .map((node: Record<string, any>) => {
                if (node.tag === 'a') {
                  const href = String(node.href ?? '').trim();
                  const label = String(node.text ?? '').trim();
                  return href && label && label !== href ? `${label} (${href})` : href || label;
                }
                if (node.tag === 'text' || node.tag === 'code_block') {
                  return String(node.text ?? '');
                }
                return '';
              })
              .join('');
            if (line.trim()) parts.push(line.trim());
          }
        }
        return parts.join('\n');
      }
    }
  } catch {
    return rawContent;
  }
  return '';
}

function stripMentionPlaceholders(text: string): string {
  // Feishu replaces @mentions in text content with `@_user_1` placeholders
  return text.replace(/@_user_\d+/g, '').trim();
}

export interface FeishuGatewayHandlers {
  onMessage: (event: InboundMessageEvent) => Promise<void>;
  onCardAction: (event: InboundCardActionEvent) => Promise<CardActionCallbackResponse | void>;
}

export class FeishuGateway implements FeishuMessenger {
  private readonly client: Lark.Client;
  private wsClient: Lark.WSClient | null = null;
  private readonly userNameCache = new Map<string, string>();

  constructor(private readonly config: PeerBotConfig) {
    const domain =
      config.feishu.domain === 'lark' ? Lark.Domain.Lark : Lark.Domain.Feishu;

    this.client = new Lark.Client({
      appId: config.feishu.appId,
      appSecret: config.feishu.appSecret,
      appType: Lark.AppType.SelfBuild,
      domain,
      loggerLevel: Lark.LoggerLevel.warn,
    });
  }

  async sendCardToChat(
    chatId: string,
    card: InteractiveCard,
    replyToMessageId?: string
  ): Promise<string> {
    const content = JSON.stringify(card);
    if (replyToMessageId) {
      const res = await this.client.im.v1.message.reply({
        path: { message_id: replyToMessageId },
        data: {
          msg_type: 'interactive',
          content,
        },
      });
      return res.data?.message_id ?? '';
    }

    const res = await this.client.im.v1.message.create({
      params: { receive_id_type: 'chat_id' },
      data: {
        receive_id: chatId,
        msg_type: 'interactive',
        content,
      },
    });
    return res.data?.message_id ?? '';
  }

  async sendCardToOpenId(
    openId: string,
    card: InteractiveCard
  ): Promise<{ messageId: string; chatId: string | null }> {
    const res = await this.client.im.v1.message.create({
      params: { receive_id_type: 'open_id' },
      data: {
        receive_id: openId,
        msg_type: 'interactive',
        content: JSON.stringify(card),
      },
    });
    return {
      messageId: res.data?.message_id ?? '',
      chatId: res.data?.chat_id ?? null,
    };
  }

  async patchCard(messageId: string, card: InteractiveCard): Promise<void> {
    await this.client.im.v1.message.patch({
      path: { message_id: messageId },
      data: {
        content: JSON.stringify(card),
      },
    });
  }

  async sendTextToChat(
    chatId: string,
    text: string,
    replyToMessageId?: string
  ): Promise<string> {
    const content = JSON.stringify({ text });
    if (replyToMessageId) {
      const res = await this.client.im.v1.message.reply({
        path: { message_id: replyToMessageId },
        data: {
          msg_type: 'text',
          content,
        },
      });
      return res.data?.message_id ?? '';
    }

    const res = await this.client.im.v1.message.create({
      params: { receive_id_type: 'chat_id' },
      data: {
        receive_id: chatId,
        msg_type: 'text',
        content,
      },
    });
    return res.data?.message_id ?? '';
  }

  async sendPostToChat(
    chatId: string,
    markdown: string,
    replyToMessageId?: string
  ): Promise<string> {
    const content = JSON.stringify({
      zh_cn: {
        content: [[{ tag: 'md', text: markdown }]],
      },
    });

    try {
      if (replyToMessageId) {
        const res = await this.client.im.v1.message.reply({
          path: { message_id: replyToMessageId },
          data: {
            msg_type: 'post',
            content,
          },
        });
        return res.data?.message_id ?? '';
      }

      const res = await this.client.im.v1.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: chatId,
          msg_type: 'post',
          content,
        },
      });
      return res.data?.message_id ?? '';
    } catch (err) {
      logger.warn('sendPostToChat failed, falling back to plain text message', err);
      return this.sendTextToChat(chatId, markdown, replyToMessageId);
    }
  }

  async sendTextToOpenId(
    openId: string,
    text: string
  ): Promise<{ messageId: string; chatId: string | null }> {
    const res = await this.client.im.v1.message.create({
      params: { receive_id_type: 'open_id' },
      data: {
        receive_id: openId,
        msg_type: 'text',
        content: JSON.stringify({ text }),
      },
    });
    return {
      messageId: res.data?.message_id ?? '',
      chatId: res.data?.chat_id ?? null,
    };
  }

  async addReaction(messageId: string, emojiType: string): Promise<string | null> {
    if (!messageId) return null;
    try {
      const res = await this.client.im.v1.messageReaction.create({
        path: { message_id: messageId },
        data: {
          reaction_type: { emoji_type: emojiType },
        },
      });
      return res.data?.reaction_id ?? null;
    } catch (err) {
      logger.debug(`addReaction(${emojiType}) skipped for ${messageId}`, err);
      return null;
    }
  }

  async removeReaction(messageId: string, reactionId: string): Promise<void> {
    if (!messageId || !reactionId) return;
    try {
      await this.client.im.v1.messageReaction.delete({
        path: {
          message_id: messageId,
          reaction_id: reactionId,
        },
      });
    } catch (err) {
      logger.debug(`removeReaction skipped for ${messageId}`, err);
    }
  }

  async resolveUserName(openId: string): Promise<string | null> {
    if (!openId) return null;
    const cached = this.userNameCache.get(openId);
    if (cached) return cached;

    try {
      const res = await this.client.contact.v3.user.get({
        path: { user_id: openId },
        params: { user_id_type: 'open_id' },
      });
      const name = res.data?.user?.name?.trim();
      if (name) {
        this.userNameCache.set(openId, name);
        return name;
      }
    } catch {
      // contact:user.base:readonly is optional; degrade gracefully without spamming errors
    }
    return null;
  }

  async start(handlers: FeishuGatewayHandlers): Promise<void> {
    const domain =
      this.config.feishu.domain === 'lark' ? Lark.Domain.Lark : Lark.Domain.Feishu;

    const dispatcher = new Lark.EventDispatcher({}).register({
      'im.message.receive_v1': async (raw) => {
        try {
          if (raw?.sender?.sender_type && raw.sender.sender_type !== 'user') {
            return;
          }
          const senderOpenId = raw?.sender?.sender_id?.open_id;
          const msg = raw?.message;
          if (!senderOpenId || !msg?.message_id || !msg?.chat_id) return;

          const plain = stripMentionPlaceholders(
            extractPlainTextFromMessageContent(msg.message_type, msg.content)
          );
          const mentionedBot = Array.isArray(msg.mentions) && msg.mentions.length > 0;

          const inbound: InboundMessageEvent = {
            eventKey: `msg:${msg.message_id}`,
            messageId: msg.message_id,
            chatId: msg.chat_id,
            chatType: msg.chat_type === 'group' ? 'group' : 'p2p',
            senderOpenId,
            text: plain,
            parentId: msg.parent_id || undefined,
            rootId: msg.root_id || undefined,
            threadId: msg.thread_id || undefined,
            mentionedBot,
            createTimeMs: msg.create_time ? Number(msg.create_time) : Date.now(),
          };

          // Fire message handling asynchronously so WS ack returns immediately (<100ms)
          void handlers.onMessage(inbound).catch((err) => {
            logger.error(`Error handling inbound message ${msg.message_id}`, err);
          });
        } catch (err) {
          logger.error('Failed to parse im.message.receive_v1 payload', err);
        }
      },

      'card.action.trigger': async (raw: Lark.RawCardActionEvent & { event_id?: string }) => {
        try {
          const normalized = Lark.normalizeCardAction(raw);
          if (!normalized) return undefined;

          const valueObj =
            normalized.action.value && typeof normalized.action.value === 'object'
              ? (normalized.action.value as Record<string, unknown>)
              : {};

          const tokenPart = raw.token || raw.event_id || `${Date.now()}`;
          const inboundAction: InboundCardActionEvent = {
            eventKey: `card:${normalized.messageId}:${normalized.operator.openId}:${tokenPart}`,
            messageId: normalized.messageId,
            chatId: normalized.chatId,
            operatorOpenId: normalized.operator.openId,
            operatorName: normalized.operator.name,
            value: valueObj,
          };

          if (normalized.operator.name) {
            this.userNameCache.set(normalized.operator.openId, normalized.operator.name);
          }

          const resp = await handlers.onCardAction(inboundAction);
          return resp ?? undefined;
        } catch (err) {
          logger.error('Error handling card.action.trigger', err);
          return {
            toast: {
              type: 'error',
              content: '操作处理异常，请查看本机日志',
            },
          };
        }
      },
    });

    this.wsClient = new Lark.WSClient({
      appId: this.config.feishu.appId,
      appSecret: this.config.feishu.appSecret,
      domain,
      loggerLevel: Lark.LoggerLevel.info,
    });

    await this.wsClient.start({ eventDispatcher: dispatcher });
    logger.info(
      `Feishu WebSocket 长连接已启动 (${this.config.feishu.botName}, domain=${this.config.feishu.domain})`
    );
  }

  stop(): void {
    if (this.wsClient) {
      this.wsClient.close({ force: false });
      this.wsClient = null;
    }
  }
}
