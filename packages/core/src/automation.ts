// Automation management (issue #374): proactive task definition and management
import type { Db } from "./db.ts";
import { automation, automationRun } from "./schema.ts";
import { eq, desc } from "drizzle-orm";

export interface AutomationConfig {
  name: string;
  description?: string;
  employee_selector: Record<string, unknown>;
  employee_scope: "personal" | "project" | "team" | "enterprise";
  trigger_config: Record<string, unknown>;
  execution_mode: "autonomous" | "approval_required" | "manual";
  max_retries?: number;
  timeout_seconds?: number;
  budget_limit?: number;
  permissions: string[];
  reporting_config: Record<string, unknown>;
}

export interface AutomationRunConfig {
  automation_id: string;
  automation_version: number;
  trigger_event_id?: string;
  trigger_type: "event" | "timer" | "manual" | "retry";
  ticket_id: string;
  employee_id: string;
}

export class AutomationManager {
  private db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  /**
   * Create a new automation
   */
  async create(config: AutomationConfig, createdBy: string): Promise<string> {
    const id = `auto_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
    const now = Date.now();

    await this.db.insert(automation).values({
      id,
      name: config.name,
      description: config.description || null,
      employee_selector: JSON.stringify(config.employee_selector),
      employee_scope: config.employee_scope,
      trigger_config: JSON.stringify(config.trigger_config),
      execution_mode: config.execution_mode,
      max_retries: config.max_retries ?? 3,
      timeout_seconds: config.timeout_seconds || null,
      budget_limit: config.budget_limit || null,
      permissions: JSON.stringify(config.permissions),
      reporting_config: JSON.stringify(config.reporting_config),
      enabled: 0,
      status: "draft",
      version: 1,
      total_runs: 0,
      successful_runs: 0,
      failed_runs: 0,
      total_cost: 0,
      created_at: now,
      created_by: createdBy,
      updated_at: now,
    });

    return id;
  }

  /**
   * Get automation by ID
   */
  async get(id: string) {
    const results = await this.db
      .select()
      .from(automation)
      .where(eq(automation.id, id))
      .limit(1);

    return results[0] || null;
  }

  /**
   * List all automations
   */
  async list(filters?: {
    enabled?: boolean;
    status?: string;
    employee_scope?: string;
  }) {
    let sql = "SELECT * FROM automation";
    const conditions: string[] = [];
    const params: (string | number)[] = [];

    if (filters?.enabled !== undefined) {
      conditions.push("enabled = ?");
      params.push(filters.enabled ? 1 : 0);
    }

    if (filters?.status) {
      conditions.push("status = ?");
      params.push(filters.status);
    }

    if (filters?.employee_scope) {
      conditions.push("employee_scope = ?");
      params.push(filters.employee_scope);
    }

    if (conditions.length > 0) {
      sql += " WHERE " + conditions.join(" AND ");
    }

    sql += " ORDER BY created_at DESC";

    const results = await this.db.$client.prepare(sql).all(...params);
    return results as unknown[];
  }

  /**
   * Update automation
   */
  async update(id: string, updates: Partial<AutomationConfig>): Promise<void> {
    const now = Date.now();
    const updateData: Record<string, unknown> = { updated_at: now };

    if (updates.name !== undefined) updateData.name = updates.name;
    if (updates.description !== undefined) updateData.description = updates.description;
    if (updates.employee_selector !== undefined) {
      updateData.employee_selector = JSON.stringify(updates.employee_selector);
    }
    if (updates.employee_scope !== undefined) updateData.employee_scope = updates.employee_scope;
    if (updates.trigger_config !== undefined) {
      updateData.trigger_config = JSON.stringify(updates.trigger_config);
    }
    if (updates.execution_mode !== undefined) updateData.execution_mode = updates.execution_mode;
    if (updates.max_retries !== undefined) updateData.max_retries = updates.max_retries;
    if (updates.timeout_seconds !== undefined) updateData.timeout_seconds = updates.timeout_seconds;
    if (updates.budget_limit !== undefined) updateData.budget_limit = updates.budget_limit;
    if (updates.permissions !== undefined) {
      updateData.permissions = JSON.stringify(updates.permissions);
    }
    if (updates.reporting_config !== undefined) {
      updateData.reporting_config = JSON.stringify(updates.reporting_config);
    }

    await this.db.update(automation).set(updateData).where(eq(automation.id, id));
  }

  /**
   * Enable automation
   */
  async enable(id: string): Promise<void> {
    const now = Date.now();
    await this.db
      .update(automation)
      .set({ enabled: 1, status: "active", updated_at: now })
      .where(eq(automation.id, id));
  }

  /**
   * Disable automation
   */
  async disable(id: string): Promise<void> {
    const now = Date.now();
    await this.db
      .update(automation)
      .set({ enabled: 0, status: "paused", updated_at: now })
      .where(eq(automation.id, id));
  }

  /**
   * Delete automation
   */
  async delete(id: string): Promise<void> {
    await this.db.delete(automation).where(eq(automation.id, id));
  }

  /**
   * Record automation run
   */
  async recordRun(config: AutomationRunConfig): Promise<string> {
    const id = `run_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
    const now = Date.now();

    await this.db.insert(automationRun).values({
      id,
      automation_id: config.automation_id,
      automation_version: config.automation_version,
      trigger_event_id: config.trigger_event_id || null,
      trigger_type: config.trigger_type,
      ticket_id: config.ticket_id,
      employee_id: config.employee_id,
      status: "running",
      started_at: now,
      retry_count: 0,
    });

    // Update automation stats using raw SQL
    this.db.$client.prepare(`
      UPDATE automation
      SET total_runs = total_runs + 1, last_run_at = ?, updated_at = ?
      WHERE id = ?
    `).run(now, now, config.automation_id);

    return id;
  }

