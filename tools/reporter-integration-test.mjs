// Test reporter integration (issue #377)
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../packages/core/src/index.ts";
import { migrate } from "../packages/core/src/db.ts";
import { ReporterIntegrationManager } from "../packages/core/src/reporter-integration.ts";

describe("Reporter Integration", () => {
  let db;
  let manager;

  before(async () => {
    db = openDb(":memory:");
    migrate(db);
    manager = new ReporterIntegrationManager(db);
  });

  after(() => {
    if (db && db.$client) {
      db.$client.close();
    }
  });

  it("should create report policy", async () => {
    const config = {
      automation_id: "auto_test_1",
      targets: [
        { type: "user", id: "user_123" },
        { type: "workspace", id: "ws_456" },
      ],
      report_level: "on_completion",
      format: "auto",
    };

    const id = await manager.setPolicy(config, "test-user");
    assert.ok(id);
    assert.ok(id.startsWith("rpolicy_"));

    const policy = await manager.getPolicy("auto_test_1");
    assert.equal(policy.report_level, "on_completion");
    assert.equal(policy.enabled, 1);
  });

  it("should update report policy", async () => {
    const config = {
      automation_id: "auto_test_2",
      targets: [{ type: "user", id: "user_1" }],
      report_level: "immediate",
    };

    await manager.setPolicy(config, "test-user");

    // Update to digest
    const updatedConfig = {
      automation_id: "auto_test_2",
      targets: [{ type: "user", id: "user_1" }],
      report_level: "digest",
      format: "digest",
    };

    await manager.setPolicy(updatedConfig, "test-user");

    const policy = await manager.getPolicy("auto_test_2");
    assert.equal(policy.report_level, "digest");
    assert.equal(policy.format, "digest");
  });

  it("should create report", async () => {
    const config = {
      automation_id: "auto_test_3",
      ticket_id: "ticket_123",
      title: "Test Report",
      summary: "This is a test report",
      details: { key: "value" },
      artifacts: ["artifact_1", "artifact_2"],
      target_type: "user",
      target_id: "user_789",
    };

    const id = await manager.createReport(config);
    assert.ok(id);
    assert.ok(id.startsWith("report_"));

    const report = await manager.getReport(id);
    assert.equal(report.title, "Test Report");
    assert.equal(report.status, "pending");
  });

  it("should list reports for automation", async () => {
    await manager.createReport({
      automation_id: "auto_test_4",
      ticket_id: "ticket_1",
      title: "Report 1",
      summary: "Summary 1",
      target_type: "user",
      target_id: "user_1",
    });

    await manager.createReport({
      automation_id: "auto_test_4",
      ticket_id: "ticket_2",
      title: "Report 2",
      summary: "Summary 2",
      target_type: "user",
      target_id: "user_2",
    });

    const reports = await manager.listReports("auto_test_4");
    assert.ok(Array.isArray(reports));
    assert.ok(reports.length >= 2);
  });

  it("should filter reports by status", async () => {
    const reportId = await manager.createReport({
      automation_id: "auto_test_5",
      ticket_id: "ticket_1",
      title: "Test Report",
      summary: "Summary",
      target_type: "user",
      target_id: "user_1",
    });

    await manager.markReportSent(reportId);

    const sentReports = await manager.listReports("auto_test_5", { status: "sent" });
    assert.ok(sentReports.length > 0);
  });

  it("should mark report as sent", async () => {
    const reportId = await manager.createReport({
      automation_id: "auto_test_6",
      ticket_id: "ticket_1",
      title: "Test Report",
      summary: "Summary",
      target_type: "user",
      target_id: "user_1",
    });

    await manager.markReportSent(reportId);

    const report = await manager.getReport(reportId);
    assert.equal(report.status, "sent");
    assert.ok(report.sent_at);
  });

  it("should mark report as failed", async () => {
    const reportId = await manager.createReport({
      automation_id: "auto_test_7",
      ticket_id: "ticket_1",
      title: "Test Report",
      summary: "Summary",
      target_type: "user",
      target_id: "user_1",
    });

    await manager.markReportFailed(reportId, "Delivery failed");

    const report = await manager.getReport(reportId);
    assert.equal(report.status, "failed");
    assert.equal(report.error_message, "Delivery failed");
  });

  it("should mark report as read", async () => {
    const reportId = await manager.createReport({
      automation_id: "auto_test_8",
      ticket_id: "ticket_1",
      title: "Test Report",
      summary: "Summary",
      target_type: "user",
      target_id: "user_1",
    });

    await manager.markReportSent(reportId);
    await manager.markReportRead(reportId);

    const report = await manager.getReport(reportId);
    assert.equal(report.status, "read");
    assert.ok(report.read_at);
  });

  it("should deliver report to multiple targets", async () => {
    const policyConfig = {
      automation_id: "auto_test_9",
      targets: [
        { type: "user", id: "user_1" },
        { type: "workspace", id: "ws_1" },
        { type: "channel", id: "ch_1", channelType: "feishu", channelId: "feishu_ch_1" },
      ],
      report_level: "on_completion",
    };

    await manager.setPolicy(policyConfig, "test-user");

    const result = await manager.deliverReport("auto_test_9", "ticket_123", {
      title: "Multi-target Report",
      summary: "This report goes to multiple targets",
      details: { test: true },
      artifacts: ["artifact_1"],
    });

    assert.ok(result.success);
    assert.equal(result.reportsCreated, 3);
    assert.equal(result.errors.length, 0);
  });

  it("should get report stats", async () => {
    const automationId = "auto_test_10";

    await manager.createReport({
      automation_id: automationId,
      ticket_id: "ticket_1",
      title: "Report 1",
      summary: "Summary 1",
      target_type: "user",
      target_id: "user_1",
    });

    const reportId2 = await manager.createReport({
      automation_id: automationId,
      ticket_id: "ticket_2",
      title: "Report 2",
      summary: "Summary 2",
      target_type: "user",
      target_id: "user_2",
    });

    await manager.markReportSent(reportId2);

    const stats = await manager.getStats(automationId);
    assert.ok(stats.total >= 2);
    assert.ok(stats.sent >= 1);
  });

  it("should get level description", () => {
    const immediate = ReporterIntegrationManager.getLevelDescription("immediate");
    assert.equal(immediate.name, "Immediate");
    assert.ok(immediate.useCases.length > 0);

    const digest = ReporterIntegrationManager.getLevelDescription("digest");
    assert.equal(digest.name, "Digest");
    assert.ok(digest.useCases.includes("Daily summary"));
  });

  it("should test delivery", async () => {
    const policyConfig = {
      automation_id: "auto_test_11",
      targets: [
        { type: "user", id: "user_1" },
        { type: "channel", id: "ch_1" },
      ],
      report_level: "on_completion",
    };

    await manager.setPolicy(policyConfig, "test-user");

    const result = await manager.testDelivery("auto_test_11");
    assert.ok(result.success);
    assert.equal(result.targets.length, 2);
  });

  it("should disable policy", async () => {
    const policyConfig = {
      automation_id: "auto_test_12",
      targets: [{ type: "user", id: "user_1" }],
      report_level: "on_completion",
    };

    await manager.setPolicy(policyConfig, "test-user");
    await manager.setPolicyEnabled("auto_test_12", false);

    const result = await manager.deliverReport("auto_test_12", "ticket_1", {
      title: "Test",
      summary: "Test",
    });

    assert.equal(result.success, false);
    assert.ok(result.errors.some(e => e.includes("No active")));
  });

  it("should handle channel target with filter", async () => {
    const policyConfig = {
      automation_id: "auto_test_13",
      targets: [
        {
          type: "channel",
          id: "ch_security",
          channelType: "feishu",
          channelId: "feishu_security_team",
          filter: {
            tags: ["security", "critical"],
          },
        },
      ],
      report_level: "exception_only",
    };

    await manager.setPolicy(policyConfig, "test-user");

    const result = await manager.deliverReport("auto_test_13", "ticket_1", {
      title: "Security Alert",
      summary: "Critical security issue found",
      artifacts: ["artifact_sec_1"],
    });

    assert.ok(result.success);
    assert.equal(result.reportsCreated, 1);
  });
});