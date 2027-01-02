// Test automation management (issue #374)
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../packages/core/src/index.ts";
import { migrate } from "../packages/core/src/db.ts";
import { AutomationManager } from "../packages/core/src/automation.ts";

describe("Automation Management", () => {
  let db;
  let manager;

  before(async () => {
    db = openDb(":memory:");
    migrate(db);
    manager = new AutomationManager(db);
  });

  after(() => {
    if (db && db.$client) {
      db.$client.close();
    }
  });

  it("should create automation", async () => {
    const config = {
      name: "Test Automation",
      description: "A test automation",
      employee_selector: { type: "specific", id: "test-employee" },
      employee_scope: "personal",
      trigger_config: { type: "event", event_types: ["test.event"] },
      execution_mode: "autonomous",
      max_retries: 3,
      permissions: ["read", "write"],
      reporting_config: { targets: ["user"] },
    };

    const id = await manager.create(config, "test-user");
    assert.ok(id);
    assert.ok(id.startsWith("auto_"));

    const automation = await manager.get(id);
    assert.equal(automation.name, "Test Automation");
    assert.equal(automation.enabled, 0);
    assert.equal(automation.status, "draft");
  });

  it("should list automations", async () => {
    const automations = await manager.list();
    assert.ok(Array.isArray(automations));
    assert.ok(automations.length > 0);
  });

  it("should filter automations by status", async () => {
    const drafts = await manager.list({ status: "draft" });
    assert.ok(Array.isArray(drafts));
  });

  it("should enable automation", async () => {
    const config = {
      name: "Enable Test",
      employee_selector: { type: "specific", id: "test" },
      employee_scope: "personal",
      trigger_config: { type: "event" },
      execution_mode: "autonomous",
      permissions: [],
      reporting_config: {},
    };

    const id = await manager.create(config, "test-user");
    await manager.enable(id);

    const automation = await manager.get(id);
    assert.equal(automation.enabled, 1);
    assert.equal(automation.status, "active");
  });

  it("should disable automation", async () => {
    const config = {
      name: "Disable Test",
      employee_selector: { type: "specific", id: "test" },
      employee_scope: "personal",
      trigger_config: { type: "event" },
      execution_mode: "autonomous",
      permissions: [],
      reporting_config: {},
    };

    const id = await manager.create(config, "test-user");
    await manager.enable(id);
    await manager.disable(id);

    const automation = await manager.get(id);
    assert.equal(automation.enabled, 0);
    assert.equal(automation.status, "paused");
  });

  it("should update automation", async () => {
    const config = {
      name: "Update Test",
      employee_selector: { type: "specific", id: "test" },
      employee_scope: "personal",
      trigger_config: { type: "event" },
      execution_mode: "autonomous",
      permissions: [],
      reporting_config: {},
    };

    const id = await manager.create(config, "test-user");
    await manager.update(id, { name: "Updated Name", description: "Updated" });

    const automation = await manager.get(id);
    assert.equal(automation.name, "Updated Name");
    assert.equal(automation.description, "Updated");
  });

  it("should record automation run", async () => {
    const config = {
      name: "Run Test",
      employee_selector: { type: "specific", id: "test" },
      employee_scope: "personal",
      trigger_config: { type: "event" },
      execution_mode: "autonomous",
      permissions: [],
      reporting_config: {},
    };

    const automationId = await manager.create(config, "test-user");
    await manager.enable(automationId);

    const automation = await manager.get(automationId);
    const runId = await manager.recordRun({
      automation_id: automationId,
      automation_version: automation.version,
      trigger_type: "manual",
      ticket_id: "ticket_test",
      employee_id: "employee_test",
    });

    assert.ok(runId);
    assert.ok(runId.startsWith("run_"));

    const runs = await manager.getRuns(automationId);
    assert.ok(runs.length > 0);
    assert.equal(runs[0].status, "running");
  });

  it("should complete automation run", async () => {
    const config = {
      name: "Complete Test",
      employee_selector: { type: "specific", id: "test" },
      employee_scope: "personal",
      trigger_config: { type: "event" },
      execution_mode: "autonomous",
      permissions: [],
      reporting_config: {},
    };

    const automationId = await manager.create(config, "test-user");
    await manager.enable(automationId);

    const automation = await manager.get(automationId);
    const runId = await manager.recordRun({
      automation_id: automationId,
      automation_version: automation.version,
      trigger_type: "manual",
      ticket_id: "ticket_test",
      employee_id: "employee_test",
    });

    await manager.completeRun(runId, {
      status: "completed",
      result_summary: "Test completed",
      cost: 0.01,
    });

    const runs = await manager.getRuns(automationId);
    assert.equal(runs[0].status, "completed");
    assert.equal(runs[0].result_summary, "Test completed");
  });

  it("should get automation stats", async () => {
    const config = {
      name: "Stats Test",
      employee_selector: { type: "specific", id: "test" },
      employee_scope: "personal",
      trigger_config: { type: "event" },
      execution_mode: "autonomous",
      permissions: [],
      reporting_config: {},
    };

    const automationId = await manager.create(config, "test-user");
    await manager.enable(automationId);

    const stats = await manager.getStats(automationId);
    assert.ok(stats);
    assert.equal(stats.automation.id, automationId);
    assert.ok(typeof stats.total_runs === "number");
  });

  it("should test trigger", async () => {
    const config = {
      name: "Trigger Test",
      employee_selector: { type: "specific", id: "test" },
      employee_scope: "personal",
      trigger_config: { type: "event" },
      execution_mode: "autonomous",
      permissions: [],
      reporting_config: {},
    };

    const automationId = await manager.create(config, "test-user");
    await manager.enable(automationId);

    const result = await manager.testTrigger(automationId);
    assert.ok(result.success);
    assert.ok(result.would_create_ticket);
  });

  it("should delete automation", async () => {
    const config = {
      name: "Delete Test",
      employee_selector: { type: "specific", id: "test" },
      employee_scope: "personal",
      trigger_config: { type: "event" },
      execution_mode: "autonomous",
      permissions: [],
      reporting_config: {},
    };

    const id = await manager.create(config, "test-user");
    await manager.delete(id);

    const automation = await manager.get(id);
    assert.equal(automation, null);
  });
});