// Scheduled Automation (issue #379): cron, interval, and fixed-time scheduling with context passing
import type { Db } from "./db.ts";
import { scheduledAutomation, scheduledRun } from "./schema.ts";
import { eq } from "drizzle-orm";

export type ScheduleType = "cron" | "interval" | "fixed_time";
export type RunStatus = "pending" | "running" | "completed" | "failed" | "skipped";

export interface ScheduledAutomationConfig {
  automation_id: string;
  schedule_type: ScheduleType;
  cron_expression?: string;
  interval_seconds?: number;
  fixed_time?: string; // HH:MM format
  timezone?: string;
  retry_policy?: {
    max_retries: number;
    backoff_seconds?: number;
  };
  timeout_seconds?: number;
}

export interface ScheduledRunConfig {
  scheduled_automation_id: string;
  scheduled_for: number;
  previous_run_id?: string;
}

export class ScheduledAutomationManager {
  private db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  /**
   * Create a scheduled automation
   */
  async create(config: ScheduledAutomationConfig, createdBy: string): Promise<string> {
    const id = `sched_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
    const now = Date.now();

    // Validate schedule configuration
    this.validateScheduleConfig(config);

    // Calculate next run time
    const nextRunAt = this.calculateNextRun(config);

    await this.db.insert(scheduledAutomation).values({
      id,
      automation_id: config.automation_id,
      schedule_type: config.schedule_type,
      cron_expression: config.cron_expression || null,
      interval_seconds: config.interval_seconds || null,
      fixed_time: config.fixed_time || null,
      timezone: config.timezone || "UTC",
      retry_policy: config.retry_policy ? JSON.stringify(config.retry_policy) : null,
      timeout_seconds: config.timeout_seconds || null,
      enabled: 0,
      next_run_at: nextRunAt,
      total_runs: 0,
      successful_runs: 0,
      failed_runs: 0,
      created_at: now,
      created_by: createdBy,
      updated_at: now,
    });

    return id;
  }

  /**
   * Validate schedule configuration
   */
  private validateScheduleConfig(config: ScheduledAutomationConfig): void {
    switch (config.schedule_type) {
      case "cron":
        if (!config.cron_expression) {
          throw new Error("cron_expression is required for cron schedule type");
        }
        // Basic cron validation (5 fields: minute hour day month weekday)
        const cronParts = config.cron_expression.trim().split(/\s+/);
        if (cronParts.length !== 5) {
          throw new Error("Invalid cron expression: must have 5 fields (minute hour day month weekday)");
        }
        break;
      case "interval":
        if (!config.interval_seconds || config.interval_seconds <= 0) {
          throw new Error("interval_seconds must be a positive number for interval schedule type");
        }
        break;
      case "fixed_time":
        if (!config.fixed_time) {
          throw new Error("fixed_time is required for fixed_time schedule type");
        }
        // Validate HH:MM format
        if (!/^([0-9]{2}):([0-9]{2})$/.test(config.fixed_time)) {
          throw new Error("fixed_time must be in HH:MM format");
        }
        const [hours, minutes] = config.fixed_time.split(":").map(Number);
        if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
          throw new Error("fixed_time hours must be 0-23 and minutes must be 0-59");
        }
        break;
      default:
        throw new Error(`Unknown schedule type: ${config.schedule_type}`);
    }
  }

  /**
   * Calculate next run time based on schedule configuration
   */
  private calculateNextRun(config: ScheduledAutomationConfig, fromTime?: number): number {
    const now = fromTime || Date.now();

    switch (config.schedule_type) {
      case "interval":
        return now + (config.interval_seconds! * 1000);
      
      case "fixed_time":
        // For fixed_time, calculate next occurrence of the specified time
        // This is a simplified version - in production, use a proper cron library
        const [hours, minutes] = config.fixed_time!.split(":").map(Number);
        const next = new Date(now);
        next.setHours(hours, minutes, 0, 0);
        
        // If the time has already passed today, schedule for tomorrow
        if (next.getTime() <= now) {
          next.setDate(next.getDate() + 1);
        }
        
        return next.getTime();
      
      case "cron":
        // For cron, this is a simplified implementation
        // In production, use a proper cron parsing library like node-cron
        // For now, just return next minute as placeholder
        return now + 60000;
      
      default:
        throw new Error(`Unknown schedule type: ${config.schedule_type}`);
    }
  }

  /**
   * Get scheduled automation by ID
   */
  async get(id: string) {
    const results = await this.db
      .select()
      .from(scheduledAutomation)
      .where(eq(scheduledAutomation.id, id))
      .limit(1);

    return results[0] || null;
  }

  /**
   * List scheduled automations
   */
  async list(filters?: {
    enabled?: boolean;
    automation_id?: string;
  }) {
    let sql = "SELECT * FROM scheduled_automation WHERE 1=1";
    const params: (string | number)[] = [];

    if (filters?.enabled !== undefined) {
      sql += " AND enabled = ?";
      params.push(filters.enabled ? 1 : 0);
    }

    if (filters?.automation_id) {
      sql += " AND automation_id = ?";
      params.push(filters.automation_id);
    }

    sql += " ORDER BY created_at DESC";

    const results = await this.db.$client.prepare(sql).all(...params);
    return results as unknown[];
  }

  /**
   * Update scheduled automation
   */
  async update(id: string, updates: Partial<ScheduledAutomationConfig>): Promise<void> {
    const now = Date.now();
    const updateData: Record<string, unknown> = { updated_at: now };

    if (updates.schedule_type !== undefined) updateData.schedule_type = updates.schedule_type;
    if (updates.cron_expression !== undefined) updateData.cron_expression = updates.cron_expression;
    if (updates.interval_seconds !== undefined) updateData.interval_seconds = updates.interval_seconds;
    if (updates.fixed_time !== undefined) updateData.fixed_time = updates.fixed_time;
    if (updates.timezone !== undefined) updateData.timezone = updates.timezone;
    if (updates.retry_policy !== undefined) {
      updateData.retry_policy = updates.retry_policy ? JSON.stringify(updates.retry_policy) : null;
    }
    if (updates.timeout_seconds !== undefined) updateData.timeout_seconds = updates.timeout_seconds;

    // Recalculate next run time if schedule changed
    const current = await this.get(id);
    if (current) {
      const fullConfig = {
        automation_id: current.automation_id as string,
        schedule_type: (updateData.schedule_type as ScheduleType) || (current.schedule_type as ScheduleType),
        cron_expression: (updateData.cron_expression as string) || (current.cron_expression as string),
        interval_seconds: (updateData.interval_seconds as number) || (current.interval_seconds as number),
        fixed_time: (updateData.fixed_time as string) || (current.fixed_time as string),
        timezone: (updateData.timezone as string) || (current.timezone as string),
      };
      
      updateData.next_run_at = this.calculateNextRun(fullConfig);
    }

    await this.db
      .update(scheduledAutomation)
      .set(updateData)
      .where(eq(scheduledAutomation.id, id));
  }

  /**
   * Enable scheduled automation
   */
  async enable(id: string): Promise<void> {
    const now = Date.now();
    
    // Calculate next run time
    const scheduled = await this.get(id);
    if (scheduled) {
      const config: ScheduledAutomationConfig = {
        automation_id: scheduled.automation_id as string,
        schedule_type: scheduled.schedule_type as ScheduleType,
        cron_expression: scheduled.cron_expression as string,
        interval_seconds: scheduled.interval_seconds as number,
        fixed_time: scheduled.fixed_time as string,
        timezone: scheduled.timezone as string,
      };
      
      const nextRunAt = this.calculateNextRun(config);
      
      await this.db
        .update(scheduledAutomation)
        .set({ enabled: 1, next_run_at: nextRunAt, updated_at: now })
        .where(eq(scheduledAutomation.id, id));
    }
  }

  /**
   * Disable scheduled automation
   */
  async disable(id: string): Promise<void> {
    const now = Date.now();
    await this.db
      .update(scheduledAutomation)
      .set({ enabled: 0, updated_at: now })
      .where(eq(scheduledAutomation.id, id));
  }

  /**
   * Delete scheduled automation
   */
  async delete(id: string): Promise<void> {
    await this.db.delete(scheduledAutomation).where(eq(scheduledAutomation.id, id));
  }

  /**
   * Create a scheduled run
   */
  async createRun(config: ScheduledRunConfig): Promise<string> {
    const id = `run_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
    const now = Date.now();

    await this.db.insert(scheduledRun).values({
      id,
      scheduled_automation_id: config.scheduled_automation_id,
      scheduled_for: config.scheduled_for,
      status: "pending",
      retry_count: 0,
      previous_run_id: config.previous_run_id || null,
      created_at: now,
    });

    // Update automation statistics using raw SQL
    this.db.$client.prepare(`
      UPDATE scheduled_automation
      SET total_runs = total_runs + 1, last_run_at = ?, updated_at = ?
      WHERE id = ?
    `).run(now, now, config.scheduled_automation_id);

    return id;
  }

