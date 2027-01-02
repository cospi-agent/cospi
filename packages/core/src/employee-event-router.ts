// Employee Event Binding & Router (issue #375): bind employees to automations for automatic event dispatch
import type { Db } from "./db.ts";
import { employeeEventBinding } from "./schema.ts";
import { eq, desc } from "drizzle-orm";

export interface MatchConditions {
  // Project/repository matching
  project?: string | string[];
  repository?: string | string[];

  // Branch matching
  targetBranch?: string | string[];
  sourceBranch?: string | string[];

  // Author matching
  author?: string | string[];

  // Label matching
  labels?: string[];

  // Event type matching
  eventTypes?: string[];

  // Custom conditions
  custom?: Record<string, unknown>;

  // Logic combination
  logic?: "and" | "or"; // default "and"
}

export interface EmployeeEventBindingConfig {
  employee_id: string;
  automation_id: string;
  binding_type: "primary" | "fallback" | "specialist";
  match_conditions: MatchConditions;
  priority?: number;
}

export interface NormalizedEvent {
  id: string;
  type: string;
  source_id: string;
  payload: Record<string, unknown>;
  headers?: Record<string, string>;
  received_at: number;
}

export interface BindingMatch {
  binding_id: string;
  employee_id: string;
  binding_type: string;
  priority: number;
  match_score: number;
}

