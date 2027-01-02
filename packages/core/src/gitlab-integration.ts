// GitLab Integration (issue #378): MR automatic review and continuous tracking
import type { Db } from "./db.ts";
import { gitlabMrTracking, gitlabMrReview } from "./schema.ts";
import { eq } from "drizzle-orm";

export type MrStatus = "tracking" | "completed" | "closed";
export type ReviewType = "initial" | "incremental" | "recheck";
export type RiskLevel = "low" | "medium" | "high" | "critical";
export type ReviewStatus = "completed" | "failed" | "pending_approval";

export interface GitLabEvent {
  event_type: string;
  project_id: string;
  mr_iid: number;
  mr_url: string;
  commit_sha: string;
  commit_message?: string;
  author?: string;
  target_branch?: string;
  source_branch?: string;
  labels?: string[];
}

export interface MrTrackingConfig {
  project_id: string;
  mr_iid: number;
  mr_url: string;
  last_processed_commit_sha: string;
  automation_id: string;
  primary_ticket_id: string;
  employee_id: string;
}

export interface ReviewConfig {
  tracking_id: string;
  commit_sha: string;
  commit_message?: string;
  author?: string;
  review_type: ReviewType;
  findings: Array<{
    type: string;
    severity: RiskLevel;
    file?: string;
    line?: number;
    description: string;
    suggestion?: string;
  }>;
  summary: string;
  risk_level: RiskLevel;
  actions_taken?: Array<{
    type: string;
    target: string;
    result: string;
  }>;
}

export class GitLabIntegrationManager {
  private db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  /**
   * Create or update MR tracking
   */
  async trackMr(config: MrTrackingConfig): Promise<string> {
    const now = Date.now();

    // Try to find by project_id and mr_iid
    const results = await this.db.$client.prepare(`
      SELECT * FROM gitlab_mr_tracking
      WHERE project_id = ? AND mr_iid = ?
    `).all(config.project_id, config.mr_iid) as Array<Record<string, unknown>>;

    if (results.length > 0) {
      // Update existing tracking
      const id = results[0].id as string;
      await this.db
        .update(gitlabMrTracking)
        .set({
          last_processed_commit_sha: config.last_processed_commit_sha,
          last_processed_at: now,
          updated_at: now,
        })
        .where(eq(gitlabMrTracking.id, id));

      return id;
    }

    // Create new tracking
    const id = `mrtrack_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;

    await this.db.insert(gitlabMrTracking).values({
      id,
      project_id: config.project_id,
      mr_iid: config.mr_iid,
      mr_url: config.mr_url,
      last_processed_commit_sha: config.last_processed_commit_sha,
      last_processed_at: now,
      status: "tracking",
      automation_id: config.automation_id,
      primary_ticket_id: config.primary_ticket_id,
      employee_id: config.employee_id,
      total_commits_processed: 0,
      total_reviews_generated: 0,
      total_issues_found: 0,
      created_at: now,
      updated_at: now,
    });

    return id;
  }

  /**
   * Get MR tracking by ID
   */
  async getTracking(id: string) {
    const results = await this.db
      .select()
      .from(gitlabMrTracking)
      .where(eq(gitlabMrTracking.id, id))
      .limit(1);

    return results[0] || null;
  }

  /**
   * Get MR tracking by project and MR IID
   */
  async getTrackingByMr(projectId: string, mrIid: number) {
    const results = await this.db.$client.prepare(`
      SELECT * FROM gitlab_mr_tracking
      WHERE project_id = ? AND mr_iid = ?
    `).all(projectId, mrIid) as Array<Record<string, unknown>>;

    return results.length > 0 ? results[0] : null;
  }

  /**
   * List tracked MRs
   */
  async listTrackedMrs(filters?: {
    status?: MrStatus;
    project_id?: string;
    limit?: number;
  }) {
    let sql = "SELECT * FROM gitlab_mr_tracking WHERE 1=1";
    const params: (string | number)[] = [];

    if (filters?.status) {
      sql += " AND status = ?";
      params.push(filters.status);
    }

    if (filters?.project_id) {
      sql += " AND project_id = ?";
      params.push(filters.project_id);
    }

    sql += " ORDER BY last_processed_at DESC";

    if (filters?.limit) {
      sql += " LIMIT ?";
      params.push(filters.limit);
    }

    const results = await this.db.$client.prepare(sql).all(...params);
    return results as unknown[];
  }

  /**
   * Create a review
   */
  async createReview(config: ReviewConfig): Promise<string> {
    const id = `mrreview_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
    const now = Date.now();

    await this.db.insert(gitlabMrReview).values({
      id,
      tracking_id: config.tracking_id,
      commit_sha: config.commit_sha,
      commit_message: config.commit_message || null,
      author: config.author || null,
      review_type: config.review_type,
      findings: JSON.stringify(config.findings),
      summary: config.summary,
      risk_level: config.risk_level,
      actions_taken: config.actions_taken ? JSON.stringify(config.actions_taken) : null,
      status: "completed",
      created_at: now,
    });

    // Update tracking statistics
    const tracking = await this.getTracking(config.tracking_id);
    if (tracking) {
      const now = Date.now();
      await this.db
        .update(gitlabMrTracking)
        .set({
          last_processed_commit_sha: config.commit_sha,
          last_processed_at: now,
          total_commits_processed: (tracking.total_commits_processed as number) + 1,
          total_reviews_generated: (tracking.total_reviews_generated as number) + 1,
          total_issues_found: (tracking.total_issues_found as number) + config.findings.length,
          updated_at: now,
        })
        .where(eq(gitlabMrTracking.id, config.tracking_id));
    }

    return id;
  }