  /**
   * Get scheduled run by ID
   */
  async getRun(id: string) {
    const results = await this.db
      .select()
      .from(scheduledRun)
      .where(eq(scheduledRun.id, id))
      .limit(1);

    return results[0] || null;
  }

  /**
   * List runs for a scheduled automation
   */
  async listRuns(scheduledAutomationId: string, filters?: {
    status?: RunStatus;
    limit?: number;
  }) {
    let sql = "SELECT * FROM scheduled_run WHERE scheduled_automation_id = ?";
    const params: (string | number)[] = [scheduledAutomationId];

    if (filters?.status) {
      sql += " AND status = ?";
      params.push(filters.status);
    }

    sql += " ORDER BY scheduled_for DESC";

    if (filters?.limit) {
      sql += " LIMIT ?";
      params.push(filters.limit);
    }

    const results = await this.db.$client.prepare(sql).all(...params);
    return results as unknown[];
  }

  /**
   * Mark run as started
   */
  async markRunStarted(runId: string): Promise<void> {
    const now = Date.now();
    await this.db
      .update(scheduledRun)
      .set({ status: "running", started_at: now })
      .where(eq(scheduledRun.id, runId));
  }

  /**
   * Mark run as completed
   */
  async markRunCompleted(runId: string, result: {
    ticket_id?: string;
    result_summary?: string;
    cost?: number;
  }): Promise<void> {
    const now = Date.now();

    await this.db
      .update(scheduledRun)
      .set({
        status: "completed",
        completed_at: now,
        ticket_id: result.ticket_id || null,
        result_summary: result.result_summary || null,
        cost: result.cost || null,
      })
      .where(eq(scheduledRun.id, runId));

    // Update automation statistics using raw SQL
    const run = await this.getRun(runId);
    if (run) {
      const automationId = run.scheduled_automation_id as string;
      const nowTs = Date.now();
      
      this.db.$client.prepare(`
        UPDATE scheduled_automation
        SET successful_runs = successful_runs + 1, updated_at = ?
        WHERE id = ?
      `).run(nowTs, automationId);
    }
  }