  /**
   * Complete automation run
   */
  async completeRun(
    runId: string,
    result: {
      status: "completed" | "failed" | "timeout" | "cancelled";
      result_summary?: string;
      artifacts?: string[];
      cost?: number;
      error_message?: string;
    },
  ): Promise<void> {
    const now = Date.now();

    await this.db
      .update(automationRun)
      .set({
        status: result.status,
        completed_at: now,
        result_summary: result.result_summary || null,
        artifacts: result.artifacts ? JSON.stringify(result.artifacts) : null,
        cost: result.cost || null,
        error_message: result.error_message || null,
      })
      .where(eq(automationRun.id, runId));

    // Get the run to find automation_id
    const run = await this.db
      .select()
      .from(automationRun)
      .where(eq(automationRun.id, runId))
      .limit(1);

    if (run[0]) {
      const automationId = run[0].automation_id;
      const isSuccess = result.status === "completed";

      // Update automation stats using raw SQL
      if (isSuccess) {
        this.db.$client.prepare(`
          UPDATE automation
          SET successful_runs = successful_runs + 1, updated_at = ?
          WHERE id = ?
        `).run(now, automationId);
      } else {
        this.db.$client.prepare(`
          UPDATE automation
          SET failed_runs = failed_runs + 1, updated_at = ?
          WHERE id = ?
        `).run(now, automationId);
      }

      if (result.cost) {
        this.db.$client.prepare(`
          UPDATE automation
          SET total_cost = total_cost + ?, updated_at = ?
          WHERE id = ?
        `).run(result.cost, now, automationId);
      }
    }
  }

  /**
   * Get automation runs
   */
  async getRuns(automationId: string, limit = 50) {
    return this.db
      .select()
      .from(automationRun)
      .where(eq(automationRun.automation_id, automationId))
      .orderBy(desc(automationRun.started_at))
      .limit(limit);
  }

  /**
   * Get automation statistics
   */
  async getStats(id: string) {
    const auto = await this.get(id);
    if (!auto) return null;

    const runs = await this.getRuns(id, 1000);

    return {
      automation: auto,
      total_runs: auto.total_runs,
      successful_runs: auto.successful_runs,
      failed_runs: auto.failed_runs,
      success_rate: auto.total_runs > 0 ? (auto.successful_runs / auto.total_runs) * 100 : 0,
      total_cost: auto.total_cost,
      recent_runs: runs.slice(0, 10),
    };
  }

  /**
   * Test trigger (dry run)
   */
  async testTrigger(id: string): Promise<{
    success: boolean;
    message: string;
    would_create_ticket: boolean;
    selected_employee?: string;
  }> {
    const auto = await this.get(id);
    if (!auto) {
      return {
        success: false,
        message: "Automation not found",
        would_create_ticket: false,
      };
    }

    if (!auto.enabled) {
      return {
        success: false,
        message: "Automation is not enabled",
        would_create_ticket: false,
      };
    }

    // In a real implementation, this would:
    // 1. Parse the trigger_config
    // 2. Match against event sources
    // 3. Select employee based on employee_selector
    // 4. Return what would happen

    return {
      success: true,
      message: "Test trigger completed successfully",
      would_create_ticket: true,
      selected_employee: "test-employee",
    };
  }
}