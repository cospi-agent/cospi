// Employee Autonomy Policy (issue #376): define autonomy levels and execution constraints
import type { Db } from "./db.ts";
import { employeeAutonomyPolicy, executionConstraint } from "./schema.ts";
import { eq } from "drizzle-orm";

export type AutonomyLevel = "L0" | "L1" | "L2" | "L3";

export interface AutonomyPolicyConfig {
  employee_id: string;
  autonomy_level: AutonomyLevel;
  allowed_operations: string[];
  forbidden_operations?: string[];
  constraints: Record<string, unknown>;
  approval_rules?: Array<{
    operation: string;
    condition?: string;
    approverRole?: string;
    timeout?: number;
  }>;
}

export interface ExecutionConstraintConfig {
  automation_id: string;
  constraint_type: "budget" | "time" | "retry" | "delegation_depth" | "custom";
  max_value?: number;
  max_count?: number;
  stop_condition?: Record<string, unknown>;
}

export interface PermissionCheckResult {
  allowed: boolean;
  reason: string;
  requiresApproval?: boolean;
  approvalRule?: {
    operation: string;
    condition?: string;
    approverRole?: string;
    timeout?: number;
  };
}

export class AutonomyPolicyManager {
  private db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  /**
   * Create or update autonomy policy for an employee
   */
  async setPolicy(config: AutonomyPolicyConfig, createdBy: string): Promise<string> {
    const now = Date.now();

    // Check if policy already exists
    const existing = await this.db
      .select()
      .from(employeeAutonomyPolicy)
      .where(eq(employeeAutonomyPolicy.employee_id, config.employee_id))
      .limit(1);

    if (existing.length > 0) {
      // Update existing policy
      const id = existing[0].id;
      await this.db
        .update(employeeAutonomyPolicy)
        .set({
          autonomy_level: config.autonomy_level,
          allowed_operations: JSON.stringify(config.allowed_operations),
          forbidden_operations: config.forbidden_operations ? JSON.stringify(config.forbidden_operations) : null,
          constraints: JSON.stringify(config.constraints),
          approval_rules: config.approval_rules ? JSON.stringify(config.approval_rules) : null,
          updated_at: now,
        })
        .where(eq(employeeAutonomyPolicy.id, id));

      return id;
    }

    // Create new policy
    const id = `policy_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;

    await this.db.insert(employeeAutonomyPolicy).values({
      id,
      employee_id: config.employee_id,
      autonomy_level: config.autonomy_level,
      allowed_operations: JSON.stringify(config.allowed_operations),
      forbidden_operations: config.forbidden_operations ? JSON.stringify(config.forbidden_operations) : null,
      constraints: JSON.stringify(config.constraints),
      approval_rules: config.approval_rules ? JSON.stringify(config.approval_rules) : null,
      enabled: 1,
      created_at: now,
      created_by: createdBy,
      updated_at: now,
    });

    return id;
  }

  /**
   * Get autonomy policy for an employee
   */
  async getPolicy(employeeId: string) {
    const results = await this.db
      .select()
      .from(employeeAutonomyPolicy)
      .where(eq(employeeAutonomyPolicy.employee_id, employeeId))
      .limit(1);

    return results[0] || null;
  }

  /**
   * Enable/disable policy
   */
  async setPolicyEnabled(employeeId: string, enabled: boolean): Promise<void> {
    const now = Date.now();
    await this.db
      .update(employeeAutonomyPolicy)
      .set({ enabled: enabled ? 1 : 0, updated_at: now })
      .where(eq(employeeAutonomyPolicy.employee_id, employeeId));
  }

  /**
   * Check if an operation is allowed
   */
  async checkPermission(employeeId: string, operation: string, context?: Record<string, unknown>): Promise<PermissionCheckResult> {
    const policy = await this.getPolicy(employeeId);

    if (!policy || policy.enabled !== 1) {
      return {
        allowed: false,
        reason: "No active autonomy policy found for employee",
      };
    }

    const autonomyLevel = policy.autonomy_level as AutonomyLevel;
    const allowedOps = JSON.parse(policy.allowed_operations as string) as string[];
    const forbiddenOps = policy.forbidden_operations ? JSON.parse(policy.forbidden_operations as string) as string[] : [];
    const approvalRules = policy.approval_rules ? JSON.parse(policy.approval_rules as string) as Array<{
      operation: string;
      condition?: string;
      approverRole?: string;
      timeout?: number;
    }> : [];

    // Check if operation is forbidden
    if (forbiddenOps.includes(operation)) {
      return {
        allowed: false,
        reason: `Operation '${operation}' is forbidden at autonomy level ${autonomyLevel}`,
      };
    }

    // Check if operation is allowed
    if (!allowedOps.includes(operation)) {
      return {
        allowed: false,
        reason: `Operation '${operation}' is not in allowed operations list for level ${autonomyLevel}`,
      };
    }

    // Check if operation requires approval
    const matchingRule = approvalRules.find(rule => {
      if (rule.operation !== operation) return false;
      if (!rule.condition || !context) return true;
      // Simple condition evaluation (in real implementation, use a proper expression evaluator)
      try {
        return this.evaluateCondition(rule.condition, context);
      } catch {
        return false;
      }
    });

    if (matchingRule) {
      return {
        allowed: true,
        reason: "Operation allowed but requires approval",
        requiresApproval: true,
        approvalRule: matchingRule,
      };
    }

    return {
      allowed: true,
      reason: "Operation allowed",
    };
  }

  /**
   * Evaluate a simple condition (placeholder for real expression evaluator)
   */
  private evaluateCondition(condition: string, context: Record<string, unknown>): boolean {
    // Simple evaluation for common patterns
    // In production, use a proper expression evaluator like jsonlogic or similar

    // Handle equality: "issue.severity == 'critical'"
    const eqMatch = condition.match(/(\w+)\.(\w+)\s*==\s*['"]([^'"]+)['"]/);
    if (eqMatch) {
      const [, obj, prop, value] = eqMatch;
      const objValue = context[obj];
      if (objValue && typeof objValue === "object") {
        return (objValue as Record<string, unknown>)[prop] === value;
      }
      return context[prop] === value;
    }

    // Handle inequality: "issue.severity != 'low'"
    const neqMatch = condition.match(/(\w+)\.(\w+)\s*!=\s*['"]([^'"]+)['"]/);
    if (neqMatch) {
      const [, obj, prop, value] = neqMatch;
      const objValue = context[obj];
      if (objValue && typeof objValue === "object") {
        return (objValue as Record<string, unknown>)[prop] !== value;
      }
      return context[prop] !== value;
    }

    // Default: if no pattern matches, assume it requires approval
    return true;
  }

  /**
   * Create execution constraint
   */
  async createConstraint(config: ExecutionConstraintConfig): Promise<string> {
    const id = `constraint_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
    const now = Date.now();

    await this.db.insert(executionConstraint).values({
      id,
      automation_id: config.automation_id,
      constraint_type: config.constraint_type,
      max_value: config.max_value || null,
      max_count: config.max_count || null,
      stop_condition: config.stop_condition ? JSON.stringify(config.stop_condition) : null,
      created_at: now,
    });

    return id;
  }

