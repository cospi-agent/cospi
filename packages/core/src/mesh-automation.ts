// Mesh Automation (issue #381): cross-COSPI instance task delegation
import type { Db } from "./db.ts";
import { meshAutomation, meshDelegationRun } from "./schema.ts";
import { eq } from "drizzle-orm";

export type DelegationStatus = "pending" | "delegated" | "completed" | "failed" | "timeout";

export interface MeshAutomationConfig {
  automation_id: string;
  source_node_id: string;
  target_node_id: string;
  delegation_policy: {
    permission_check: boolean;
    context_passing: "minimal" | "full" | "none";
    timeout_seconds?: number;
    retry_policy?: {
      max_retries: number;
      backoff_seconds?: number;
    };
    fallback_to_source?: boolean;
  };
  routing_rules: {
    project?: string | string[];
    repository?: string | string[];
    branch?: string | string[];
    labels?: string[];
    logic?: "and" | "or";
  };
}

export interface DelegationRunConfig {
  mesh_automation_id: string;
  event_id: string;
  source_ticket_id: string;
  source_employee_id: string;
}

export interface DelegationResult {
  target_ticket_id?: string;
  target_employee_id?: string;
  result_artifacts?: string[];
  result_summary?: string;
  cost?: number;
  duration_seconds?: number;
}

export class MeshAutomationManager {
  private db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  /**
   * Create a mesh automation
   */
  async create(config: MeshAutomationConfig, createdBy: string): Promise<string> {
    const id = `meshauto_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
    const now = Date.now();

    await this.db.insert(meshAutomation).values({
      id,
      automation_id: config.automation_id,
      source_node_id: config.source_node_id,
      target_node_id: config.target_node_id,
      delegation_policy: JSON.stringify(config.delegation_policy),
      routing_rules: JSON.stringify(config.routing_rules),
      enabled: 0,
      total_delegations: 0,
      successful_delegations: 0,
      failed_delegations: 0,
      created_at: now,
      created_by: createdBy,
      updated_at: now,
    });

    return id;
  }

  /**
   * Get mesh automation by ID
   */
  async get(id: string) {
    const results = await this.db
      .select()
      .from(meshAutomation)
      .where(eq(meshAutomation.id, id))
      .limit(1);

    return results[0] || null;
  }

  /**
   * List mesh automations
   */
  async list(filters?: {
    enabled?: boolean;
    source_node_id?: string;
    target_node_id?: string;
  }) {
    let sql = "SELECT * FROM mesh_automation WHERE 1=1";
    const params: (string | number)[] = [];

    if (filters?.enabled !== undefined) {
      sql += " AND enabled = ?";
      params.push(filters.enabled ? 1 : 0);
    }

    if (filters?.source_node_id) {
      sql += " AND source_node_id = ?";
      params.push(filters.source_node_id);
    }

    if (filters?.target_node_id) {
      sql += " AND target_node_id = ?";
      params.push(filters.target_node_id);
    }

    sql += " ORDER BY created_at DESC";

    const results = await this.db.$client.prepare(sql).all(...params);
    return results as unknown[];
  }

  /**
   * Enable mesh automation
   */
  async enable(id: string): Promise<void> {
    const now = Date.now();
    await this.db
      .update(meshAutomation)
      .set({ enabled: 1, updated_at: now })
      .where(eq(meshAutomation.id, id));
  }

  /**
   * Disable mesh automation
   */
  async disable(id: string): Promise<void> {
    const now = Date.now();
    await this.db
      .update(meshAutomation)
      .set({ enabled: 0, updated_at: now })
      .where(eq(meshAutomation.id, id));
  }

  /**
   * Delete mesh automation
   */
  async delete(id: string): Promise<void> {
    await this.db.delete(meshAutomation).where(eq(meshAutomation.id, id));
  }

  /**
   * Check if routing rules match the event context
   */
  matchesRoutingRules(routingRules: MeshAutomationConfig["routing_rules"], eventContext: Record<string, unknown>): boolean {
    const logic = routingRules.logic || "and";
    let matchCount = 0;
    let totalConditions = 0;

    // Check project
    if (routingRules.project) {
      totalConditions++;
      const projects = Array.isArray(routingRules.project) ? routingRules.project : [routingRules.project];
      const eventProject = eventContext.project as string;
      if (eventProject && projects.includes(eventProject)) {
        matchCount++;
      }
    }

    // Check repository
    if (routingRules.repository) {
      totalConditions++;
      const repos = Array.isArray(routingRules.repository) ? routingRules.repository : [routingRules.repository];
      const eventRepo = eventContext.repository as string;
      if (eventRepo && repos.includes(eventRepo)) {
        matchCount++;
      }
    }

    // Check branch
    if (routingRules.branch) {
      totalConditions++;
      const branches = Array.isArray(routingRules.branch) ? routingRules.branch : [routingRules.branch];
      const eventBranch = eventContext.branch as string;
      if (eventBranch && branches.includes(eventBranch)) {
        matchCount++;
      }
    }

    // Check labels
    if (routingRules.labels && routingRules.labels.length > 0) {
      totalConditions++;
      const eventLabels = (eventContext.labels as string[]) || [];
      const hasMatchingLabel = routingRules.labels.some(label => eventLabels.includes(label));
      if (hasMatchingLabel) {
        matchCount++;
      }
    }

    // If no conditions specified, it's a wildcard match
    if (totalConditions === 0) {
      return true;
    }

    // For "and" logic, all conditions must match
    if (logic === "and" && matchCount < totalConditions) {
      return false;
    }

    // For "or" logic, at least one condition must match
    if (logic === "or" && matchCount === 0) {
      return false;
    }

    return true;
  }

  /**
   * Create a delegation run
   */
  async createDelegationRun(config: DelegationRunConfig): Promise<string> {
    const id = `meshdel_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
    const now = Date.now();

    await this.db.insert(meshDelegationRun).values({
      id,
      mesh_automation_id: config.mesh_automation_id,
      event_id: config.event_id,
      source_ticket_id: config.source_ticket_id,
      source_employee_id: config.source_employee_id,
      status: "pending",
      created_at: now,
    });

    // Update automation statistics
    this.db.$client.prepare(`
      UPDATE mesh_automation
      SET total_delegations = total_delegations + 1, updated_at = ?
      WHERE id = ?
    `).run(now, config.mesh_automation_id);

    return id;
  }

