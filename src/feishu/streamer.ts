import type { InteractiveCard } from '@larksuiteoapi/node-sdk';
import type { FeishuMessenger } from './types.js';
import { logger } from '../utils/logger.js';

/**
 * Throttles Feishu `im.v1.message.patch` calls (default ~1s minimum interval)
 * so high-frequency JSONL streaming deltas never trigger Feishu OpenAPI rate limits,
 * while guaranteeing `flushFinal()` always delivers the authoritative terminal card.
 */
export class ThrottledCardStreamer {
  private lastPatchedAt = 0;
  private pendingCard: InteractiveCard | null = null;
  private timer: NodeJS.Timeout | null = null;
  private inFlight: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(
    private readonly messenger: FeishuMessenger,
    private readonly messageId: string,
    private readonly minIntervalMs = 1000
  ) {}

  scheduleUpdate(card: InteractiveCard): void {
    if (this.closed) return;
    this.pendingCard = card;

    const elapsed = Date.now() - this.lastPatchedAt;
    if (elapsed >= this.minIntervalMs && !this.timer) {
      this.dispatchPending();
    } else if (!this.timer) {
      const waitMs = Math.max(80, this.minIntervalMs - elapsed);
      this.timer = setTimeout(() => {
        this.timer = null;
        this.dispatchPending();
      }, waitMs);
      this.timer.unref?.();
    }
  }

  private dispatchPending(): void {
    if (this.closed || !this.pendingCard) return;
    const nextCard = this.pendingCard;
    this.pendingCard = null;
    this.lastPatchedAt = Date.now();

    this.inFlight = this.inFlight
      .then(() => this.messenger.patchCard(this.messageId, nextCard))
      .catch((err) => {
        logger.warn(`Throttled card patch failed for ${this.messageId}`, err);
      });
  }

  async flushFinal(finalCard: InteractiveCard): Promise<void> {
    this.closed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pendingCard = null;
    await this.inFlight;
    await this.messenger.patchCard(this.messageId, finalCard);
  }
}
