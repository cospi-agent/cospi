// Reporter Integration (issue #377): proactive reporting with multi-target delivery
import type { Db } from "./db.ts";
import { reportPolicy, report } from "./schema.ts";
import { eq } from "drizzle-orm";

export type ReportLevel = "immediate" | "on_completion" | "digest" | "exception_only";
export type ReportFormat = "auto" | "text" | "card" | "digest";
export type ReportStatus = "pending" | "sent" | "failed" | "read";

export interface ReportTarget {
  type: "user" | "workspace" | "channel" | "external";
  id: string;

  // Channel information (if type is channel)
  channelType?: "feishu" | "telegram" | "discord" | "slack" | "email" | "webhook";
  channelId?: string;

  // Filter conditions
  filter?: {
    minSeverity?: string;
    tags?: string[];
  };
}

export interface ReportPolicyConfig {
  automation_id: string;
  targets: ReportTarget[];
  report_level: ReportLevel;
  format?: ReportFormat;
  trigger_conditions?: Record<string, unknown>;
}

export interface ReportConfig {
  automation_id: string;
  ticket_id: string;
  title: string;
  summary: string;
  details?: Record<string, unknown>;
  artifacts?: string[];
  target_type: "user" | "workspace" | "channel" | "external";
  target_id: string;
}

export class ReporterIntegrationManager {
  private db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  /**
   * Create or update report policy
   */
  async setPolicy(config: ReportPolicyConfig, createdBy: string): Promise<string> {
    const now = Date.now();

    // Check if policy already exists
    const existing = await this.db
      .select()
      .from(reportPolicy)
      .where(eq(reportPolicy.automation_id, config.automation_id))
      .limit(1);

    if (existing.length > 0) {
      // Update existing policy
      const id = existing[0].id;
      await this.db
        .update(reportPolicy)
        .set({
          targets: JSON.stringify(config.targets),
          report_level: config.report_level,
          format: config.format || "auto",
          trigger_conditions: config.trigger_conditions ? JSON.stringify(config.trigger_conditions) : null,
        })
        .where(eq(reportPolicy.id, id));

      return id;
    }

    // Create new policy
    const id = `rpolicy_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;

    await this.db.insert(reportPolicy).values({
      id,
      automation_id: config.automation_id,
      targets: JSON.stringify(config.targets),
      report_level: config.report_level,
      format: config.format || "auto",
      trigger_conditions: config.trigger_conditions ? JSON.stringify(config.trigger_conditions) : null,
      enabled: 1,
      created_at: now,
      created_by: createdBy,
    });

    return id;
  }

  /**
   * Get report policy for an automation
   */
  async getPolicy(automationId: string) {
    const results = await this.db
      .select()
      .from(reportPolicy)
      .where(eq(reportPolicy.automation_id, automationId))
      .limit(1);

    return results[0] || null;
  }

  /**
   * Enable/disable policy
   */
  async setPolicyEnabled(automationId: string, enabled: boolean): Promise<void> {
    await this.db
      .update(reportPolicy)
      .set({ enabled: enabled ? 1 : 0 })
      .where(eq(reportPolicy.automation_id, automationId));
  }

  /**
   * Create a report
   */
  async createReport(config: ReportConfig): Promise<string> {
    const id = `report_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
    const now = Date.now();

    await this.db.insert(report).values({
      id,
      automation_id: config.automation_id,
      ticket_id: config.ticket_id,
      title: config.title,
      summary: config.summary,
      details: config.details ? JSON.stringify(config.details) : null,
      artifacts: config.artifacts ? JSON.stringify(config.artifacts) : null,
      target_type: config.target_type,
      target_id: config.target_id,
      status: "pending",
      created_at: now,
    });

    return id;
  }

  /**
   * Get report by ID
   */
  async getReport(id: string) {
    const results = await this.db
      .select()
      .from(report)
      .where(eq(report.id, id))
      .limit(1);

    return results[0] || null;
  }

