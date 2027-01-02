// Test employee event binding (issue #375)
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../packages/core/src/index.ts";
import { migrate } from "../packages/core/src/db.ts";
import { EmployeeEventRouter } from "../packages/core/src/employee-event-router.ts";

describe("Employee Event Binding", () => {
  let db;
  let router;

  before(async () => {
    db = openDb(":memory:");
    migrate(db);
    router = new EmployeeEventRouter(db);
  });

  after(() => {
    if (db && db.$client) {
      db.$client.close();
    }
  });

  it("should create binding", async () => {
    const config = {
      employee_id: "emp_test_1",
      automation_id: "auto_test_1",
      binding_type: "primary",
      match_conditions: {
        project: ["cospi-agent/cospi"],
        targetBranch: ["main", "develop"],
      },
      priority: 10,
    };

    const id = await router.createBinding(config, "test-user");
    assert.ok(id);
    assert.ok(id.startsWith("bind_"));

    const binding = await router.getBinding(id);
    assert.equal(binding.employee_id, "emp_test_1");
    assert.equal(binding.binding_type, "primary");
    assert.equal(binding.enabled, 1);
  });

  it("should list bindings for automation", async () => {
    const bindings = await router.listBindings("auto_test_1");
    assert.ok(Array.isArray(bindings));
    assert.ok(bindings.length > 0);
  });

  it("should filter bindings by type", async () => {
    const primaryBindings = await router.listBindings("auto_test_1", {
      binding_type: "primary",
    });
    assert.ok(Array.isArray(primaryBindings));
  });

  it("should update binding", async () => {
    const config = {
      employee_id: "emp_test_2",
      automation_id: "auto_test_2",
      binding_type: "primary",
      match_conditions: { project: ["test"] },
      priority: 5,
    };

    const id = await router.createBinding(config, "test-user");
    await router.updateBinding(id, { priority: 15 });

    const binding = await router.getBinding(id);
    assert.equal(binding.priority, 15);
  });

  it("should enable/disable binding", async () => {
    const config = {
      employee_id: "emp_test_3",
      automation_id: "auto_test_3",
      binding_type: "primary",
      match_conditions: { project: ["test"] },
    };

    const id = await router.createBinding(config, "test-user");
    await router.disableBinding(id);

    let binding = await router.getBinding(id);
    assert.equal(binding.enabled, 0);

    await router.enableBinding(id);
    binding = await router.getBinding(id);
    assert.equal(binding.enabled, 1);
  });

  it("should match event to binding", async () => {
    const config = {
      employee_id: "emp_security",
      automation_id: "auto_mr_review",
      binding_type: "specialist",
      match_conditions: {
        labels: ["security", "critical"],
        targetBranch: ["main"],
      },
      priority: 20,
    };

    await router.createBinding(config, "test-user");

    const event = {
      id: "evt_1",
      type: "merge_request.open",
      source_id: "src_gitlab",
      payload: {
        project: "cospi-agent/cospi",
        target_branch: "main",
        labels: ["security", "bug"],
      },
      received_at: Date.now(),
    };

    const match = await router.matchEvent("auto_mr_review", event);
    assert.ok(match);
    assert.equal(match.employee_id, "emp_security");
    assert.equal(match.binding_type, "specialist");
  });

  it("should not match event with wrong conditions", async () => {
    const config = {
      employee_id: "emp_test_4",
      automation_id: "auto_test_4",
      binding_type: "primary",
      match_conditions: {
        project: ["specific-project"],
        logic: "and",
      },
    };

    await router.createBinding(config, "test-user");

    const event = {
      id: "evt_2",
      type: "test.event",
      source_id: "src_test",
      payload: {
        project: "other-project",
      },
      received_at: Date.now(),
    };

    const match = await router.matchEvent("auto_test_4", event);
    assert.equal(match, null);
  });

  it("should prioritize specialist over primary", async () => {
    // Create primary binding
    const primaryConfig = {
      employee_id: "emp_primary",
      automation_id: "auto_test_5",
      binding_type: "primary",
      match_conditions: { project: ["test"] },
      priority: 10,
    };
    await router.createBinding(primaryConfig, "test-user");

    // Create specialist binding
    const specialistConfig = {
      employee_id: "emp_specialist",
      automation_id: "auto_test_5",
      binding_type: "specialist",
      match_conditions: { labels: ["urgent"] },
      priority: 5,
    };
    await router.createBinding(specialistConfig, "test-user");

    const event = {
      id: "evt_3",
      type: "test.event",
      source_id: "src_test",
      payload: {
        project: "test",
        labels: ["urgent"],
      },
      received_at: Date.now(),
    };

    const match = await router.matchEvent("auto_test_5", event);
    assert.ok(match);
    assert.equal(match.employee_id, "emp_specialist");
    assert.equal(match.binding_type, "specialist");
  });

  it("should test binding match", async () => {
    const config = {
      employee_id: "emp_test_6",
      automation_id: "auto_test_6",
      binding_type: "primary",
      match_conditions: { project: ["test"] },
    };

    await router.createBinding(config, "test-user");

    const event = {
      id: "evt_4",
      type: "test.event",
      source_id: "src_test",
      payload: { project: "test" },
      received_at: Date.now(),
    };

    const result = await router.testBindingMatch("auto_test_6", event);
    assert.ok(result.success);
    assert.ok(result.matches.length > 0);
    assert.ok(result.selected);
  });

  it("should get binding stats", async () => {
    const config = {
      employee_id: "emp_test_7",
      automation_id: "auto_test_7",
      binding_type: "primary",
      match_conditions: { project: ["test"] },
    };

    const bindingId = await router.createBinding(config, "test-user");
    const stats = await router.getBindingStats(bindingId);

    assert.ok(stats);
    assert.equal(stats.binding.id, bindingId);
    assert.equal(stats.total_assigned, 0);
    assert.equal(stats.is_active, true);
  });

  it("should delete binding", async () => {
    const config = {
      employee_id: "emp_test_8",
      automation_id: "auto_test_8",
      binding_type: "primary",
      match_conditions: { project: ["test"] },
    };

    const id = await router.createBinding(config, "test-user");
    await router.deleteBinding(id);

    const binding = await router.getBinding(id);
    assert.equal(binding, null);
  });

  it("should handle OR logic correctly", async () => {
    const config = {
      employee_id: "emp_or_test",
      automation_id: "auto_or_test",
      binding_type: "primary",
      match_conditions: {
        project: ["project-a", "project-b"],
        labels: ["feature"],
        logic: "or",
      },
    };

    await router.createBinding(config, "test-user");

    // Match on project only
    const event1 = {
      id: "evt_or_1",
      type: "test.event",
      source_id: "src_test",
      payload: { project: "project-a" },
      received_at: Date.now(),
    };

    const match1 = await router.matchEvent("auto_or_test", event1);
    assert.ok(match1);

    // Match on label only
    const event2 = {
      id: "evt_or_2",
      type: "test.event",
      source_id: "src_test",
      payload: { labels: ["feature"] },
      received_at: Date.now(),
    };

    const match2 = await router.matchEvent("auto_or_test", event2);
    assert.ok(match2);
  });
});