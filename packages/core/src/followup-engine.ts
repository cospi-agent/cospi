// Autonomous Follow-up (issue #380): employee continuous tracking and autonomous progression
import type { Db } from "./db.ts";
import { taskFollowup, followupCheck } from "./schema.ts";
import { eq } from "drizzle-orm";

export type FollowupType = "watch" | "monitor" | "iterate" | "escalate";
export type TargetType = "event" | "commit" | "comment" | "status" | "custom";
export type FollowupStatus = "active" | "paused" | "completed" | "cancelled";

export interface FollowupConfig {
  ticket_id: string;
  employee_id: string;
  followup_type: FollowupType;
  target_type: TargetType;
  target_identifier: string;
  followup_policy: {
    check_interval_seconds: number;
    max_checks?: number;
    max_duration_seconds?: number;
    notify_on_change?: boolean;
    stop_condition?: string;
    actions_on_match?: Array<{
      type: string;
      params?: Record<string, unknown>;
    }>;
  };
}

export interface CheckResult {
  status_changed: boolean;
  should_continue: boolean;
  next_check_at?: number;
  actions_taken?: Array<{
    type: string;
    target: string;
    result: string;
  }>;
  metadata?: Record<string, unknown>;
}

export class FollowupEngine {
  private db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  /**
   * Create a follow-up task
   */
  async create(config: FollowupConfig): Promise<string> {
    const id = `followup_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
    const now = Date.now();

    // Calculate next check time
    const nextCheckAt = now + (config.followup_policy.check_interval_seconds * 1000);

    await this.db.insert(taskFollowup).values({
      id,
      ticket_id: config.ticket_id,
      employee_id: config.employee_id,
      followup_type: config.followup_type,
      target_type: config.target_type,
      target_identifier: config.target_identifier,
      followup_policy: JSON.stringify(config.followup_policy),
      status: "active",
      check_count: 0,
      next_check_at: nextCheckAt,
      created_at: now,
      updated_at: now,
    });

    return id;
  }

  /**
   * Get follow-up by ID
   */
  async get(id: string) {
    const results = await this.db
      .select()
      .from(taskFollowup)
      .where(eq(taskFollowup.id, id))
      .limit(1);

    return results[0] || null;
  }

  /**
   * List follow-ups
   */
  async list(filters?: {
    status?: FollowupStatus;
    employee_id?: string;
    ticket_id?: string;
  }) {
    let sql = "SELECT * FROM task_followup WHERE 1=1";
    const params: (string | number)[] = [];

    if (filters?.status) {
      sql += " AND status = ?";
      params.push(filters.status);
    }

    if (filters?.employee_id) {
      sql += " AND employee_id = ?";
      params.push(filters.employee_id);
    }

    if (filters?.ticket_id) {
      sql += " AND ticket_id = ?";
      params.push(filters.ticket_id);
    }

    sql += " ORDER BY created_at DESC";

    const results = await this.db.$client.prepare(sql).all(...params);
    return results as unknown[];
  }

  /**
   * Update follow-up status
   */
  async updateStatus(id: string, status: FollowupStatus): Promise<void> {
    const now = Date.now();
    await this.db
      .update(taskFollowup)
      .set({ status, updated_at: now })
      .where(eq(taskFollowup.id, id));
  }

  /**
   * Pause follow-up
   */
  async pause(id: string): Promise<void> {
    await this.updateStatus(id, "paused");
  }

  /**
   * Resume follow-up
   */
  async resume(id: string): Promise<void> {
    const now = Date.now();
    
    // Calculate next check time
    const followup = await this.get(id);
    if (followup) {
      const policy = JSON.parse(followup.followup_policy as string) as FollowupConfig["followup_policy"];
      const nextCheckAt = now + (policy.check_interval_seconds * 1000);
      
      await this.db
        .update(taskFollowup)
        .set({ 
          status: "active", 
          next_check_at: nextCheckAt,
          updated_at: now 
        })
        .where(eq(taskFollowup.id, id));
    }
  }

  /**
   * Cancel follow-up
   */
  async cancel(id: string): Promise<void> {
    await this.updateStatus(id, "cancelled");
  }

  /**
   * Complete follow-up
   */
  async complete(id: string): Promise<void> {
    await this.updateStatus(id, "completed");
  }

  /**
   * Perform a check and record result
   */
  async performCheck(followupId: string, result: CheckResult): Promise<string> {
    const id = `check_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
    const now = Date.now();

    await this.db.insert(followupCheck).values({
      id,
      followup_id: followupId,
      checked_at: now,
      result: JSON.stringify(result),
      status_changed: result.status_changed ? 1 : 0,
      actions_taken: result.actions_taken ? JSON.stringify(result.actions_taken) : null,
      should_continue: result.should_continue ? 1 : 0,
      next_check_at: result.next_check_at || null,
      created_at: now,
    });

    // Update follow-up statistics
    const followup = await this.get(followupId);
    if (followup) {
      const policy = JSON.parse(followup.followup_policy as string) as FollowupConfig["followup_policy"];
      const newCheckCount = (followup.check_count as number) + 1;
      
      // Check if we should stop
      let shouldStop = false;
      if (policy.max_checks && newCheckCount >= policy.max_checks) {
        shouldStop = true;
      }
      if (policy.max_duration_seconds) {
        const duration = (now - (followup.created_at as number)) / 1000;
        if (duration >= policy.max_duration_seconds) {
          shouldStop = true;
        }
      }
      if (!result.should_continue) {
        shouldStop = true;
      }

      if (shouldStop) {
        await this.complete(followupId);
      } else {
        // Update next check time
        const nextCheckAt = result.next_check_at || (now + (policy.check_interval_seconds * 1000));
        
        await this.db
          .update(taskFollowup)
          .set({
            check_count: newCheckCount,
            last_check_at: now,
            next_check_at: nextCheckAt,
            updated_at: now,
          })
          .where(eq(taskFollowup.id, followupId));
      }
    }

    return id;
  }