  /**
   * Get constraints for an automation
   */
  async getConstraints(automationId: string) {
    const results = await this.db
      .select()
      .from(executionConstraint)
      .where(eq(executionConstraint.automation_id, automationId));

    return results;
  }

  /**
   * Delete constraint
   */
  async deleteConstraint(id: string): Promise<void> {
    await this.db.delete(executionConstraint).where(eq(executionConstraint.id, id));
  }

  /**
   * Check if execution should stop based on constraints
   */
  async checkConstraints(
    automationId: string,
    currentUsage: {
      budget?: number;
      time?: number;
      retries?: number;
      delegationDepth?: number;
    },
  ): Promise<{
    shouldStop: boolean;
    reason?: string;
    violatedConstraints?: string[];
  }> {
    const constraints = await this.getConstraints(automationId);
    const violated: string[] = [];

    for (const constraint of constraints) {
      const type = constraint.constraint_type as string;
      const maxValue = constraint.max_value as number | null;
      const maxCount = constraint.max_count as number | null;

      switch (type) {
        case "budget":
          if (maxValue !== null && currentUsage.budget !== undefined && currentUsage.budget > maxValue) {
            violated.push(`budget: ${currentUsage.budget} > ${maxValue}`);
          }
          break;
        case "time":
          if (maxValue !== null && currentUsage.time !== undefined && currentUsage.time > maxValue) {
            violated.push(`time: ${currentUsage.time}s > ${maxValue}s`);
          }
          break;
        case "retry":
          if (maxCount !== null && currentUsage.retries !== undefined && currentUsage.retries > maxCount) {
            violated.push(`retry: ${currentUsage.retries} > ${maxCount}`);
          }
          break;
        case "delegation_depth":
          if (maxCount !== null && currentUsage.delegationDepth !== undefined && currentUsage.delegationDepth > maxCount) {
            violated.push(`delegation_depth: ${currentUsage.delegationDepth} > ${maxCount}`);
          }
          break;
      }
    }

    if (violated.length > 0) {
      return {
        shouldStop: true,
        reason: `Execution constraints violated: ${violated.join(", ")}`,
        violatedConstraints: violated,
      };
    }

    return {
      shouldStop: false,
    };
  }

  /**
   * Get autonomy level description
   */
  static getLevelDescription(level: AutonomyLevel): {
    name: string;
    description: string;
    capabilities: string[];
  } {
    switch (level) {
      case "L0":
        return {
          name: "Observe",
          description: "Listen, analyze, classify, generate reports. No external write operations.",
          capabilities: ["read", "analyze", "classify", "report"],
        };
      case "L1":
        return {
          name: "Recommend",
          description: "Generate solutions and suggest actions. Wait for human confirmation.",
          capabilities: ["read", "analyze", "suggest", "draft"],
        };
      case "L2":
        return {
          name: "Controlled Execute",
          description: "Execute within clearly authorized scope. Auto-comment, create tasks, update labels.",
          capabilities: ["read", "write", "comment", "create_task", "update_label"],
        };
      case "L3":
        return {
          name: "Autonomous Workflow",
          description: "Execute multiple steps, track events, delegate to other employees. Constrained by budget, permissions, time.",
          capabilities: ["read", "write", "delegate", "track", "coordinate"],
        };
      default:
        return {
          name: "Unknown",
          description: "Unknown autonomy level",
          capabilities: [],
        };
    }
  }
}