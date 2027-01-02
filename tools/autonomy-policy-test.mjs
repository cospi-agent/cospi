// Test autonomy policy (issue #376)
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../packages/core/src/index.ts";
import { migrate } from "../packages/core/src/db.ts";
import { AutonomyPolicyManager } from "../packages/core/src/autonomy-policy.ts";

describe("Employee Autonomy Policy", () => {
  let db;
  let manager;

  before(async () => {
    db = openDb(":memory:");
    migrate(db);
    manager = new AutonomyPolicyManager(db);
  });

  after(() => {
    if (db && db.$client) {
      db.$client.close();
    }
  });

  it("should create autonomy policy", async () => {
    const config = {
      employee_id: "emp_test_1",
      autonomy_level: "L2",
      allowed_operations: ["read_repository", "analyze_code", "create_comment"],
      forbidden_operations: ["modify_code", "merge_mr"],
      constraints: { max_budget: 2.0 },
    };

    const id = await manager.setPolicy(config, "test-user");
    assert.ok(id);
    assert.ok(id.startsWith("policy_"));

    const policy = await manager.getPolicy("emp_test_1");
    assert.equal(policy.autonomy_level, "L2");
    assert.equal(policy.enabled, 1);
  });

  it("should update autonomy policy", async () => {
    const config = {
      employee_id: "emp_test_2",
      autonomy_level: "L0",
      allowed_operations: ["read", "analyze"],
      constraints: {},
    };

    await manager.setPolicy(config, "test-user");

    // Update to L1
    const updatedConfig = {
      employee_id: "emp_test_2",
      autonomy_level: "L1",
      allowed_operations: ["read", "analyze", "suggest"],
      constraints: {},
    };

    await manager.setPolicy(updatedConfig, "test-user");

    const policy = await manager.getPolicy("emp_test_2");
    assert.equal(policy.autonomy_level, "L1");
  });

  it("should check permission - allowed operation", async () => {
    const config = {
      employee_id: "emp_test_3",
      autonomy_level: "L2",
      allowed_operations: ["read_repository", "create_comment"],
      constraints: {},
    };

    await manager.setPolicy(config, "test-user");

    const result = await manager.checkPermission("emp_test_3", "create_comment");
    assert.ok(result.allowed);
    assert.equal(result.requiresApproval, undefined);
  });

  it("should check permission - forbidden operation", async () => {
    const config = {
      employee_id: "emp_test_4",
      autonomy_level: "L0",
      allowed_operations: ["read", "analyze"],
      forbidden_operations: ["write", "delete"],
      constraints: {},
    };

    await manager.setPolicy(config, "test-user");

    const result = await manager.checkPermission("emp_test_4", "write");
    assert.equal(result.allowed, false);
    assert.ok(result.reason.includes("forbidden"));
  });

  it("should check permission - not in allowed list", async () => {
    const config = {
      employee_id: "emp_test_5",
      autonomy_level: "L1",
      allowed_operations: ["read", "analyze"],
      constraints: {},
    };

    await manager.setPolicy(config, "test-user");

    const result = await manager.checkPermission("emp_test_5", "delete");
    assert.equal(result.allowed, false);
    assert.ok(result.reason.includes("not in allowed"));
  });

  it("should check permission - requires approval", async () => {
    const config = {
      employee_id: "emp_test_6",
      autonomy_level: "L2",
      allowed_operations: ["create_issue"],
      approval_rules: [
        {
          operation: "create_issue",
          condition: "issue.severity == 'critical'",
          approverRole: "admin",
          timeout: 3600,
        },
      ],
      constraints: {},
    };

    await manager.setPolicy(config, "test-user");

    const result = await manager.checkPermission("emp_test_6", "create_issue", {
      issue: { severity: "critical" },
    });

    assert.ok(result.allowed);
    assert.ok(result.requiresApproval);
    assert.ok(result.approvalRule);
    assert.equal(result.approvalRule.approverRole, "admin");
  });

  it("should create execution constraint", async () => {
    const config = {
      automation_id: "auto_test_1",
      constraint_type: "budget",
      max_value: 2.0,
    };

    const id = await manager.createConstraint(config);
    assert.ok(id);
    assert.ok(id.startsWith("constraint_"));

    const constraints = await manager.getConstraints("auto_test_1");
    assert.ok(constraints.length > 0);
    assert.equal(constraints[0].constraint_type, "budget");
  });

  it("should check constraints - within limits", async () => {
    await manager.createConstraint({
      automation_id: "auto_test_2",
      constraint_type: "budget",
      max_value: 2.0,
    });

    const result = await manager.checkConstraints("auto_test_2", {
      budget: 1.5,
    });

    assert.equal(result.shouldStop, false);
  });

  it("should check constraints - exceeded budget", async () => {
    await manager.createConstraint({
      automation_id: "auto_test_3",
      constraint_type: "budget",
      max_value: 2.0,
    });

    const result = await manager.checkConstraints("auto_test_3", {
      budget: 2.5,
    });

    assert.ok(result.shouldStop);
    assert.ok(result.reason.includes("budget"));
  });

  it("should check constraints - exceeded time", async () => {
    await manager.createConstraint({
      automation_id: "auto_test_4",
      constraint_type: "time",
      max_value: 1800,
    });

    const result = await manager.checkConstraints("auto_test_4", {
      time: 2000,
    });

    assert.ok(result.shouldStop);
    assert.ok(result.reason.includes("time"));
  });

  it("should check constraints - exceeded retries", async () => {
    await manager.createConstraint({
      automation_id: "auto_test_5",
      constraint_type: "retry",
      max_count: 3,
    });

    const result = await manager.checkConstraints("auto_test_5", {
      retries: 4,
    });

    assert.ok(result.shouldStop);
    assert.ok(result.reason.includes("retry"));
  });

  it("should delete constraint", async () => {
    const id = await manager.createConstraint({
      automation_id: "auto_test_6",
      constraint_type: "budget",
      max_value: 1.0,
    });

    await manager.deleteConstraint(id);

    const constraints = await manager.getConstraints("auto_test_6");
    assert.equal(constraints.length, 0);
  });

  it("should get level description", () => {
    const l0 = AutonomyPolicyManager.getLevelDescription("L0");
    assert.equal(l0.name, "Observe");
    assert.ok(l0.capabilities.includes("read"));

    const l3 = AutonomyPolicyManager.getLevelDescription("L3");
    assert.equal(l3.name, "Autonomous Workflow");
    assert.ok(l3.capabilities.includes("delegate"));
  });

  it("should disable policy", async () => {
    const config = {
      employee_id: "emp_test_7",
      autonomy_level: "L2",
      allowed_operations: ["read", "write"],
      constraints: {},
    };

    await manager.setPolicy(config, "test-user");
    await manager.setPolicyEnabled("emp_test_7", false);

    const result = await manager.checkPermission("emp_test_7", "read");
    assert.equal(result.allowed, false);
    assert.ok(result.reason.includes("No active"));
  });
});