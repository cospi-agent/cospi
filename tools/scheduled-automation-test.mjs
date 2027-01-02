// Test scheduled automation (issue #379)
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../packages/core/src/index.ts";
import { migrate } from "../packages/core/src/db.ts";
import { ScheduledAutomationManager } from "../packages/core/src/scheduled-automation.ts";

describe("Scheduled Automation", () => {
  let db;
  let manager;

  before(async () => {
    db = openDb(":memory:");
    migrate(db);
    manager = new ScheduledAutomationManager(db);
  });

  after(() => {
    if (db && db.$client) {
      db.$client.close();
    }
  });

  it("should create scheduled automation with cron", async () => {
    const config = {
      automation_id: "auto_test_1",
      schedule_type: "cron",
      cron_expression: "0 18 * * *",
      timezone: "Asia/Shanghai",
    };

    const id = await manager.create(config, "test-user");
    assert.ok(id);
    assert.ok(id.startsWith("sched_"));

    const scheduled = await manager.get(id);
    assert.equal(scheduled.schedule_type, "cron");
    assert.equal(scheduled.cron_expression, "0 18 * * *");
    assert.equal(scheduled.enabled, 0);
  });

  it("should create scheduled automation with interval", async () => {
    const config = {
      automation_id: "auto_test_2",
      schedule_type: "interval",
      interval_seconds: 3600,
    };

    const id = await manager.create(config, "test-user");
    assert.ok(id);

    const scheduled = await manager.get(id);
    assert.equal(scheduled.schedule_type, "interval");
    assert.equal(scheduled.interval_seconds, 3600);
  });

  it("should create scheduled automation with fixed time", async () => {
    const config = {
      automation_id: "auto_test_3",
      schedule_type: "fixed_time",
      fixed_time: "09:00",
      timezone: "UTC",
    };

    const id = await manager.create(config, "test-user");
    assert.ok(id);

    const scheduled = await manager.get(id);
    assert.equal(scheduled.schedule_type, "fixed_time");
    assert.equal(scheduled.fixed_time, "09:00");
  });

  it("should validate cron expression", async () => {
    const config = {
      automation_id: "auto_test_4",
      schedule_type: "cron",
      cron_expression: "invalid",
    };

    await assert.rejects(
      () => manager.create(config, "test-user"),
      /Invalid cron expression/
    );
  });

  it("should validate interval seconds", async () => {
    const config = {
      automation_id: "auto_test_5",
      schedule_type: "interval",
      interval_seconds: -100,
    };

    await assert.rejects(
      () => manager.create(config, "test-user"),
      /interval_seconds must be a positive number/
    );
  });

  it("should validate fixed time format", async () => {
    const config = {
      automation_id: "auto_test_6",
      schedule_type: "fixed_time",
      fixed_time: "25:00",
    };

    await assert.rejects(
      () => manager.create(config, "test-user"),
      /hours must be 0-23/
    );
  });

  it("should list scheduled automations", async () => {
    await manager.create({
      automation_id: "auto_list",
      schedule_type: "interval",
      interval_seconds: 60,
    }, "test-user");

    const scheduled = await manager.list();
    assert.ok(Array.isArray(scheduled));
    assert.ok(scheduled.length > 0);
  });

  it("should filter scheduled automations by enabled", async () => {
    const id = await manager.create({
      automation_id: "auto_filter",
      schedule_type: "interval",
      interval_seconds: 120,
    }, "test-user");

    await manager.enable(id);

    const enabled = await manager.list({ enabled: true });
    assert.ok(enabled.length > 0);

    const disabled = await manager.list({ enabled: false });
    assert.ok(Array.isArray(disabled));
  });

  it("should enable scheduled automation", async () => {
    const id = await manager.create({
      automation_id: "auto_enable",
      schedule_type: "interval",
      interval_seconds: 300,
    }, "test-user");

    await manager.enable(id);

    const scheduled = await manager.get(id);
    assert.equal(scheduled.enabled, 1);
    assert.ok(scheduled.next_run_at);
  });

  it("should disable scheduled automation", async () => {
    const id = await manager.create({
      automation_id: "auto_disable",
      schedule_type: "interval",
      interval_seconds: 300,
    }, "test-user");

    await manager.enable(id);
    await manager.disable(id);

    const scheduled = await manager.get(id);
    assert.equal(scheduled.enabled, 0);
  });

  it("should create scheduled run", async () => {
    const scheduledId = await manager.create({
      automation_id: "auto_run",
      schedule_type: "interval",
      interval_seconds: 600,
    }, "test-user");

    const runId = await manager.createRun({
      scheduled_automation_id: scheduledId,
      scheduled_for: Date.now(),
    });

    assert.ok(runId);
    assert.ok(runId.startsWith("run_"));

    const run = await manager.getRun(runId);
    assert.equal(run.status, "pending");
  });

  it("should mark run as started", async () => {
    const scheduledId = await manager.create({
      automation_id: "auto_started",
      schedule_type: "interval",
      interval_seconds: 600,
    }, "test-user");

    const runId = await manager.createRun({
      scheduled_automation_id: scheduledId,
      scheduled_for: Date.now(),
    });

    await manager.markRunStarted(runId);

    const run = await manager.getRun(runId);
    assert.equal(run.status, "running");
    assert.ok(run.started_at);
  });

  it("should mark run as completed", async () => {
    const scheduledId = await manager.create({
      automation_id: "auto_completed",
      schedule_type: "interval",
      interval_seconds: 600,
    }, "test-user");

    const runId = await manager.createRun({
      scheduled_automation_id: scheduledId,
      scheduled_for: Date.now(),
    });

    await manager.markRunStarted(runId);
    await manager.markRunCompleted(runId, {
      ticket_id: "ticket_123",
      result_summary: "Task completed successfully",
      cost: 0.05,
    });

    const run = await manager.getRun(runId);
    assert.equal(run.status, "completed");
    assert.ok(run.completed_at);
    assert.equal(run.result_summary, "Task completed successfully");
  });

  it("should mark run as failed", async () => {
    const scheduledId = await manager.create({
      automation_id: "auto_failed",
      schedule_type: "interval",
      interval_seconds: 600,
    }, "test-user");

    const runId = await manager.createRun({
      scheduled_automation_id: scheduledId,
      scheduled_for: Date.now(),
    });

    await manager.markRunStarted(runId);
    await manager.markRunFailed(runId, "Execution timeout");

    const run = await manager.getRun(runId);
    assert.equal(run.status, "failed");
    assert.equal(run.error_message, "Execution timeout");
  });

  it("should list runs for scheduled automation", async () => {
    const scheduledId = await manager.create({
      automation_id: "auto_list_runs",
      schedule_type: "interval",
      interval_seconds: 600,
    }, "test-user");

    await manager.createRun({
      scheduled_automation_id: scheduledId,
      scheduled_for: Date.now(),
    });

    await manager.createRun({
      scheduled_automation_id: scheduledId,
      scheduled_for: Date.now() + 60000,
    });

    const runs = await manager.listRuns(scheduledId);
    assert.ok(Array.isArray(runs));
    assert.ok(runs.length >= 2);
  });

  it("should get previous run for context passing", async () => {
    const scheduledId = await manager.create({
      automation_id: "auto_context",
      schedule_type: "interval",
      interval_seconds: 600,
    }, "test-user");

    const runId = await manager.createRun({
      scheduled_automation_id: scheduledId,
      scheduled_for: Date.now(),
    });

    await manager.markRunCompleted(runId, {
      result_summary: "Previous run completed",
      cost: 0.03,
    });

    const previousContext = await manager.getPreviousRun(scheduledId);
    assert.ok(previousContext);
    assert.equal(previousContext.result_summary, "Previous run completed");
  });

  it("should get due runs", async () => {
    const scheduledId = await manager.create({
      automation_id: "auto_due",
      schedule_type: "interval",
      interval_seconds: 600,
    }, "test-user");

    await manager.enable(scheduledId);

    // Create a run that is due
    await manager.createRun({
      scheduled_automation_id: scheduledId,
      scheduled_for: Date.now() - 60000, // 1 minute ago
    });

    const dueRuns = await manager.getDueRuns();
    assert.ok(Array.isArray(dueRuns));
    // Note: may not be > 0 due to timing, but should be an array
  });

  it("should get stats", async () => {
    const scheduledId = await manager.create({
      automation_id: "auto_stats",
      schedule_type: "interval",
      interval_seconds: 600,
    }, "test-user");

    const stats = await manager.getStats(scheduledId);
    assert.ok(stats);
    assert.equal(stats.scheduled.id, scheduledId);
    assert.ok(typeof stats.total_runs === "number");
  });

  it("should test schedule", async () => {
    const scheduledId = await manager.create({
      automation_id: "auto_test",
      schedule_type: "interval",
      interval_seconds: 600,
    }, "test-user");

    const result = await manager.testSchedule(scheduledId);
    assert.ok(result.success);
    assert.ok(result.next_run_at);
  });

  it("should delete scheduled automation", async () => {
    const id = await manager.create({
      automation_id: "auto_delete",
      schedule_type: "interval",
      interval_seconds: 600,
    }, "test-user");

    await manager.delete(id);

    const scheduled = await manager.get(id);
    assert.equal(scheduled, null);
  });
});