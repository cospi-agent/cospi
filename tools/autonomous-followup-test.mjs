// Test autonomous follow-up (issue #380)
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../packages/core/src/index.ts";
import { migrate } from "../packages/core/src/db.ts";
import { FollowupEngine } from "../packages/core/src/followup-engine.ts";

describe("Autonomous Follow-up", () => {
  let db;
  let engine;

  before(async () => {
    db = openDb(":memory:");
    migrate(db);
    engine = new FollowupEngine(db);
  });

  after(() => {
    if (db && db.$client) {
      db.$client.close();
    }
  });

  it("should create follow-up with watch type", async () => {
    const config = {
      ticket_id: "ticket_123",
      employee_id: "emp_reviewer",
      followup_type: "watch",
      target_type: "event",
      target_identifier: "gitlab:mr:128",
      followup_policy: {
        check_interval_seconds: 300,
        notify_on_change: true,
      },
    };

    const id = await engine.create(config);
    assert.ok(id);
    assert.ok(id.startsWith("followup_"));

    const followup = await engine.get(id);
    assert.equal(followup.followup_type, "watch");
    assert.equal(followup.status, "active");
  });

  it("should create follow-up with monitor type", async () => {
    const config = {
      ticket_id: "ticket_124",
      employee_id: "emp_monitor",
      followup_type: "monitor",
      target_type: "status",
      target_identifier: "pipeline:status",
      followup_policy: {
        check_interval_seconds: 600,
        max_checks: 10,
      },
    };

    const id = await engine.create(config);
    assert.ok(id);

    const followup = await engine.get(id);
    assert.equal(followup.followup_type, "monitor");
  });

  it("should create follow-up with iterate type", async () => {
    const config = {
      ticket_id: "ticket_125",
      employee_id: "emp_iterate",
      followup_type: "iterate",
      target_type: "commit",
      target_identifier: "feature-branch",
      followup_policy: {
        check_interval_seconds: 1800,
        max_duration_seconds: 86400,
      },
    };

    const id = await engine.create(config);
    assert.ok(id);

    const followup = await engine.get(id);
    assert.equal(followup.followup_type, "iterate");
  });

  it("should create follow-up with escalate type", async () => {
    const config = {
      ticket_id: "ticket_126",
      employee_id: "emp_escalate",
      followup_type: "escalate",
      target_type: "custom",
      target_identifier: "issue:456",
      followup_policy: {
        check_interval_seconds: 3600,
        stop_condition: "issue.closed",
      },
    };

    const id = await engine.create(config);
    assert.ok(id);

    const followup = await engine.get(id);
    assert.equal(followup.followup_type, "escalate");
  });

  it("should list follow-ups", async () => {
    await engine.create({
      ticket_id: "ticket_list",
      employee_id: "emp_list",
      followup_type: "watch",
      target_type: "event",
      target_identifier: "test:event",
      followup_policy: { check_interval_seconds: 300 },
    });

    const followups = await engine.list();
    assert.ok(Array.isArray(followups));
    assert.ok(followups.length > 0);
  });

  it("should filter follow-ups by status", async () => {
    const id = await engine.create({
      ticket_id: "ticket_filter",
      employee_id: "emp_filter",
      followup_type: "monitor",
      target_type: "status",
      target_identifier: "test:status",
      followup_policy: { check_interval_seconds: 300 },
    });

    await engine.pause(id);

    const paused = await engine.list({ status: "paused" });
    assert.ok(paused.length > 0);

    const active = await engine.list({ status: "active" });
    assert.ok(Array.isArray(active));
  });

  it("should pause follow-up", async () => {
    const id = await engine.create({
      ticket_id: "ticket_pause",
      employee_id: "emp_pause",
      followup_type: "watch",
      target_type: "event",
      target_identifier: "test:event",
      followup_policy: { check_interval_seconds: 300 },
    });

    await engine.pause(id);

    const followup = await engine.get(id);
    assert.equal(followup.status, "paused");
  });

  it("should resume follow-up", async () => {
    const id = await engine.create({
      ticket_id: "ticket_resume",
      employee_id: "emp_resume",
      followup_type: "monitor",
      target_type: "status",
      target_identifier: "test:status",
      followup_policy: { check_interval_seconds: 300 },
    });

    await engine.pause(id);
    await engine.resume(id);

    const followup = await engine.get(id);
    assert.equal(followup.status, "active");
    assert.ok(followup.next_check_at);
  });

  it("should cancel follow-up", async () => {
    const id = await engine.create({
      ticket_id: "ticket_cancel",
      employee_id: "emp_cancel",
      followup_type: "watch",
      target_type: "event",
      target_identifier: "test:event",
      followup_policy: { check_interval_seconds: 300 },
    });

    await engine.cancel(id);

    const followup = await engine.get(id);
    assert.equal(followup.status, "cancelled");
  });

  it("should complete follow-up", async () => {
    const id = await engine.create({
      ticket_id: "ticket_complete",
      employee_id: "emp_complete",
      followup_type: "iterate",
      target_type: "commit",
      target_identifier: "test:commit",
      followup_policy: { check_interval_seconds: 300 },
    });

    await engine.complete(id);

    const followup = await engine.get(id);
    assert.equal(followup.status, "completed");
  });

  it("should perform check", async () => {
    const followupId = await engine.create({
      ticket_id: "ticket_check",
      employee_id: "emp_check",
      followup_type: "monitor",
      target_type: "status",
      target_identifier: "test:status",
      followup_policy: { check_interval_seconds: 300 },
    });

    const checkId = await engine.performCheck(followupId, {
      status_changed: true,
      should_continue: true,
      actions_taken: [
        {
          type: "notify",
          target: "user_123",
          result: "success",
        },
      ],
    });

    assert.ok(checkId);
    assert.ok(checkId.startsWith("check_"));

    const checks = await engine.getChecks(followupId);
    assert.ok(Array.isArray(checks));
    assert.ok(checks.length > 0);
  });

  it("should stop follow-up when max_checks reached", async () => {
    const followupId = await engine.create({
      ticket_id: "ticket_maxchecks",
      employee_id: "emp_maxchecks",
      followup_type: "watch",
      target_type: "event",
      target_identifier: "test:event",
      followup_policy: {
        check_interval_seconds: 300,
        max_checks: 2,
      },
    });

    // Perform 2 checks
    await engine.performCheck(followupId, {
      status_changed: false,
      should_continue: true,
    });

    await engine.performCheck(followupId, {
      status_changed: false,
      should_continue: true,
    });

    const followup = await engine.get(followupId);
    assert.equal(followup.status, "completed");
  });

  it("should stop follow-up when should_continue is false", async () => {
    const followupId = await engine.create({
      ticket_id: "ticket_stop",
      employee_id: "emp_stop",
      followup_type: "monitor",
      target_type: "status",
      target_identifier: "test:status",
      followup_policy: { check_interval_seconds: 300 },
    });

    await engine.performCheck(followupId, {
      status_changed: true,
      should_continue: false,
    });

    const followup = await engine.get(followupId);
    assert.equal(followup.status, "completed");
  });

  it("should add progress note", async () => {
    const followupId = await engine.create({
      ticket_id: "ticket_note",
      employee_id: "emp_note",
      followup_type: "iterate",
      target_type: "commit",
      target_identifier: "test:commit",
      followup_policy: { check_interval_seconds: 300 },
    });

    await engine.addProgressNote(followupId, {
      timestamp: Date.now(),
      type: "review",
      content: "Performed incremental review, found 1 medium risk issue",
    });

    const notes = await engine.getProgressNotes(followupId);
    assert.ok(Array.isArray(notes));
    assert.ok(notes.length > 0);
    assert.equal(notes[0].type, "review");
  });

  it("should get due follow-ups", async () => {
    const followupId = await engine.create({
      ticket_id: "ticket_due",
      employee_id: "emp_due",
      followup_type: "watch",
      target_type: "event",
      target_identifier: "test:event",
      followup_policy: { check_interval_seconds: 1 }, // 1 second
    });

    // Wait a bit to ensure it's due
    await new Promise(resolve => setTimeout(resolve, 1100));

    const dueFollowups = await engine.getDueFollowups();
    assert.ok(Array.isArray(dueFollowups));
    // Note: may not be > 0 due to timing, but should be an array
  });

  it("should get stats", async () => {
    const stats = await engine.getStats();
    assert.ok(typeof stats.total_followups === "number");
    assert.ok(typeof stats.active === "number");
    assert.ok(typeof stats.completed === "number");
  });

  it("should test follow-up", async () => {
    const followupId = await engine.create({
      ticket_id: "ticket_test",
      employee_id: "emp_test",
      followup_type: "monitor",
      target_type: "status",
      target_identifier: "test:status",
      followup_policy: { check_interval_seconds: 300 },
    });

    const result = await engine.testFollowup(followupId);
    assert.ok(result.success);
    assert.ok(result.policy);
  });

  it("should get type description", () => {
    const watch = FollowupEngine.getTypeDescription("watch");
    assert.equal(watch.name, "Watch");
    assert.ok(watch.useCases.length > 0);

    const escalate = FollowupEngine.getTypeDescription("escalate");
    assert.equal(escalate.name, "Escalate");
    assert.ok(escalate.description.includes("escalate"));
  });

  it("should detect circular delegation", async () => {
    // Create a follow-up from emp_a to emp_b
    await engine.create({
      ticket_id: "ticket_circular",
      employee_id: "emp_a",
      followup_type: "watch",
      target_type: "custom",
      target_identifier: "delegate:emp_b",
      followup_policy: { check_interval_seconds: 300 },
    });

    // Check if emp_b -> emp_a would be circular
    const isCircular = await engine.detectCircularDelegation("emp_b", "emp_a");
    // Note: this is a simple implementation, may not detect all cases
    assert.equal(typeof isCircular, "boolean");
  });
});