  /**
   * Get delegation run by ID
   */
  async getDelegationRun(id: string) {
    const results = await this.db
      .select()
      .from(meshDelegationRun)
      .where(eq(meshDelegationRun.id, id))
      .limit(1);

    return results[0] || null;
  }

  /**
   * List delegation runs for a mesh automation
   */
  async listDelegationRuns(meshAutomationId: string, filters?: {
    status?: DelegationStatus;
    limit?: number;
  }) {
    let sql = "SELECT * FROM mesh_delegation_run WHERE mesh_automation_id = ?";
    const params: (string | number)[] = [meshAutomationId];

    if (filters?.status) {
      sql += " AND status = ?";
      params.push(filters.status);
    }

    sql += " ORDER BY created_at DESC";

    if (filters?.limit) {
      sql += " LIMIT ?";
      params.push(filters.limit);
    }

    const results = await this.db.$client.prepare(sql).all(...params);
    return results as unknown[];
  }

  /**
   * Mark delegation as delegated
   */
  async markDelegated(delegationId: string, targetTicketId: string, targetEmployeeId: string): Promise<void> {
    await this.db
      .update(meshDelegationRun)
      .set({
        status: "delegated",
        target_ticket_id: targetTicketId,
        target_employee_id: targetEmployeeId,
      })
      .where(eq(meshDelegationRun.id, delegationId));
  }

  /**
   * Mark delegation as completed
   */
  async markCompleted(delegationId: string, result: DelegationResult): Promise<void> {
    const now = Date.now();

    await this.db
      .update(meshDelegationRun)
      .set({
        status: "completed",
        target_ticket_id: result.target_ticket_id || null,
        target_employee_id: result.target_employee_id || null,
        result_artifacts: result.result_artifacts ? JSON.stringify(result.result_artifacts) : null,
        result_summary: result.result_summary || null,
        cost: result.cost || null,
        duration_seconds: result.duration_seconds || null,
        completed_at: now,
      })
      .where(eq(meshDelegationRun.id, delegationId));

    // Update automation statistics
    const run = await this.getDelegationRun(delegationId);
    if (run) {
      const automationId = run.mesh_automation_id as string;
      
      this.db.$client.prepare(`
        UPDATE mesh_automation
        SET successful_delegations = successful_delegations + 1, updated_at = ?
        WHERE id = ?
      `).run(now, automationId);
    }
  }

