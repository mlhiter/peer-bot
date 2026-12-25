import type { PeerBotConfig } from '../config.js';
import type { PeerBotRepository } from '../db/repositories.js';
import { buildOwnerBriefCard, buildOwnerGentleReminderCard } from '../feishu/cards.js';
import type { FeishuMessenger } from '../feishu/types.js';
import type { GitHubHostClient } from '../workspace/github.js';
import { logger } from '../utils/logger.js';

export interface GentleReminderDeps {
  config: PeerBotConfig;
  repo: PeerBotRepository;
  messenger: FeishuMessenger;
  github: GitHubHostClient;
}

export function isWithinReminderWindow(config: PeerBotConfig, nowDate = new Date()): boolean {
  if (!config.reminder.enabled) return false;
  const day = nowDate.getDay(); // 0 = Sun, 6 = Sat
  if (config.reminder.weekdaysOnly && (day === 0 || day === 6)) {
    return false;
  }
  const hour = nowDate.getHours();
  return hour >= config.reminder.activeHoursStart && hour < config.reminder.activeHoursEnd;
}

export class GentleReminderScheduler {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private readonly deps: GentleReminderDeps) {}

  start(): void {
    if (!this.deps.config.reminder.enabled || this.timer) return;
    const intervalMs = Math.max(1, this.deps.config.reminder.checkIntervalMinutes) * 60_000;
    this.timer = setInterval(() => {
      void this.runCheckCycle();
    }, intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async runCheckCycle(nowDate = new Date()): Promise<{
    autoClosed: number;
    reminded: number;
  }> {
    if (this.running) return { autoClosed: 0, reminded: 0 };
    this.running = true;

    let autoClosed = 0;
    let reminded = 0;

    try {
      const { config, repo, messenger, github } = this.deps;
      if (!config.reminder.enabled || !config.owner.openId) {
        return { autoClosed: 0, reminded: 0 };
      }

      const nowMs = nowDate.getTime();
      const thresholdMs = config.reminder.afterMinutes * 60_000;
      const inActiveWindow = isWithinReminderWindow(config, nowDate);

      const pendingList = repo.listPendingEscalations();
      for (const esc of pendingList) {
        // Never nag owner for FYI, live receipts, or error logs (only real pending decision/task_assign)
        if (esc.kind !== 'decision' && esc.kind !== 'task_assign') {
          continue;
        }
        // 1. Always check live PR status for overdue items so merged/closed PRs auto-resolve silently
        const anchorTime = esc.lastRemindedAt ?? esc.createdAt;
        if (nowMs - anchorTime < thresholdMs) {
          continue;
        }

        if (esc.repo && esc.prNumber) {
          try {
            const live = await github.getPrLiveState(esc.repo, esc.prNumber);
            if (live.state === 'MERGED' || live.state === 'CLOSED') {
              const updated = repo.markEscalationStatus(esc.id, 'merged_or_closed', nowMs);
              autoClosed++;
              if (updated && updated.ownerBriefMessageId) {
                await messenger
                  .patchCard(updated.ownerBriefMessageId, buildOwnerBriefCard({ escalation: updated }))
                  .catch(() => {});
              }
              logger.info(
                `Escalation ${esc.id} (${esc.repo}#${esc.prNumber}) 已 ${live.state}，自动结单跳过催办`
              );
              continue;
            }
          } catch (err) {
            logger.warn(
              `Failed to check live PR state for ${esc.repo}#${esc.prNumber}, skipping reminder this cycle`,
              err
            );
            continue;
          }
        }

        // 2. Respect quiet hours & max reminder cap
        if (!inActiveWindow) continue;
        if (esc.remindCount >= config.reminder.maxReminders) continue;

        const waitingHours = Math.max(1, Math.round(((nowMs - esc.createdAt) / 3_600_000) * 10) / 10);
        const card = buildOwnerGentleReminderCard({
          escalation: esc,
          waitingHoursText: `${waitingHours} 小时`,
        });

        const sent = await messenger.sendCardToOpenId(config.owner.openId, card);
        if (sent.messageId) {
          // Bind reminder card messageId as well so owner can quote-reply directly to the reminder card!
          repo.bindEscalationOwnerMessage(esc.id, sent.chatId, sent.messageId, false);
        }
        repo.recordEscalationReminder(esc.id, nowMs);
        reminded++;
      }

      return { autoClosed, reminded };
    } finally {
      this.running = false;
    }
  }
}
