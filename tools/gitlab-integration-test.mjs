// Test GitLab integration (issue #378)
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../packages/core/src/index.ts";
import { migrate } from "../packages/core/src/db.ts";
import { GitLabIntegrationManager } from "../packages/core/src/gitlab-integration.ts";

describe("GitLab Integration", () => {
  let db;
  let manager;

  before(async () => {
    db = openDb(":memory:");
    migrate(db);
    manager = new GitLabIntegrationManager(db);
  });

  after(() => {
    if (db && db.$client) {
      db.$client.close();
    }
  });

  it("should track MR", async () => {
    const config = {
      project_id: "cospi-agent/cospi",
      mr_iid: 123,
      mr_url: "https://gitlab.com/cospi-agent/cospi/-/merge_requests/123",
      last_processed_commit_sha: "abc123",
      automation_id: "auto_gitlab_mr",
      primary_ticket_id: "ticket_123",
      employee_id: "emp_gitlab_reviewer",
    };

    const id = await manager.trackMr(config);
    assert.ok(id);
    assert.ok(id.startsWith("mrtrack_"));

    const tracking = await manager.getTracking(id);
    assert.equal(tracking.project_id, "cospi-agent/cospi");
    assert.equal(tracking.mr_iid, 123);
    assert.equal(tracking.status, "tracking");
  });

  it("should update existing MR tracking", async () => {
    const config = {
      project_id: "cospi-agent/cospi",
      mr_iid: 124,
      mr_url: "https://gitlab.com/cospi-agent/cospi/-/merge_requests/124",
      last_processed_commit_sha: "def456",
      automation_id: "auto_gitlab_mr",
      primary_ticket_id: "ticket_124",
      employee_id: "emp_gitlab_reviewer",
    };

    await manager.trackMr(config);

    // Update with new commit
    const updatedConfig = {
      ...config,
      last_processed_commit_sha: "ghi789",
    };

    const id = await manager.trackMr(updatedConfig);
    const tracking = await manager.getTracking(id);

    assert.equal(tracking.last_processed_commit_sha, "ghi789");
  });

  it("should get tracking by MR", async () => {
    await manager.trackMr({
      project_id: "test-project",
      mr_iid: 200,
      mr_url: "https://gitlab.com/test-project/-/merge_requests/200",
      last_processed_commit_sha: "xyz789",
      automation_id: "auto_test",
      primary_ticket_id: "ticket_200",
      employee_id: "emp_test",
    });

    const tracking = await manager.getTrackingByMr("test-project", 200);
    assert.ok(tracking);
    assert.equal(tracking.project_id, "test-project");
    assert.equal(tracking.mr_iid, 200);
  });

  it("should list tracked MRs", async () => {
    await manager.trackMr({
      project_id: "list-test",
      mr_iid: 300,
      mr_url: "https://gitlab.com/list-test/-/merge_requests/300",
      last_processed_commit_sha: "abc",
      automation_id: "auto_list",
      primary_ticket_id: "ticket_300",
      employee_id: "emp_list",
    });

    const mrs = await manager.listTrackedMrs({ project_id: "list-test" });
    assert.ok(Array.isArray(mrs));
    assert.ok(mrs.length > 0);
  });

  it("should create review", async () => {
    const trackingId = await manager.trackMr({
      project_id: "review-test",
      mr_iid: 400,
      mr_url: "https://gitlab.com/review-test/-/merge_requests/400",
      last_processed_commit_sha: "review123",
      automation_id: "auto_review",
      primary_ticket_id: "ticket_400",
      employee_id: "emp_review",
    });

    const reviewConfig = {
      tracking_id: trackingId,
      commit_sha: "review123",
      commit_message: "Add new feature",
      author: "developer",
      review_type: "initial",
      findings: [
        {
          type: "code_quality",
          severity: "medium",
          file: "src/example.ts",
          line: 42,
          description: "Function is too complex",
          suggestion: "Break into smaller functions",
        },
      ],
      summary: "Code review completed with medium risk",
      risk_level: "medium",
      actions_taken: [
        {
          type: "comment",
          target: "merge_request",
          result: "success",
        },
      ],
    };

    const reviewId = await manager.createReview(reviewConfig);
    assert.ok(reviewId);
    assert.ok(reviewId.startsWith("mrreview_"));

    const review = await manager.getReview(reviewId);
    assert.equal(review.risk_level, "medium");
    assert.equal(review.status, "completed");
  });

  it("should list reviews for MR", async () => {
    const trackingId = await manager.trackMr({
      project_id: "reviews-list",
      mr_iid: 500,
      mr_url: "https://gitlab.com/reviews-list/-/merge_requests/500",
      last_processed_commit_sha: "commit1",
      automation_id: "auto_reviews_list",
      primary_ticket_id: "ticket_500",
      employee_id: "emp_reviews_list",
    });

    await manager.createReview({
      tracking_id: trackingId,
      commit_sha: "commit1",
      review_type: "initial",
      findings: [],
      summary: "Initial review",
      risk_level: "low",
    });

    const reviews = await manager.listReviews(trackingId);
    assert.ok(Array.isArray(reviews));
    assert.ok(reviews.length > 0);
  });

  it("should check if commit is processed", async () => {
    const trackingId = await manager.trackMr({
      project_id: "processed-test",
      mr_iid: 600,
      mr_url: "https://gitlab.com/processed-test/-/merge_requests/600",
      last_processed_commit_sha: "processed123",
      automation_id: "auto_processed",
      primary_ticket_id: "ticket_600",
      employee_id: "emp_processed",
    });

    const isProcessed = await manager.isCommitProcessed(trackingId, "processed123");
    assert.ok(isProcessed);

    const isNotProcessed = await manager.isCommitProcessed(trackingId, "different123");
    assert.equal(isNotProcessed, false);
  });

  it("should determine review type", async () => {
    const trackingId = await manager.trackMr({
      project_id: "type-test",
      mr_iid: 700,
      mr_url: "https://gitlab.com/type-test/-/merge_requests/700",
      last_processed_commit_sha: "type123",
      automation_id: "auto_type",
      primary_ticket_id: "ticket_700",
      employee_id: "emp_type",
    });

    // First review should be initial
    const type1 = await manager.determineReviewType(trackingId, "newcommit");
    assert.equal(type1, "initial");

    // Create a review to update stats
    await manager.createReview({
      tracking_id: trackingId,
      commit_sha: "type123",
      review_type: "initial",
      findings: [],
      summary: "Test review",
      risk_level: "low",
    });

    // Same commit should be recheck
    const type2 = await manager.determineReviewType(trackingId, "type123");
    assert.equal(type2, "recheck");

    // Different commit should be incremental
    const type3 = await manager.determineReviewType(trackingId, "anothercommit");
    assert.equal(type3, "incremental");
  });

  it("should assess risk level", () => {
    const lowRisk = GitLabIntegrationManager.assessRiskLevel([
      { severity: "low" },
      { severity: "low" },
    ]);
    assert.equal(lowRisk, "low");

    const mediumRisk = GitLabIntegrationManager.assessRiskLevel([
      { severity: "low" },
      { severity: "medium" },
    ]);
    assert.equal(mediumRisk, "medium");

    const highRisk = GitLabIntegrationManager.assessRiskLevel([
      { severity: "medium" },
      { severity: "high" },
    ]);
    assert.equal(highRisk, "high");

    const criticalRisk = GitLabIntegrationManager.assessRiskLevel([
      { severity: "high" },
      { severity: "critical" },
    ]);
    assert.equal(criticalRisk, "critical");

    const noFindings = GitLabIntegrationManager.assessRiskLevel([]);
    assert.equal(noFindings, "low");
  });

  it("should mark MR as completed", async () => {
    const trackingId = await manager.trackMr({
      project_id: "complete-test",
      mr_iid: 800,
      mr_url: "https://gitlab.com/complete-test/-/merge_requests/800",
      last_processed_commit_sha: "complete123",
      automation_id: "auto_complete",
      primary_ticket_id: "ticket_800",
      employee_id: "emp_complete",
    });

    await manager.markMrCompleted(trackingId);

    const tracking = await manager.getTracking(trackingId);
    assert.equal(tracking.status, "completed");
  });

  it("should mark MR as closed", async () => {
    const trackingId = await manager.trackMr({
      project_id: "close-test",
      mr_iid: 900,
      mr_url: "https://gitlab.com/close-test/-/merge_requests/900",
      last_processed_commit_sha: "close123",
      automation_id: "auto_close",
      primary_ticket_id: "ticket_900",
      employee_id: "emp_close",
    });

    await manager.markMrClosed(trackingId);

    const tracking = await manager.getTracking(trackingId);
    assert.equal(tracking.status, "closed");
  });

  it("should get stats", async () => {
    const stats = await manager.getStats();
    assert.ok(typeof stats.total_tracked === "number");
    assert.ok(typeof stats.tracking === "number");
    assert.ok(typeof stats.completed === "number");
  });

  it("should process GitLab event", async () => {
    const event = {
      event_type: "merge_request.open",
      project_id: "event-test",
      mr_iid: 1000,
      mr_url: "https://gitlab.com/event-test/-/merge_requests/1000",
      commit_sha: "event123",
      commit_message: "New MR",
      author: "developer",
    };

    const result = await manager.processEvent(
      event,
      "auto_event",
      "ticket_1000",
      "emp_event",
    );

    assert.ok(result.success);
    assert.ok(result.trackingId);
    // Message could be "MR tracked..." or "Commit already processed..."
    assert.ok(result.message.includes("tracked") || result.message.includes("processed"));
  });

  it("should process MR merge event", async () => {
    // First track an MR
    const trackingId = await manager.trackMr({
      project_id: "merge-event-test",
      mr_iid: 1100,
      mr_url: "https://gitlab.com/merge-event-test/-/merge_requests/1100",
      last_processed_commit_sha: "merge123",
      automation_id: "auto_merge_event",
      primary_ticket_id: "ticket_1100",
      employee_id: "emp_merge_event",
    });

    // Then process merge event
    const event = {
      event_type: "merge_request.merge",
      project_id: "merge-event-test",
      mr_iid: 1100,
      mr_url: "https://gitlab.com/merge-event-test/-/merge_requests/1100",
      commit_sha: "merge123",
    };

    const result = await manager.processEvent(
      event,
      "auto_merge_event",
      "ticket_1100",
      "emp_merge_event",
    );

    assert.ok(result.success);
    assert.ok(result.message.includes("completed"));

    const tracking = await manager.getTracking(trackingId);
    assert.equal(tracking.status, "completed");
  });

  it("should get risk level description", () => {
    const low = GitLabIntegrationManager.getRiskLevelDescription("low");
    assert.equal(low.name, "Low Risk");
    assert.ok(low.recommendedAction.length > 0);

    const critical = GitLabIntegrationManager.getRiskLevelDescription("critical");
    assert.equal(critical.name, "Critical Risk");
    assert.ok(critical.recommendedAction.includes("Block"));
  });
});