  /**
   * Get checks for a follow-up
   */
  async getChecks(followupId: string, limit?: number) {
    let sql = "SELECT * FROM followup_check WHERE followup_id = ? ORDER BY checked_at DESC";
    const params: (string | number)[] = [followupId];

    if (limit) {
      sql += " LIMIT ?";
      params.push(limit);
    }

    const results = await this.db.$client.prepare(sql).all(...params);
    return results as unknown[];
  }

  /**
   * Add progress note
   */
  async addProgressNote(followupId: string, note: {
    timestamp: number;
    type: string;
    content: string;
  }): Promise<void> {
    const followup = await this.get(followupId);
    if (!followup) return;

    const notes = followup.progress_notes 
      ? JSON.parse(followup.progress_notes as string) as Array<Record<string, unknown>>
      : [];
    
    notes.push(note);

    const now = Date.now();
    await this.db
      .update(taskFollowup)
      .set({
        progress_notes: JSON.stringify(notes),
        updated_at: now,
      })
      .where(eq(taskFollowup.id, followupId));
  }

  /**
   * Get progress notes
   */
  async getProgressNotes(followupId: string): Promise<Array<Record<string, unknown>>> {
    const followup = await this.get(followupId);
    if (!followup || !followup.progress_notes) return [];

    return JSON.parse(followup.progress_notes as string) as Array<Record<string, unknown>>;
  }

  /**
   * Get due follow-ups (active and next_check_at <= now)
   */
  async getDueFollowups(): Promise<Array<Record<string, unknown>>> {
    const now = Date.now();
    
    const results = await this.db.$client.prepare(`
      SELECT * FROM task_followup
      WHERE status = 'active'
        AND next_check_at IS NOT NULL
        AND next_check_at <= ?
      ORDER BY next_check_at ASC
    `).all(now);

    return results as Array<Record<string, unknown>>;
  }

  /**
   * Get statistics
   */
  async getStats() {
    const results = await this.db.$client.prepare(`
      SELECT
        COUNT(*) as total_followups,
        SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) as active,
        SUM(CASE WHEN status = 'paused' THEN 1 ELSE 0 END) as paused,
        SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) as completed,
        SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) as cancelled,
        SUM(check_count) as total_checks
      FROM task_followup
    `).get();

    return results as Record<string, number>;
  }

  /**
   * Test follow-up (dry run)
   */
  async testFollowup(id: string): Promise<{
    success: boolean;
    message: string;
    next_check_at?: number;
    policy?: FollowupConfig["followup_policy"];
  }> {
    const followup = await this.get(id);
    if (!followup) {
      return {
        success: false,
        message: "Follow-up not found",
      };
    }

    const policy = JSON.parse(followup.followup_policy as string) as FollowupConfig["followup_policy"];

    return {
      success: true,
      message: "Follow-up test completed successfully",
      next_check_at: followup.next_check_at as number,
      policy,
    };
  }

  /**
   * Get follow-up type description
   */
  static getTypeDescription(type: FollowupType): {
    name: string;
    description: string;
    useCases: string[];
  } {
    switch (type) {
      case "watch":
        return {
          name: "Watch",
          description: "Continuously monitor target for changes, notify on change",
          useCases: ["Monitor MR comments", "Track file changes", "Watch status updates"],
        };
      case "monitor":
        return {
          name: "Monitor",
          description: "Periodically check target status, trigger actions when conditions met",
          useCases: ["Monitor pipeline status", "Check deployment status", "Track issue resolution"],
        };
      case "iterate":
        return {
          name: "Iterate",
          description: "Continuously improve target, iterate until conditions met",
          useCases: ["Code review iterations", "Document refinement", "Test improvement"],
        };
      case "escalate":
        return {
          name: "Escalate",
          description: "Monitor and escalate when conditions not met within timeout",
          useCases: ["Escalate unresolved issues", "Escalate blocked tasks", "Escalate stale PRs"],
        };
      default:
        return {
          name: "Unknown",
          description: "Unknown follow-up type",
          useCases: [],
        };
    }
  }

  /**
   * Check for circular delegation (loop prevention)
   */
  async detectCircularDelegation(employeeId: string, targetEmployeeId: string): Promise<boolean> {
    // Simple implementation: check if there's already a follow-up from target to employee
    const results = await this.db.$client.prepare(`
      SELECT * FROM task_followup
      WHERE employee_id = ? AND target_identifier LIKE ?
      AND status = 'active'
    `).all(targetEmployeeId, `%${employeeId}%`) as Array<Record<string, unknown>>;

    return results.length > 0;
  }
}