  /**
   * Get review by ID
   */
  async getReview(id: string) {
    const results = await this.db
      .select()
      .from(gitlabMrReview)
      .where(eq(gitlabMrReview.id, id))
      .limit(1);

    return results[0] || null;
  }

  /**
   * List reviews for a tracked MR
   */
  async listReviews(trackingId: string, filters?: {
    status?: ReviewStatus;
    limit?: number;
  }) {
    let sql = "SELECT * FROM gitlab_mr_review WHERE tracking_id = ?";
    const params: (string | number)[] = [trackingId];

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
   * Check if commit has been processed
   */
  async isCommitProcessed(trackingId: string, commitSha: string): Promise<boolean> {
    const tracking = await this.getTracking(trackingId);
    if (!tracking) return false;

    return tracking.last_processed_commit_sha === commitSha;
  }

  /**
   * Determine review type based on tracking state
   */
  async determineReviewType(trackingId: string, commitSha: string): Promise<ReviewType> {
    const tracking = await this.getTracking(trackingId);
    if (!tracking) return "initial";

    // If this is the first commit being processed, it's an initial review
    if ((tracking.total_commits_processed as number) === 0) {
      return "initial";
    }

    // If the commit is the same as last processed, it's a recheck
    if (tracking.last_processed_commit_sha === commitSha) {
      return "recheck";
    }

    // Otherwise, it's an incremental review
    return "incremental";
  }

  /**
   * Assess risk level based on findings
   */
  static assessRiskLevel(findings: Array<{ severity: RiskLevel }>): RiskLevel {
    if (findings.length === 0) return "low";

    const severities = findings.map(f => f.severity);

    if (severities.includes("critical")) return "critical";
    if (severities.includes("high")) return "high";
    if (severities.includes("medium")) return "medium";
    return "low";
  }

  /**
   * Mark MR as completed
   */
  async markMrCompleted(trackingId: string): Promise<void> {
    const now = Date.now();
    await this.db
      .update(gitlabMrTracking)
      .set({ status: "completed", updated_at: now })
      .where(eq(gitlabMrTracking.id, trackingId));
  }

  /**
   * Mark MR as closed
   */
  async markMrClosed(trackingId: string): Promise<void> {
    const now = Date.now();
    await this.db
      .update(gitlabMrTracking)
      .set({ status: "closed", updated_at: now })
      .where(eq(gitlabMrTracking.id, trackingId));
  }

  /**
   * Get tracking statistics
   */
  async getStats() {
    const results = await this.db.$client.prepare(`
      SELECT
        COUNT(*) as total_tracked,
        SUM(CASE WHEN status = 'tracking' THEN 1 ELSE 0 END) as tracking,
        SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) as completed,
        SUM(CASE WHEN status = 'closed' THEN 1 ELSE 0 END) as closed,
        SUM(total_commits_processed) as total_commits,
        SUM(total_reviews_generated) as total_reviews,
        SUM(total_issues_found) as total_issues
      FROM gitlab_mr_tracking
    `).get();

    return results as Record<string, number>;
  }

  /**
   * Process GitLab event
   */
  async processEvent(event: GitLabEvent, automationId: string, primaryTicketId: string, employeeId: string): Promise<{
    success: boolean;
    trackingId?: string;
    reviewId?: string;
    message: string;
  }> {
    // Handle different event types
    switch (event.event_type) {
      case "merge_request.open":
      case "merge_request.update":
        // Track or update MR
        const trackingId = await this.trackMr({
          project_id: event.project_id,
          mr_iid: event.mr_iid,
          mr_url: event.mr_url,
          last_processed_commit_sha: event.commit_sha,
          automation_id: automationId,
          primary_ticket_id: primaryTicketId,
          employee_id: employeeId,
        });

        // Check if commit has been processed
        const isProcessed = await this.isCommitProcessed(trackingId, event.commit_sha);
        if (isProcessed) {
          return {
            success: true,
            trackingId,
            message: "Commit already processed, skipping review",
          };
        }

        // Determine review type
        const reviewType = await this.determineReviewType(trackingId, event.commit_sha);

        // In a real implementation, this would trigger the actual review process
        // For now, we'll just create a placeholder review
        return {
          success: true,
          trackingId,
          message: `MR tracked, ${reviewType} review would be triggered`,
        };

      case "merge_request.merge":
      case "merge_request.close":
        // Mark MR as completed or closed
        const tracking = await this.getTrackingByMr(event.project_id, event.mr_iid);
        if (tracking) {
          if (event.event_type === "merge_request.merge") {
            await this.markMrCompleted(tracking.id as string);
          } else {
            await this.markMrClosed(tracking.id as string);
          }
        }

        return {
          success: true,
          message: `MR marked as ${event.event_type === "merge_request.merge" ? "completed" : "closed"}`,
        };

      default:
        return {
          success: false,
          message: `Unknown event type: ${event.event_type}`,
        };
    }
  }

  /**
   * Get risk level description
   */
  static getRiskLevelDescription(level: RiskLevel): {
    name: string;
    description: string;
    recommendedAction: string;
  } {
    switch (level) {
      case "low":
        return {
          name: "Low Risk",
          description: "Minor issues, no blocking problems",
          recommendedAction: "Auto-approve or suggest minor improvements",
        };
      case "medium":
        return {
          name: "Medium Risk",
          description: "Some issues that should be addressed",
          recommendedAction: "Request changes or suggest improvements",
        };
      case "high":
        return {
          name: "High Risk",
          description: "Significant issues, requires attention",
          recommendedAction: "Block merge until issues are resolved",
        };
      case "critical":
        return {
          name: "Critical Risk",
          description: "Critical issues, security or data integrity concerns",
          recommendedAction: "Block merge, require immediate attention",
        };
      default:
        return {
          name: "Unknown",
          description: "Unknown risk level",
          recommendedAction: "Manual review required",
        };
    }
  }
}