  /**
   * Mark run as failed
   */
  async markRunFailed(runId: string, errorMessage: string): Promise<void> {
    const now = Date.now();

    await this.db
      .update(scheduledRun)
      .set({
        status: "failed",
        completed_at: now,
        error_message: errorMessage,
      })
      .where(eq(scheduledRun.id, runId));

    // Update automation statistics using raw SQL
    const run = await this.getRun(runId);
    if (run) {
      const automationId = run.scheduled_automation_id as string;
      const nowTs = Date.now();
      
      this.db.$client.prepare(`
        UPDATE scheduled_automation
        SET failed_runs = failed_runs + 1, updated_at = ?
        WHERE id = ?
      `).run(nowTs, automationId);
    }
  }

  /**
   * Get previous run for context passing
   */
  async getPreviousRun(scheduledAutomationId: string): Promise<Record<string, unknown> | null> {
    const results = await this.db.$client.prepare(`
      SELECT * FROM scheduled_run
      WHERE scheduled_automation_id = ? AND status = 'completed'
      ORDER BY scheduled_for DESC
      LIMIT 1
    `).all(scheduledAutomationId) as Array<Record<string, unknown>>;

    if (results.length === 0) return null;

    const run = results[0];
    return {
      run_id: run.id,
      result_summary: run.result_summary,
      cost: run.cost,
      completed_at: run.completed_at,
    };
  }

  /**
   * Get pending runs that are due
   */
  async getDueRuns(): Promise<Array<Record<string, unknown>>> {
    const now = Date.now();
    
    const results = await this.db.$client.prepare(`
      SELECT sr.* FROM scheduled_run sr
      JOIN scheduled_automation sa ON sr.scheduled_automation_id = sa.id
      WHERE sa.enabled = 1
        AND sr.status = 'pending'
        AND sr.scheduled_for <= ?
      ORDER BY sr.scheduled_for ASC
    `).all(now);

    return results as Array<Record<string, unknown>>;
  }

  /**
   * Get statistics
   */
  async getStats(scheduledAutomationId: string) {
    const scheduled = await this.get(scheduledAutomationId);
    if (!scheduled) return null;

    const runs = await this.listRuns(scheduledAutomationId, { limit: 100 });

    return {
      scheduled,
      total_runs: scheduled.total_runs,
      successful_runs: scheduled.successful_runs,
      failed_runs: scheduled.failed_runs,
      success_rate: (scheduled.total_runs as number) > 0 
        ? ((scheduled.successful_runs as number) / (scheduled.total_runs as number)) * 100 
        : 0,
      recent_runs: runs.slice(0, 10),
    };
  }

  /**
   * Test schedule (dry run)
   */
  async testSchedule(id: string): Promise<{
    success: boolean;
    message: string;
    next_run_at?: number;
    previous_context?: Record<string, unknown> | null;
  }> {
    const scheduled = await this.get(id);
    if (!scheduled) {
      return {
        success: false,
        message: "Scheduled automation not found",
      };
    }

    const config: ScheduledAutomationConfig = {
      automation_id: scheduled.automation_id as string,
      schedule_type: scheduled.schedule_type as ScheduleType,
      cron_expression: scheduled.cron_expression as string,
      interval_seconds: scheduled.interval_seconds as number,
      fixed_time: scheduled.fixed_time as string,
      timezone: scheduled.timezone as string,
    };

    const nextRunAt = this.calculateNextRun(config);
    const previousContext = await this.getPreviousRun(id);

    return {
      success: true,
      message: "Schedule test completed successfully",
      next_run_at: nextRunAt,
      previous_context: previousContext,
    };
  }
}