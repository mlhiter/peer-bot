import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { AgentEngineName } from '../config.js';

export interface SessionRecord {
  id: string;
  sessionKey: string;
  isActive: boolean;
  chatId: string;
  guestOpenId: string;
  guestName: string | null;
  engine: AgentEngineName;
  engineSessionId: string | null;
  activeRepo: string | null;
  activePrNumber: number | null;
  activePrUrl: string | null;
  activePrTitle: string | null;
  lastReviewedSha: string | null;
  worktreePath: string | null;
  pendingOwnerNotes: string[];
  lastTurnQuestion: string | null;
  lastTurnAnswer: string | null;
  lastVerificationSummary: string | null;
  createdAt: number;
  updatedAt: number;
}

export type TaskKind = 'chat' | 'pr_review' | 'pr_recheck';
export type TaskStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface TaskRecord {
  id: string;
  sessionId: string;
  triggerMessageId: string | null;
  cardMessageId: string | null;
  kind: TaskKind;
  prompt: string;
  status: TaskStatus;
  resultText: string | null;
  errorText: string | null;
  githubReviewPayload: string | null;
  githubReviewResult: string | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

export type EscalationKind = 'decision' | 'fyi';
export type EscalationStatus = 'pending' | 'fyi' | 'replied' | 'merged_or_closed' | 'dismissed';

export interface OwnerBriefPayload {
  headline: string;
  riskLevel: 'low' | 'medium' | 'high' | 'blocker';
  conclusion: string;
  verification: string;
  decisionNeeded: string;
}

export interface EscalationRecord {
  id: string;
  sessionId: string;
  taskId: string | null;
  kind: EscalationKind;
  guestOpenId: string;
  guestName: string | null;
  guestChatId: string;
  guestCardMessageId: string | null;
  ownerChatId: string | null;
  ownerBriefMessageId: string | null;
  repo: string | null;
  prNumber: number | null;
  prUrl: string | null;
  prTitle: string | null;
  brief: OwnerBriefPayload;
  ownerReplyText: string | null;
  status: EscalationStatus;
  remindCount: number;
  lastRemindedAt: number | null;
  createdAt: number;
  resolvedAt: number | null;
}

export interface PauseState {
  paused: boolean;
  reason: string | null;
  updatedAt: number | null;
}

export interface ActivityNoteState {
  note: string | null;
  updatedAt: number | null;
}

export interface BrainMutationRecord {
  id: string;
  targetFile: 'SOUL.md' | 'REDLINES.md' | 'PREFS.md' | 'LESSONS.md';
  ruleTitle: string;
  entryMarkdown: string;
  sourceRef: string | null;
  gitCommitSha: string | null;
  reverted: boolean;
  createdAt: number;
}

function mapSessionRow(row: Record<string, unknown>): SessionRecord {
  let notes: string[] = [];
  try {
    const parsed = JSON.parse(String(row.pending_owner_notes ?? '[]'));
    if (Array.isArray(parsed)) notes = parsed.map(String);
  } catch {
    notes = [];
  }
  return {
    id: String(row.id),
    sessionKey: String(row.session_key),
    isActive: Number(row.is_active) === 1,
    chatId: String(row.chat_id),
    guestOpenId: String(row.guest_open_id),
    guestName: row.guest_name != null ? String(row.guest_name) : null,
    engine: (row.engine as AgentEngineName) || 'codex',
    engineSessionId: row.engine_session_id != null ? String(row.engine_session_id) : null,
    activeRepo: row.active_repo != null ? String(row.active_repo) : null,
    activePrNumber: row.active_pr_number != null ? Number(row.active_pr_number) : null,
    activePrUrl: row.active_pr_url != null ? String(row.active_pr_url) : null,
    activePrTitle: row.active_pr_title != null ? String(row.active_pr_title) : null,
    lastReviewedSha: row.last_reviewed_sha != null ? String(row.last_reviewed_sha) : null,
    worktreePath: row.worktree_path != null ? String(row.worktree_path) : null,
    pendingOwnerNotes: notes,
    lastTurnQuestion: row.last_turn_question != null ? String(row.last_turn_question) : null,
    lastTurnAnswer: row.last_turn_answer != null ? String(row.last_turn_answer) : null,
    lastVerificationSummary:
      row.last_verification_summary != null ? String(row.last_verification_summary) : null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function mapTaskRow(row: Record<string, unknown>): TaskRecord {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    triggerMessageId: row.trigger_message_id != null ? String(row.trigger_message_id) : null,
    cardMessageId: row.card_message_id != null ? String(row.card_message_id) : null,
    kind: row.kind as TaskKind,
    prompt: String(row.prompt),
    status: row.status as TaskStatus,
    resultText: row.result_text != null ? String(row.result_text) : null,
    errorText: row.error_text != null ? String(row.error_text) : null,
    githubReviewPayload:
      row.github_review_payload != null ? String(row.github_review_payload) : null,
    githubReviewResult:
      row.github_review_result != null ? String(row.github_review_result) : null,
    createdAt: Number(row.created_at),
    startedAt: row.started_at != null ? Number(row.started_at) : null,
    finishedAt: row.finished_at != null ? Number(row.finished_at) : null,
  };
}

function mapEscalationRow(row: Record<string, unknown>): EscalationRecord {
  let brief: OwnerBriefPayload = {
    headline: '待本人确认事项',
    riskLevel: 'medium',
    conclusion: '',
    verification: '未执行本地命令',
    decisionNeeded: '请审阅并回复拍板意见',
  };
  try {
    const parsed = JSON.parse(String(row.brief_json));
    if (parsed && typeof parsed === 'object') {
      brief = { ...brief, ...(parsed as Partial<OwnerBriefPayload>) };
    }
  } catch {
    // keep default fallback
  }
  const kind: EscalationKind = row.kind === 'fyi' ? 'fyi' : 'decision';
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    taskId: row.task_id != null ? String(row.task_id) : null,
    kind,
    guestOpenId: String(row.guest_open_id),
    guestName: row.guest_name != null ? String(row.guest_name) : null,
    guestChatId: String(row.guest_chat_id),
    guestCardMessageId:
      row.guest_card_message_id != null ? String(row.guest_card_message_id) : null,
    ownerChatId: row.owner_chat_id != null ? String(row.owner_chat_id) : null,
    ownerBriefMessageId:
      row.owner_brief_message_id != null ? String(row.owner_brief_message_id) : null,
    repo: row.repo != null ? String(row.repo) : null,
    prNumber: row.pr_number != null ? Number(row.pr_number) : null,
    prUrl: row.pr_url != null ? String(row.pr_url) : null,
    prTitle: row.pr_title != null ? String(row.pr_title) : null,
    brief,
    ownerReplyText: row.owner_reply_text != null ? String(row.owner_reply_text) : null,
    status: row.status as EscalationStatus,
    remindCount: Number(row.remind_count ?? 0),
    lastRemindedAt: row.last_reminded_at != null ? Number(row.last_reminded_at) : null,
    createdAt: Number(row.created_at),
    resolvedAt: row.resolved_at != null ? Number(row.resolved_at) : null,
  };
}

export class PeerBotRepository {
  constructor(private readonly db: DatabaseSync) {}

  /**
   * Claims an inbound Feishu event/action key once for at-least-once delivery idempotency.
   * Returns true if newly claimed, false if already processed.
   */
  tryClaimEvent(eventKey: string, now = Date.now()): boolean {
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO processed_events (event_key, created_at) VALUES (?, ?)`
      )
      .run(eventKey, now);
    return Number(res.changes) > 0;
  }

  pruneOldProcessedEvents(maxAgeMs = 7 * 24 * 3600 * 1000, now = Date.now()): void {
    this.db.prepare(`DELETE FROM processed_events WHERE created_at < ?`).run(now - maxAgeMs);
  }

  getPauseState(): PauseState {
    const pausedRow = this.db
      .prepare(`SELECT value, updated_at FROM bot_state WHERE key = 'paused'`)
      .get() as { value: string; updated_at: number } | undefined;
    const reasonRow = this.db
      .prepare(`SELECT value FROM bot_state WHERE key = 'pause_reason'`)
      .get() as { value: string } | undefined;

    const paused = pausedRow?.value === 'true';
    return {
      paused,
      reason: paused && reasonRow?.value ? reasonRow.value : null,
      updatedAt: pausedRow?.updated_at ?? null,
    };
  }

  setPauseState(paused: boolean, reason?: string | null, now = Date.now()): PauseState {
    const upsert = this.db.prepare(`
      INSERT INTO bot_state (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `);
    upsert.run('paused', paused ? 'true' : 'false', now);
    upsert.run('pause_reason', paused && reason ? reason.trim() : '', now);
    return this.getPauseState();
  }

  getActivityNote(): ActivityNoteState {
    const row = this.db
      .prepare(`SELECT value, updated_at FROM bot_state WHERE key = 'activity_note'`)
      .get() as { value: string; updated_at: number } | undefined;
    const val = row?.value?.trim() || null;
    return {
      note: val,
      updatedAt: val ? (row?.updated_at ?? null) : null,
    };
  }

  setActivityNote(note: string | null, now = Date.now()): ActivityNoteState {
    const cleaned = note?.trim() ?? '';
    this.db
      .prepare(`
        INSERT INTO bot_state (key, value, updated_at)
        VALUES ('activity_note', ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `)
      .run(cleaned, now);
    return this.getActivityNote();
  }

  getOwnerChatId(): string | null {
    const row = this.db
      .prepare(`SELECT value FROM bot_state WHERE key = 'owner_chat_id'`)
      .get() as { value: string } | undefined;
    return row?.value || null;
  }

  setOwnerChatId(chatId: string, now = Date.now()): void {
    this.db
      .prepare(`
        INSERT INTO bot_state (key, value, updated_at)
        VALUES ('owner_chat_id', ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `)
      .run(chatId, now);
  }

  getOrCreateActiveSession(params: {
    sessionKey: string;
    chatId: string;
    guestOpenId: string;
    guestName?: string | null;
    engine: AgentEngineName;
  }): SessionRecord {
    const existing = this.db
      .prepare(
        `SELECT * FROM sessions WHERE session_key = ? AND is_active = 1 ORDER BY created_at DESC LIMIT 1`
      )
      .get(params.sessionKey) as Record<string, unknown> | undefined;

    if (existing) {
      if (params.guestName && !existing.guest_name) {
        this.db
          .prepare(`UPDATE sessions SET guest_name = ?, updated_at = ? WHERE id = ?`)
          .run(params.guestName, Date.now(), String(existing.id));
        existing.guest_name = params.guestName;
      }
      return mapSessionRow(existing);
    }

    const now = Date.now();
    const id = crypto.randomUUID();
    this.db
      .prepare(`
        INSERT INTO sessions (
          id, session_key, is_active, chat_id, guest_open_id, guest_name,
          engine, created_at, updated_at
        ) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        id,
        params.sessionKey,
        params.chatId,
        params.guestOpenId,
        params.guestName ?? null,
        params.engine,
        now,
        now
      );

    return this.getSessionById(id)!;
  }

  resetActiveSession(params: {
    sessionKey: string;
    chatId: string;
    guestOpenId: string;
    guestName?: string | null;
    engine: AgentEngineName;
  }): SessionRecord {
    const now = Date.now();
    this.db
      .prepare(`UPDATE sessions SET is_active = 0, updated_at = ? WHERE session_key = ? AND is_active = 1`)
      .run(now, params.sessionKey);
    return this.getOrCreateActiveSession(params);
  }

  getSessionById(id: string): SessionRecord | null {
    const row = this.db.prepare(`SELECT * FROM sessions WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? mapSessionRow(row) : null;
  }

  listAllSessionsWithWorktrees(): SessionRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM sessions WHERE worktree_path IS NOT NULL`)
      .all() as Array<Record<string, unknown>>;
    return rows.map(mapSessionRow);
  }

  updateSession(
    id: string,
    patch: Partial<{
      guestName: string | null;
      engine: AgentEngineName;
      engineSessionId: string | null;
      activeRepo: string | null;
      activePrNumber: number | null;
      activePrUrl: string | null;
      activePrTitle: string | null;
      lastReviewedSha: string | null;
      worktreePath: string | null;
      lastTurnQuestion: string | null;
      lastTurnAnswer: string | null;
      lastVerificationSummary: string | null;
    }>
  ): SessionRecord | null {
    const sets: string[] = ['updated_at = ?'];
    const values: Array<string | number | null> = [Date.now()];

    const fieldMap: Record<string, string> = {
      guestName: 'guest_name',
      engine: 'engine',
      engineSessionId: 'engine_session_id',
      activeRepo: 'active_repo',
      activePrNumber: 'active_pr_number',
      activePrUrl: 'active_pr_url',
      activePrTitle: 'active_pr_title',
      lastReviewedSha: 'last_reviewed_sha',
      worktreePath: 'worktree_path',
      lastTurnQuestion: 'last_turn_question',
      lastTurnAnswer: 'last_turn_answer',
      lastVerificationSummary: 'last_verification_summary',
    };

    for (const [key, col] of Object.entries(fieldMap)) {
      if (key in patch) {
        sets.push(`${col} = ?`);
        values.push((patch as Record<string, string | number | null | undefined>)[key] ?? null);
      }
    }

    values.push(id);
    this.db.prepare(`UPDATE sessions SET ${sets.join(', ')} WHERE id = ?`).run(...values);
    return this.getSessionById(id);
  }

  appendPendingOwnerNote(sessionId: string, note: string): void {
    const session = this.getSessionById(sessionId);
    if (!session) return;
    const next = [...session.pendingOwnerNotes, note];
    this.db
      .prepare(`UPDATE sessions SET pending_owner_notes = ?, updated_at = ? WHERE id = ?`)
      .run(JSON.stringify(next), Date.now(), sessionId);
  }

  consumePendingOwnerNotes(sessionId: string): string[] {
    const session = this.getSessionById(sessionId);
    if (!session || session.pendingOwnerNotes.length === 0) return [];
    this.db
      .prepare(`UPDATE sessions SET pending_owner_notes = '[]', updated_at = ? WHERE id = ?`)
      .run(Date.now(), sessionId);
    return session.pendingOwnerNotes;
  }

  createTask(params: {
    sessionId: string;
    triggerMessageId?: string | null;
    cardMessageId?: string | null;
    kind: TaskKind;
    prompt: string;
  }): TaskRecord {
    const id = crypto.randomUUID();
    const now = Date.now();
    this.db
      .prepare(`
        INSERT INTO tasks (
          id, session_id, trigger_message_id, card_message_id,
          kind, prompt, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?)
      `)
      .run(
        id,
        params.sessionId,
        params.triggerMessageId ?? null,
        params.cardMessageId ?? null,
        params.kind,
        params.prompt,
        now
      );
    return this.getTaskById(id)!;
  }

  getTaskById(id: string): TaskRecord | null {
    const row = this.db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? mapTaskRow(row) : null;
  }

  updateTask(
    id: string,
    patch: Partial<{
      cardMessageId: string | null;
      status: TaskStatus;
      resultText: string | null;
      errorText: string | null;
      githubReviewPayload: string | null;
      githubReviewResult: string | null;
      startedAt: number | null;
      finishedAt: number | null;
    }>
  ): TaskRecord | null {
    const sets: string[] = [];
    const values: Array<string | number | null> = [];
    const fieldMap: Record<string, string> = {
      cardMessageId: 'card_message_id',
      status: 'status',
      resultText: 'result_text',
      errorText: 'error_text',
      githubReviewPayload: 'github_review_payload',
      githubReviewResult: 'github_review_result',
      startedAt: 'started_at',
      finishedAt: 'finished_at',
    };
    for (const [key, col] of Object.entries(fieldMap)) {
      if (key in patch) {
        sets.push(`${col} = ?`);
        values.push((patch as Record<string, string | number | null | undefined>)[key] ?? null);
      }
    }
    if (sets.length === 0) return this.getTaskById(id);
    values.push(id);
    this.db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`).run(...values);
    return this.getTaskById(id);
  }

  createEscalation(params: {
    sessionId: string;
    taskId?: string | null;
    kind?: EscalationKind;
    guestOpenId: string;
    guestName?: string | null;
    guestChatId: string;
    guestCardMessageId?: string | null;
    ownerChatId?: string | null;
    ownerBriefMessageId?: string | null;
    repo?: string | null;
    prNumber?: number | null;
    prUrl?: string | null;
    prTitle?: string | null;
    brief: OwnerBriefPayload;
  }): EscalationRecord {
    const id = crypto.randomUUID();
    const now = Date.now();
    const kind: EscalationKind = params.kind ?? 'decision';
    const initialStatus: EscalationStatus = kind === 'fyi' ? 'fyi' : 'pending';
    this.db
      .prepare(`
        INSERT INTO escalations (
          id, session_id, task_id, kind, guest_open_id, guest_name,
          guest_chat_id, guest_card_message_id, owner_chat_id, owner_brief_message_id,
          repo, pr_number, pr_url, pr_title, brief_json, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        id,
        params.sessionId,
        params.taskId ?? null,
        kind,
        params.guestOpenId,
        params.guestName ?? null,
        params.guestChatId,
        params.guestCardMessageId ?? null,
        params.ownerChatId ?? null,
        params.ownerBriefMessageId ?? null,
        params.repo ?? null,
        params.prNumber ?? null,
        params.prUrl ?? null,
        params.prTitle ?? null,
        JSON.stringify(params.brief),
        initialStatus,
        now
      );
    return this.getEscalationById(id)!;
  }

  findActiveEscalationForPr(repo: string, prNumber: number): EscalationRecord | null {
    const row = this.db
      .prepare(`
        SELECT * FROM escalations
        WHERE LOWER(repo) = LOWER(?) AND pr_number = ? AND status IN ('pending', 'fyi')
        ORDER BY created_at DESC
        LIMIT 1
      `)
      .get(repo, prNumber) as Record<string, unknown> | undefined;
    return row ? mapEscalationRow(row) : null;
  }

  findActiveEscalationForSession(sessionId: string): EscalationRecord | null {
    const row = this.db
      .prepare(`
        SELECT * FROM escalations
        WHERE session_id = ? AND status IN ('pending', 'fyi')
        ORDER BY created_at DESC
        LIMIT 1
      `)
      .get(sessionId) as Record<string, unknown> | undefined;
    return row ? mapEscalationRow(row) : null;
  }

  updateEscalationBrief(
    id: string,
    patch: {
      kind?: EscalationKind;
      status?: EscalationStatus;
      brief: OwnerBriefPayload;
      taskId?: string | null;
      guestCardMessageId?: string | null;
    }
  ): EscalationRecord | null {
    const existing = this.getEscalationById(id);
    if (!existing) return null;
    const nextKind = patch.kind ?? existing.kind;
    const nextStatus = patch.status ?? existing.status;
    this.db
      .prepare(`
        UPDATE escalations
        SET kind = ?,
            status = ?,
            brief_json = ?,
            task_id = COALESCE(?, task_id),
            guest_card_message_id = COALESCE(?, guest_card_message_id)
        WHERE id = ?
      `)
      .run(
        nextKind,
        nextStatus,
        JSON.stringify(patch.brief),
        patch.taskId ?? null,
        patch.guestCardMessageId ?? null,
        id
      );
    return this.getEscalationById(id);
  }

  getEscalationById(id: string): EscalationRecord | null {
    const row = this.db.prepare(`SELECT * FROM escalations WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? mapEscalationRow(row) : null;
  }

  getEscalationByGuestCardMessageId(cardMessageId: string): EscalationRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM escalations WHERE guest_card_message_id = ? ORDER BY created_at DESC LIMIT 1`
      )
      .get(cardMessageId) as Record<string, unknown> | undefined;
    return row ? mapEscalationRow(row) : null;
  }

  getEscalationByOwnerBriefMessageId(messageId: string): EscalationRecord | null {
    const direct = this.db
      .prepare(`SELECT * FROM escalations WHERE owner_brief_message_id = ?`)
      .get(messageId) as Record<string, unknown> | undefined;
    if (direct) return mapEscalationRow(direct);

    const linked = this.db
      .prepare(`
        SELECT e.* FROM escalations e
        JOIN escalation_owner_messages m ON m.escalation_id = e.id
        WHERE m.message_id = ?
        LIMIT 1
      `)
      .get(messageId) as Record<string, unknown> | undefined;
    return linked ? mapEscalationRow(linked) : null;
  }

  bindEscalationOwnerMessage(
    id: string,
    ownerChatId: string | null,
    ownerBriefMessageId: string,
    isPrimary = true
  ): void {
    const now = Date.now();
    if (isPrimary) {
      this.db
        .prepare(
          `UPDATE escalations SET owner_chat_id = COALESCE(?, owner_chat_id), owner_brief_message_id = ? WHERE id = ?`
        )
        .run(ownerChatId, ownerBriefMessageId, id);
    }
    this.db
      .prepare(
        `INSERT OR IGNORE INTO escalation_owner_messages (message_id, escalation_id, created_at) VALUES (?, ?, ?)`
      )
      .run(ownerBriefMessageId, id, now);
  }

  markEscalationReplied(id: string, replyText: string, now = Date.now()): EscalationRecord | null {
    this.db
      .prepare(`
        UPDATE escalations
        SET owner_reply_text = ?, status = 'replied', resolved_at = COALESCE(resolved_at, ?)
        WHERE id = ?
      `)
      .run(replyText, now, id);
    return this.getEscalationById(id);
  }

  markEscalationStatus(
    id: string,
    status: EscalationStatus,
    now = Date.now()
  ): EscalationRecord | null {
    this.db
      .prepare(`UPDATE escalations SET status = ?, resolved_at = ? WHERE id = ?`)
      .run(status, status === 'pending' ? null : now, id);
    return this.getEscalationById(id);
  }

  listPendingEscalations(): EscalationRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM escalations WHERE status = 'pending' ORDER BY created_at ASC`)
      .all() as Array<Record<string, unknown>>;
    return rows.map(mapEscalationRow);
  }

  recordEscalationReminder(id: string, now = Date.now()): void {
    this.db
      .prepare(`
        UPDATE escalations
        SET remind_count = remind_count + 1, last_reminded_at = ?
        WHERE id = ?
      `)
      .run(now, id);
  }

  recordBrainMutation(params: {
    targetFile: BrainMutationRecord['targetFile'];
    ruleTitle: string;
    entryMarkdown: string;
    sourceRef?: string | null;
    gitCommitSha?: string | null;
  }): BrainMutationRecord {
    const id = crypto.randomUUID();
    const now = Date.now();
    this.db
      .prepare(`
        INSERT INTO brain_mutations (
          id, target_file, rule_title, entry_markdown, source_ref, git_commit_sha, reverted, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 0, ?)
      `)
      .run(
        id,
        params.targetFile,
        params.ruleTitle,
        params.entryMarkdown,
        params.sourceRef ?? null,
        params.gitCommitSha ?? null,
        now
      );
    return this.getBrainMutationById(id)!;
  }

  getBrainMutationById(id: string): BrainMutationRecord | null {
    const row = this.db.prepare(`SELECT * FROM brain_mutations WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      targetFile: row.target_file as BrainMutationRecord['targetFile'],
      ruleTitle: String(row.rule_title),
      entryMarkdown: String(row.entry_markdown),
      sourceRef: row.source_ref != null ? String(row.source_ref) : null,
      gitCommitSha: row.git_commit_sha != null ? String(row.git_commit_sha) : null,
      reverted: Number(row.reverted) === 1,
      createdAt: Number(row.created_at),
    };
  }

  markBrainMutationReverted(id: string): void {
    this.db.prepare(`UPDATE brain_mutations SET reverted = 1 WHERE id = ?`).run(id);
  }
}