  /**
   * Mark delegation as failed
   */
  async markFailed(delegationId: string, errorMessage: string): Promise<void> {
    const now = Date.now();

    await this.db
      .update(meshDelegationRun)
      .set({
        status: "failed",
        error_message: errorMessage,
        completed_at: now,
      })
      .where(eq(meshDelegationRun.id, delegationId));

    // Update automation statistics
    const run = await this.getDelegationRun(delegationId);
    if (run) {
      const automationId = run.mesh_automation_id as string;
      
      this.db.$client.prepare(`
        UPDATE mesh_automation
        SET failed_delegations = failed_delegations + 1, updated_at = ?
        WHERE id = ?
      `).run(now, automationId);
    }
  }

  /**
   * Mark delegation as timeout
   */
  async markTimeout(delegationId: string): Promise<void> {
    const now = Date.now();

    await this.db
      .update(meshDelegationRun)
      .set({
        status: "timeout",
        error_message: "Delegation timeout",
        completed_at: now,
      })
      .where(eq(meshDelegationRun.id, delegationId));

    // Update automation statistics
    const run = await this.getDelegationRun(delegationId);
    if (run) {
      const automationId = run.mesh_automation_id as string;
      
      this.db.$client.prepare(`
        UPDATE mesh_automation
        SET failed_delegations = failed_delegations + 1, updated_at = ?
        WHERE id = ?
      `).run(now, automationId);
    }
  }

  /**
   * Get statistics
   */
  async getStats(meshAutomationId: string) {
    const automation = await this.get(meshAutomationId);
    if (!automation) return null;

    const runs = await this.listDelegationRuns(meshAutomationId, { limit: 100 });

    return {
      automation,
      total_delegations: automation.total_delegations,
      successful_delegations: automation.successful_delegations,
      failed_delegations: automation.failed_delegations,
      success_rate: (automation.total_delegations as number) > 0 
        ? ((automation.successful_delegations as number) / (automation.total_delegations as number)) * 100 
        : 0,
      recent_runs: runs.slice(0, 10),
    };
  }

  /**
   * Test mesh automation (dry run)
   */
  async testAutomation(id: string, eventContext: Record<string, unknown>): Promise<{
    success: boolean;
    message: string;
    routing_match?: boolean;
    target_node_id?: string;
  }> {
    const automation = await this.get(id);
    if (!automation) {
      return {
        success: false,
        message: "Mesh automation not found",
      };
    }

    const routingRules = JSON.parse(automation.routing_rules as string) as MeshAutomationConfig["routing_rules"];
    const routingMatch = this.matchesRoutingRules(routingRules, eventContext);

    if (!routingMatch) {
      return {
        success: false,
        message: "Routing rules do not match the event context",
        routing_match: false,
      };
    }

    return {
      success: true,
      message: "Mesh automation test completed successfully",
      routing_match: true,
      target_node_id: automation.target_node_id as string,
    };
  }

  /**
   * Get delegation status description
   */
  static getStatusDescription(status: DelegationStatus): {
    name: string;
    description: string;
  } {
    switch (status) {
      case "pending":
        return {
          name: "Pending",
          description: "Delegation created, waiting to be processed",
        };
      case "delegated":
        return {
          name: "Delegated",
          description: "Delegation sent to target node, awaiting completion",
        };
      case "completed":
        return {
          name: "Completed",
          description: "Delegation completed successfully",
        };
      case "failed":
        return {
          name: "Failed",
          description: "Delegation failed with error",
        };
      case "timeout":
        return {
          name: "Timeout",
          description: "Delegation timed out",
        };
      default:
        return {
          name: "Unknown",
          description: "Unknown delegation status",
        };
    }
  }
}