// Test mesh automation (issue #381)
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../packages/core/src/index.ts";
import { migrate } from "../packages/core/src/db.ts";
import { MeshAutomationManager } from "../packages/core/src/mesh-automation.ts";

describe("Mesh Automation", () => {
  let db;
  let manager;

  before(async () => {
    db = openDb(":memory:");
    migrate(db);
    manager = new MeshAutomationManager(db);
  });

  after(() => {
    if (db && db.$client) {
      db.$client.close();
    }
  });

  it("should create mesh automation", async () => {
    const config = {
      automation_id: "auto_gitlab_mr",
      source_node_id: "node_enterprise",
      target_node_id: "node_team",
      delegation_policy: {
        permission_check: true,
        context_passing: "minimal",
        timeout_seconds: 1800,
      },
      routing_rules: {
        project: ["cospi-agent/cospi", "cospi-agent/marketplace"],
        logic: "or",
      },
    };

    const id = await manager.create(config, "test-user");
    assert.ok(id);
    assert.ok(id.startsWith("meshauto_"));

    const automation = await manager.get(id);
    assert.equal(automation.source_node_id, "node_enterprise");
    assert.equal(automation.target_node_id, "node_team");
    assert.equal(automation.enabled, 0);
  });

  it("should list mesh automations", async () => {
    await manager.create({
      automation_id: "auto_list",
      source_node_id: "node_a",
      target_node_id: "node_b",
      delegation_policy: { permission_check: true, context_passing: "minimal" },
      routing_rules: { project: ["test"] },
    }, "test-user");

    const automations = await manager.list();
    assert.ok(Array.isArray(automations));
    assert.ok(automations.length > 0);
  });

  it("should filter mesh automations by enabled", async () => {
    const id = await manager.create({
      automation_id: "auto_filter",
      source_node_id: "node_filter",
      target_node_id: "node_target",
      delegation_policy: { permission_check: true, context_passing: "minimal" },
      routing_rules: { project: ["test"] },
    }, "test-user");

    await manager.enable(id);

    const enabled = await manager.list({ enabled: true });
    assert.ok(enabled.length > 0);

    const disabled = await manager.list({ enabled: false });
    assert.ok(Array.isArray(disabled));
  });

  it("should enable mesh automation", async () => {
    const id = await manager.create({
      automation_id: "auto_enable",
      source_node_id: "node_enable",
      target_node_id: "node_target",
      delegation_policy: { permission_check: true, context_passing: "minimal" },
      routing_rules: { project: ["test"] },
    }, "test-user");

    await manager.enable(id);

    const automation = await manager.get(id);
    assert.equal(automation.enabled, 1);
  });

  it("should disable mesh automation", async () => {
    const id = await manager.create({
      automation_id: "auto_disable",
      source_node_id: "node_disable",
      target_node_id: "node_target",
      delegation_policy: { permission_check: true, context_passing: "minimal" },
      routing_rules: { project: ["test"] },
    }, "test-user");

    await manager.enable(id);
    await manager.disable(id);

    const automation = await manager.get(id);
    assert.equal(automation.enabled, 0);
  });

  it("should match routing rules with AND logic", () => {
    const rules = {
      project: ["cospi-agent/cospi"],
      branch: ["main", "develop"],
      logic: "and",
    };

    const context = {
      project: "cospi-agent/cospi",
      branch: "main",
    };

    const matches = manager.matchesRoutingRules(rules, context);
    assert.ok(matches);
  });

  it("should not match routing rules with AND logic (partial match)", () => {
    const rules = {
      project: ["cospi-agent/cospi"],
      branch: ["main", "develop"],
      logic: "and",
    };

    const context = {
      project: "cospi-agent/cospi",
      branch: "feature-branch",
    };

    const matches = manager.matchesRoutingRules(rules, context);
    assert.equal(matches, false);
  });

  it("should match routing rules with OR logic", () => {
    const rules = {
      project: ["cospi-agent/cospi", "cospi-agent/marketplace"],
      logic: "or",
    };

    const context = {
      project: "cospi-agent/marketplace",
    };

    const matches = manager.matchesRoutingRules(rules, context);
    assert.ok(matches);
  });

  it("should match routing rules with wildcard (no conditions)", () => {
    const rules = {
      logic: "or",
    };

    const context = {
      project: "any-project",
    };

    const matches = manager.matchesRoutingRules(rules, context);
    assert.ok(matches);
  });

  it("should create delegation run", async () => {
    const automationId = await manager.create({
      automation_id: "auto_delegation",
      source_node_id: "node_source",
      target_node_id: "node_target",
      delegation_policy: { permission_check: true, context_passing: "minimal" },
      routing_rules: { project: ["test"] },
    }, "test-user");

    const runId = await manager.createDelegationRun({
      mesh_automation_id: automationId,
      event_id: "event_123",
      source_ticket_id: "ticket_123",
      source_employee_id: "emp_source",
    });

    assert.ok(runId);
    assert.ok(runId.startsWith("meshdel_"));

    const run = await manager.getDelegationRun(runId);
    assert.equal(run.status, "pending");
  });

  it("should mark delegation as delegated", async () => {
    const automationId = await manager.create({
      automation_id: "auto_mark_delegated",
      source_node_id: "node_source",
      target_node_id: "node_target",
      delegation_policy: { permission_check: true, context_passing: "minimal" },
      routing_rules: { project: ["test"] },
    }, "test-user");

    const runId = await manager.createDelegationRun({
      mesh_automation_id: automationId,
      event_id: "event_124",
      source_ticket_id: "ticket_124",
      source_employee_id: "emp_source",
    });

    await manager.markDelegated(runId, "ticket_target", "emp_target");

    const run = await manager.getDelegationRun(runId);
    assert.equal(run.status, "delegated");
    assert.equal(run.target_ticket_id, "ticket_target");
    assert.equal(run.target_employee_id, "emp_target");
  });

  it("should mark delegation as completed", async () => {
    const automationId = await manager.create({
      automation_id: "auto_mark_completed",
      source_node_id: "node_source",
      target_node_id: "node_target",
      delegation_policy: { permission_check: true, context_passing: "minimal" },
      routing_rules: { project: ["test"] },
    }, "test-user");

    const runId = await manager.createDelegationRun({
      mesh_automation_id: automationId,
      event_id: "event_125",
      source_ticket_id: "ticket_125",
      source_employee_id: "emp_source",
    });

    await manager.markDelegated(runId, "ticket_target", "emp_target");
    await manager.markCompleted(runId, {
      target_ticket_id: "ticket_target",
      target_employee_id: "emp_target",
      result_summary: "Delegation completed successfully",
      cost: 0.05,
      duration_seconds: 120,
    });

    const run = await manager.getDelegationRun(runId);
    assert.equal(run.status, "completed");
    assert.ok(run.completed_at);
  });

  it("should mark delegation as failed", async () => {
    const automationId = await manager.create({
      automation_id: "auto_mark_failed",
      source_node_id: "node_source",
      target_node_id: "node_target",
      delegation_policy: { permission_check: true, context_passing: "minimal" },
      routing_rules: { project: ["test"] },
    }, "test-user");

    const runId = await manager.createDelegationRun({
      mesh_automation_id: automationId,
      event_id: "event_126",
      source_ticket_id: "ticket_126",
      source_employee_id: "emp_source",
    });

    await manager.markFailed(runId, "Target node unreachable");

    const run = await manager.getDelegationRun(runId);
    assert.equal(run.status, "failed");
    assert.equal(run.error_message, "Target node unreachable");
  });

  it("should mark delegation as timeout", async () => {
    const automationId = await manager.create({
      automation_id: "auto_mark_timeout",
      source_node_id: "node_source",
      target_node_id: "node_target",
      delegation_policy: { permission_check: true, context_passing: "minimal" },
      routing_rules: { project: ["test"] },
    }, "test-user");

    const runId = await manager.createDelegationRun({
      mesh_automation_id: automationId,
      event_id: "event_127",
      source_ticket_id: "ticket_127",
      source_employee_id: "emp_source",
    });

    await manager.markTimeout(runId);

    const run = await manager.getDelegationRun(runId);
    assert.equal(run.status, "timeout");
  });

  it("should list delegation runs", async () => {
    const automationId = await manager.create({
      automation_id: "auto_list_runs",
      source_node_id: "node_source",
      target_node_id: "node_target",
      delegation_policy: { permission_check: true, context_passing: "minimal" },
      routing_rules: { project: ["test"] },
    }, "test-user");

    await manager.createDelegationRun({
      mesh_automation_id: automationId,
      event_id: "event_128",
      source_ticket_id: "ticket_128",
      source_employee_id: "emp_source",
    });

    await manager.createDelegationRun({
      mesh_automation_id: automationId,
      event_id: "event_129",
      source_ticket_id: "ticket_129",
      source_employee_id: "emp_source",
    });

    const runs = await manager.listDelegationRuns(automationId);
    assert.ok(Array.isArray(runs));
    assert.ok(runs.length >= 2);
  });

  it("should get stats", async () => {
    const automationId = await manager.create({
      automation_id: "auto_stats",
      source_node_id: "node_source",
      target_node_id: "node_target",
      delegation_policy: { permission_check: true, context_passing: "minimal" },
      routing_rules: { project: ["test"] },
    }, "test-user");

    const stats = await manager.getStats(automationId);
    assert.ok(stats);
    assert.equal(stats.automation.id, automationId);
    assert.ok(typeof stats.total_delegations === "number");
  });

  it("should test automation", async () => {
    const automationId = await manager.create({
      automation_id: "auto_test",
      source_node_id: "node_source",
      target_node_id: "node_target",
      delegation_policy: { permission_check: true, context_passing: "minimal" },
      routing_rules: { project: ["test-project"] },
    }, "test-user");

    const result = await manager.testAutomation(automationId, {
      project: "test-project",
    });

    assert.ok(result.success);
    assert.ok(result.routing_match);
    assert.equal(result.target_node_id, "node_target");
  });

  it("should not test automation with non-matching context", async () => {
    const automationId = await manager.create({
      automation_id: "auto_test_no_match",
      source_node_id: "node_source",
      target_node_id: "node_target",
      delegation_policy: { permission_check: true, context_passing: "minimal" },
      routing_rules: { project: ["specific-project"] },
    }, "test-user");

    const result = await manager.testAutomation(automationId, {
      project: "other-project",
    });

    assert.equal(result.success, false);
    assert.equal(result.routing_match, false);
  });

  it("should get status description", () => {
    const pending = MeshAutomationManager.getStatusDescription("pending");
    assert.equal(pending.name, "Pending");
    assert.ok(pending.description.length > 0);

    const completed = MeshAutomationManager.getStatusDescription("completed");
    assert.equal(completed.name, "Completed");
    assert.ok(completed.description.includes("successfully"));
  });

  it("should delete mesh automation", async () => {
    const id = await manager.create({
      automation_id: "auto_delete",
      source_node_id: "node_source",
      target_node_id: "node_target",
      delegation_policy: { permission_check: true, context_passing: "minimal" },
      routing_rules: { project: ["test"] },
    }, "test-user");

    await manager.delete(id);

    const automation = await manager.get(id);
    assert.equal(automation, null);
  });
});