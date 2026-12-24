import { logger } from '../utils/logger.js';

export interface QueuedJob {
  taskId: string;
  sessionId: string;
  onQueuePositionChange?: (position: number) => void;
  onCancelledWhileQueued?: () => Promise<void> | void;
  execute: (signal: AbortSignal) => Promise<void>;
}

export type CancelResult = 'cancelled_queued' | 'cancelled_running' | 'not_found';

/**
 * Enforces `concurrency = 1` across all local Agent turns so multiple incoming
 * requests never run concurrent builds/tests and exhaust 18 GB Mac RAM.
 */
export class SerialTaskQueue {
  private readonly pending: QueuedJob[] = [];
  private active: {
    job: QueuedJob;
    abortController: AbortController;
  } | null = null;
  private draining = false;

  get stats(): { runningTaskId: string | null; queuedCount: number } {
    return {
      runningTaskId: this.active?.job.taskId ?? null,
      queuedCount: this.pending.length,
    };
  }

  /**
   * Enqueues a job. Returns 0 if it will start immediately,
   * or a 1-based queue position (number of tasks ahead of it) if queued.
   */
  enqueue(job: QueuedJob): number {
    const tasksAhead = (this.active ? 1 : 0) + this.pending.length;
    this.pending.push(job);
    void this.drain();
    return tasksAhead;
  }

  cancel(taskId: string): CancelResult {
    if (this.active?.job.taskId === taskId) {
      this.active.abortController.abort();
      return 'cancelled_running';
    }

    const idx = this.pending.findIndex((j) => j.taskId === taskId);
    if (idx >= 0) {
      const [removed] = this.pending.splice(idx, 1);
      this.notifyPositions();
      if (removed?.onCancelledWhileQueued) {
        void Promise.resolve(removed.onCancelledWhileQueued()).catch((err) => {
          logger.warn(`Failed onCancelledWhileQueued for task ${taskId}`, err);
        });
      }
      return 'cancelled_queued';
    }

    return 'not_found';
  }

  private notifyPositions(): void {
    // Tasks ahead of pending[i]: 1 (active) + i
    const activeOffset = this.active ? 1 : 0;
    for (let i = 0; i < this.pending.length; i++) {
      const job = this.pending[i];
      if (job?.onQueuePositionChange) {
        try {
          job.onQueuePositionChange(activeOffset + i);
        } catch {
          // ignore observer errors
        }
      }
    }
  }

  private async drain(): Promise<void> {
    if (this.draining || this.active) return;
    this.draining = true;

    try {
      while (this.pending.length > 0) {
        const nextJob = this.pending.shift()!;
        const abortController = new AbortController();
        this.active = { job: nextJob, abortController };
        this.notifyPositions();

        try {
          await nextJob.execute(abortController.signal);
        } catch (err) {
          logger.error(`Queued task ${nextJob.taskId} threw unhandled error`, err);
        } finally {
          this.active = null;
        }
      }
    } finally {
      this.draining = false;
    }
  }
}