export class EmployeeEventRouter {
  private db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  /**
   * Create a new employee event binding
   */
  async createBinding(config: EmployeeEventBindingConfig, createdBy: string): Promise<string> {
    const id = `bind_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
    const now = Date.now();

    await this.db.insert(employeeEventBinding).values({
      id,
      employee_id: config.employee_id,
      automation_id: config.automation_id,
      binding_type: config.binding_type,
      match_conditions: JSON.stringify(config.match_conditions),
      priority: config.priority ?? 0,
      enabled: 1,
      total_assigned: 0,
      created_at: now,
      created_by: createdBy,
    });

    return id;
  }

  /**
   * Get binding by ID
   */
  async getBinding(id: string) {
    const results = await this.db
      .select()
      .from(employeeEventBinding)
      .where(eq(employeeEventBinding.id, id))
      .limit(1);

    return results[0] || null;
  }

  /**
   * List bindings for an automation
   */
  async listBindings(automationId: string, filters?: {
    binding_type?: string;
    enabled?: boolean;
  }): Promise<Array<{
    id: string;
    employee_id: string;
    automation_id: string;
    binding_type: string;
    match_conditions: string;
    priority: number;
    enabled: number;
    total_assigned: number;
    last_assigned_at: number | null;
    created_at: number;
    created_by: string;
  }>> {
    let sql = "SELECT * FROM employee_event_binding WHERE automation_id = ?";
    const params: (string | number)[] = [automationId];

    if (filters?.binding_type) {
      sql += " AND binding_type = ?";
      params.push(filters.binding_type);
    }

    if (filters?.enabled !== undefined) {
      sql += " AND enabled = ?";
      params.push(filters.enabled ? 1 : 0);
    }

    sql += " ORDER BY priority DESC, created_at ASC";

    const results = await this.db.$client.prepare(sql).all(...params);
    return results as Array<{
      id: string;
      employee_id: string;
      automation_id: string;
      binding_type: string;
      match_conditions: string;
      priority: number;
      enabled: number;
      total_assigned: number;
      last_assigned_at: number | null;
      created_at: number;
      created_by: string;
    }>;
  }

  /**
   * Update binding
   */
  async updateBinding(id: string, updates: Partial<EmployeeEventBindingConfig>): Promise<void> {
    const updateData: Record<string, unknown> = {};

    if (updates.employee_id !== undefined) updateData.employee_id = updates.employee_id;
    if (updates.binding_type !== undefined) updateData.binding_type = updates.binding_type;
    if (updates.match_conditions !== undefined) {
      updateData.match_conditions = JSON.stringify(updates.match_conditions);
    }
    if (updates.priority !== undefined) updateData.priority = updates.priority;

    if (Object.keys(updateData).length > 0) {
      await this.db
        .update(employeeEventBinding)
        .set(updateData)
        .where(eq(employeeEventBinding.id, id));
    }
  }

  /**
   * Enable binding
   */
  async enableBinding(id: string): Promise<void> {
    await this.db
      .update(employeeEventBinding)
      .set({ enabled: 1 })
      .where(eq(employeeEventBinding.id, id));
  }

  /**
   * Disable binding
   */
  async disableBinding(id: string): Promise<void> {
    await this.db
      .update(employeeEventBinding)
      .set({ enabled: 0 })
      .where(eq(employeeEventBinding.id, id));
  }

  /**
   * Delete binding
   */
  async deleteBinding(id: string): Promise<void> {
    await this.db.delete(employeeEventBinding).where(eq(employeeEventBinding.id, id));
  }

  /**
   * Match event against bindings and select employee
   */
  async matchEvent(automationId: string, event: NormalizedEvent): Promise<BindingMatch | null> {
    // Get all enabled bindings for this automation
    const bindings = await this.listBindings(automationId, { enabled: true });

    if (bindings.length === 0) {
      return null;
    }

    // Parse event payload for matching
    const eventPayload = event.payload as Record<string, unknown>;

    // Find all matching bindings
    const matches: BindingMatch[] = [];

    for (const binding of bindings) {
      const matchConditions = JSON.parse(binding.match_conditions as string) as MatchConditions;
      const matchScore = this.calculateMatchScore(matchConditions, event, eventPayload);

      if (matchScore > 0) {
        matches.push({
          binding_id: binding.id as string,
          employee_id: binding.employee_id as string,
          binding_type: binding.binding_type as string,
          priority: binding.priority as number,
          match_score: matchScore,
        });
      }
    }

    if (matches.length === 0) {
      return null;
    }

    // Sort by binding type priority (specialist > primary > fallback), then by match score, then by priority
    matches.sort((a, b) => {
      // Binding type priority
      const typePriority = { specialist: 3, primary: 2, fallback: 1 };
      const aTypePriority = typePriority[a.binding_type as keyof typeof typePriority] || 0;
      const bTypePriority = typePriority[b.binding_type as keyof typeof typePriority] || 0;

      if (aTypePriority !== bTypePriority) {
        return bTypePriority - aTypePriority;
      }

      // Match score
      if (a.match_score !== b.match_score) {
        return b.match_score - a.match_score;
      }

      // Priority
      return b.priority - a.priority;
    });

    // Select the best match (or least loaded if we want load-aware selection)
    const bestMatch = matches[0];

    // Update binding statistics
    await this.updateBindingStats(bestMatch.binding_id);

    return bestMatch;
  }

  /**
   * Calculate match score for binding conditions
   */
  private calculateMatchScore(
    conditions: MatchConditions,
    event: NormalizedEvent,
    payload: Record<string, unknown>,
  ): number {
    let score = 0;
    let matchCount = 0;
    let totalConditions = 0;

    const logic = conditions.logic || "and";

    // Check project
    if (conditions.project) {
      totalConditions++;
      const projects = Array.isArray(conditions.project) ? conditions.project : [conditions.project];
      const eventProject = payload.project as string;
      if (eventProject && projects.includes(eventProject)) {
        score += 10;
        matchCount++;
      } else if (logic === "or") {
        score += 0;
      }
    }

    // Check repository
    if (conditions.repository) {
      totalConditions++;
      const repos = Array.isArray(conditions.repository) ? conditions.repository : [conditions.repository];
      const eventRepo = payload.repository as string;
      if (eventRepo && repos.includes(eventRepo)) {
        score += 10;
        matchCount++;
      }
    }

    // Check target branch
    if (conditions.targetBranch) {
      totalConditions++;
      const branches = Array.isArray(conditions.targetBranch) ? conditions.targetBranch : [conditions.targetBranch];
      const eventBranch = payload.target_branch as string;
      if (eventBranch && branches.includes(eventBranch)) {
        score += 5;
        matchCount++;
      }
    }

    // Check labels
    if (conditions.labels && conditions.labels.length > 0) {
      totalConditions++;
      const eventLabels = (payload.labels as string[]) || [];
      const hasMatchingLabel = conditions.labels.some(label => eventLabels.includes(label));
      if (hasMatchingLabel) {
        score += 8;
        matchCount++;
      }
    }

    // Check event types
    if (conditions.eventTypes && conditions.eventTypes.length > 0) {
      totalConditions++;
      if (conditions.eventTypes.includes(event.type)) {
        score += 15;
        matchCount++;
      }
    }

    // If no conditions specified, it's a wildcard match
    if (totalConditions === 0) {
      return 1;
    }

    // For "and" logic, all conditions must match
    if (logic === "and" && matchCount < totalConditions) {
      return 0;
    }

    // For "or" logic, at least one condition must match
    if (logic === "or" && matchCount === 0) {
      return 0;
    }

    return score;
  }

  /**
   * Update binding statistics
   */
  private async updateBindingStats(bindingId: string): Promise<void> {
    const now = Date.now();

    this.db.$client.prepare(`
      UPDATE employee_event_binding
      SET total_assigned = total_assigned + 1, last_assigned_at = ?
      WHERE id = ?
    `).run(now, bindingId);
  }

  /**
   * Get binding statistics
   */
  async getBindingStats(bindingId: string) {
    const binding = await this.getBinding(bindingId);
    if (!binding) return null;

    return {
      binding,
      total_assigned: binding.total_assigned,
      last_assigned_at: binding.last_assigned_at,
      is_active: binding.enabled === 1,
    };
  }

  /**
   * Test binding match (dry run)
   */
  async testBindingMatch(automationId: string, event: NormalizedEvent): Promise<{
    success: boolean;
    message: string;
    matches: BindingMatch[];
    selected?: BindingMatch;
  }> {
    const bindings = await this.listBindings(automationId, { enabled: true });

    if (bindings.length === 0) {
      return {
        success: false,
        message: "No enabled bindings found for this automation",
        matches: [],
      };
    }

    const eventPayload = event.payload as Record<string, unknown>;
    const matches: BindingMatch[] = [];

    for (const binding of bindings) {
      const matchConditions = JSON.parse(binding.match_conditions as string) as MatchConditions;
      const matchScore = this.calculateMatchScore(matchConditions, event, eventPayload);

      if (matchScore > 0) {
        matches.push({
          binding_id: binding.id as string,
          employee_id: binding.employee_id as string,
          binding_type: binding.binding_type as string,
          priority: binding.priority as number,
          match_score: matchScore,
        });
      }
    }

    if (matches.length === 0) {
      return {
        success: false,
        message: "No bindings matched the event",
        matches: [],
      };
    }

    // Sort matches
    matches.sort((a, b) => {
      const typePriority = { specialist: 3, primary: 2, fallback: 1 };
      const aTypePriority = typePriority[a.binding_type as keyof typeof typePriority] || 0;
      const bTypePriority = typePriority[b.binding_type as keyof typeof typePriority] || 0;

      if (aTypePriority !== bTypePriority) {
        return bTypePriority - aTypePriority;
      }

      if (a.match_score !== b.match_score) {
        return b.match_score - a.match_score;
      }

      return b.priority - a.priority;
    });

    return {
      success: true,
      message: `Found ${matches.length} matching bindings`,
      matches,
      selected: matches[0],
    };
  }
}