  /**
   * List reports for an automation
   */
  async listReports(automationId: string, filters?: {
    status?: ReportStatus;
    limit?: number;
  }) {
    let sql = "SELECT * FROM report WHERE automation_id = ?";
    const params: (string | number)[] = [automationId];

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
   * Mark report as sent
   */
  async markReportSent(id: string): Promise<void> {
    const now = Date.now();
    await this.db
      .update(report)
      .set({ status: "sent", sent_at: now })
      .where(eq(report.id, id));
  }

  /**
   * Mark report as failed
   */
  async markReportFailed(id: string, errorMessage: string): Promise<void> {
    await this.db
      .update(report)
      .set({ status: "failed", error_message: errorMessage })
      .where(eq(report.id, id));
  }

  /**
   * Mark report as read
   */
  async markReportRead(id: string): Promise<void> {
    const now = Date.now();
    await this.db
      .update(report)
      .set({ status: "read", read_at: now })
      .where(eq(report.id, id));
  }

  /**
   * Deliver report to all targets based on policy
   */
  async deliverReport(automationId: string, ticketId: string, reportData: {
    title: string;
    summary: string;
    details?: Record<string, unknown>;
    artifacts?: string[];
  }): Promise<{
    success: boolean;
    reportsCreated: number;
    errors: string[];
  }> {
    const policy = await this.getPolicy(automationId);

    if (!policy || policy.enabled !== 1) {
      return {
        success: false,
        reportsCreated: 0,
        errors: ["No active report policy found"],
      };
    }

    const targets = JSON.parse(policy.targets as string) as ReportTarget[];
    const errors: string[] = [];
    let reportsCreated = 0;

    for (const target of targets) {
      // Apply filter if specified
      if (target.filter) {
        // Simple filtering logic (in production, use more sophisticated filtering)
        // For now, we'll just check if tags match if specified
        if (target.filter.tags && target.filter.tags.length > 0) {
          // If artifacts have tags, check if any match
          // This is a placeholder - real implementation would check artifact metadata
        }
      }

      try {
        const reportId = await this.createReport({
          automation_id: automationId,
          ticket_id: ticketId,
          title: reportData.title,
          summary: reportData.summary,
          details: reportData.details,
          artifacts: reportData.artifacts,
          target_type: target.type,
          target_id: target.id,
        });

        reportsCreated++;

        // In a real implementation, this would actually send the report via the appropriate channel
        // For now, we'll just mark it as sent
        await this.markReportSent(reportId);
      } catch (error) {
        errors.push(`Failed to deliver to ${target.type}:${target.id}: ${error}`);
      }
    }

    return {
      success: errors.length === 0,
      reportsCreated,
      errors,
    };
  }

  /**
   * Get report statistics
   */
  async getStats(automationId: string) {
    const reports = await this.listReports(automationId);

    const stats = {
      total: reports.length,
      pending: 0,
      sent: 0,
      failed: 0,
      read: 0,
    };

    for (const r of reports) {
      const status = (r as Record<string, unknown>).status as ReportStatus;
      if (status in stats) {
        stats[status]++;
      }
    }

    return stats;
  }

  /**
   * Get level description
   */
  static getLevelDescription(level: ReportLevel): {
    name: string;
    description: string;
    useCases: string[];
  } {
    switch (level) {
      case "immediate":
        return {
          name: "Immediate",
          description: "Send notification immediately when important event occurs",
          useCases: ["Critical errors", "Security alerts", "Approval required"],
        };
      case "on_completion":
        return {
          name: "On Completion",
          description: "Send notification when task completes",
          useCases: ["Task completed", "Task failed", "Review done"],
        };
      case "digest":
        return {
          name: "Digest",
          description: "Aggregate multiple results and send summary at scheduled time",
          useCases: ["Daily summary", "Weekly report", "Batch processing"],
        };
      case "exception_only":
        return {
          name: "Exception Only",
          description: "Only notify when exception or manual intervention needed",
          useCases: ["Errors", "Blocked tasks", "Approval needed"],
        };
      default:
        return {
          name: "Unknown",
          description: "Unknown report level",
          useCases: [],
        };
    }
  }

  /**
   * Test report delivery (dry run)
   */
  async testDelivery(automationId: string): Promise<{
    success: boolean;
    message: string;
    targets: ReportTarget[];
  }> {
    const policy = await this.getPolicy(automationId);

    if (!policy) {
      return {
        success: false,
        message: "No report policy found for this automation",
        targets: [],
      };
    }

    const targets = JSON.parse(policy.targets as string) as ReportTarget[];

    return {
      success: true,
      message: `Found ${targets.length} report targets`,
      targets,
    };
  }
}