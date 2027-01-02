// Phase 2: EventSource & Trigger System Test (issue #373)
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../packages/core/src/index.ts";
import { EventSourceManager, TriggerRuleManager } from "../packages/core/src/event-source.ts";
import { WebhookAdapter, GitLabAdapter, TimerAdapter, AdapterFactory } from "../packages/core/src/event-adapter.ts";

test("EventSource Manager - create and list sources", async () => {
  const db = openDb(":memory:");
  const manager = new EventSourceManager(db);

  // Create a webhook source
  await manager.createSource({
    id: "src_webhook_1",
    name: "Test Webhook",
    type: "webhook",
    config: { url: "https://example.com/webhook" },
    createdBy: "test",
  });

  // List sources
  const sources = await manager.listSources();
  assert.equal(sources.length, 1);
  assert.equal(sources[0].id, "src_webhook_1");
  assert.equal(sources[0].name, "Test Webhook");
  assert.equal(sources[0].type, "webhook");
  assert.equal(sources[0].status, "active");

  // Get source details
  const source = await manager.getSource("src_webhook_1");
  assert.ok(source);
  assert.equal(source.name, "Test Webhook");

  // Update status
  await manager.updateSourceStatus("src_webhook_1", "paused");
  const updatedSource = await manager.getSource("src_webhook_1");
  assert.equal(updatedSource.status, "paused");
});

test("EventSource Manager - persist and list events", async () => {
  const db = openDb(":memory:");
  const manager = new EventSourceManager(db);

  // Create source
  await manager.createSource({
    id: "src_test",
    name: "Test Source",
    type: "webhook",
    config: {},
    createdBy: "test",
  });

  // Persist event
  const normalizedEvent = {
    id: "evt_1",
    sourceId: "src_test",
    eventType: "test.event",
    payload: { foo: "bar" },
    fingerprint: "abc123",
    receivedAt: Date.now(),
  };

  const eventId = await manager.persistEvent(normalizedEvent);
  assert.ok(eventId);

  // List events
  const events = await manager.listEvents({ sourceId: "src_test" });
  assert.equal(events.length, 1);
  assert.equal(events[0].event_type, "test.event");
  assert.equal(events[0].status, "received");

  // Get event details
  const event = await manager.getEvent(eventId);
  assert.ok(event);
  assert.equal(event.event_type, "test.event");

  // Update event status
  await manager.updateEventStatus(eventId, "processed");
  const updatedEvent = await manager.getEvent(eventId);
  assert.equal(updatedEvent.status, "processed");
});

test("EventSource Manager - fingerprint deduplication", async () => {
  const db = openDb(":memory:");
  const manager = new EventSourceManager(db);

  // Compute fingerprint
  const fingerprint1 = EventSourceManager.computeFingerprint("test.event", { foo: "bar" });
  const fingerprint2 = EventSourceManager.computeFingerprint("test.event", { foo: "bar" });
  const fingerprint3 = EventSourceManager.computeFingerprint("test.event", { foo: "baz" });

  assert.equal(fingerprint1, fingerprint2); // Same payload = same fingerprint
  assert.notEqual(fingerprint1, fingerprint3); // Different payload = different fingerprint

  // Check if fingerprint exists
  const exists1 = await manager.isFingerprintExists(fingerprint1);
  assert.equal(exists1, false);

  // Persist event with fingerprint
  await manager.persistEvent({
    id: "evt_1",
    sourceId: "src_test",
    eventType: "test.event",
    payload: { foo: "bar" },
    fingerprint: fingerprint1,
    receivedAt: Date.now(),
  });

  const exists2 = await manager.isFingerprintExists(fingerprint1);
  assert.equal(exists2, true);
});

test("TriggerRule Manager - create and list rules", async () => {
  const db = openDb(":memory:");
  const manager = new TriggerRuleManager(db);

  // Create rule
  await manager.createRule({
    id: "rule_1",
    name: "Test Rule",
    automationId: "auto_1",
    eventTypes: ["gitlab.merge_request.open"],
    filters: { project: "test/project" },
    employeeSelector: { type: "default" },
    priority: 10,
  });

  // List rules
  const rules = await manager.listRules();
  assert.equal(rules.length, 1);
  assert.equal(rules[0].id, "rule_1");
  assert.equal(rules[0].name, "Test Rule");
  assert.equal(rules[0].enabled, 1);

  // Update rule status
  await manager.updateRuleStatus("rule_1", false);
  const disabledRules = await manager.listRules({ enabled: false });
  assert.equal(disabledRules.length, 1);
});

test("WebhookAdapter - signature verification", async () => {
  const adapter = new WebhookAdapter("src_webhook", {
    secret: "test-secret",
    algorithm: "sha256",
  });

  const payload = { event: "test" };
  const signature = adapter["computeSignature"](payload, "test-secret");

  const validEvent = {
    type: "webhook.received",
    payload,
    headers: {
      "x-webhook-signature": signature,
    },
  };

  const result = await adapter.verify(validEvent);
  assert.equal(result.valid, true);

  // Test invalid signature
  const invalidEvent = {
    type: "webhook.received",
    payload,
    headers: {
      "x-webhook-signature": "invalid-signature",
    },
  };

  const invalidResult = await adapter.verify(invalidEvent);
  assert.equal(invalidResult.valid, false);
});

test("WebhookAdapter - normalization", async () => {
  const adapter = new WebhookAdapter("src_webhook");

  const rawEvent = {
    type: "custom.event",
    payload: { data: "test" },
    headers: { "x-custom": "header" },
    timestamp: 1234567890,
  };

  const normalized = await adapter.normalize(rawEvent);

  assert.equal(normalized.sourceId, "src_webhook");
  assert.equal(normalized.eventType, "custom.event");
  assert.deepEqual(normalized.payload, { data: "test" });
  assert.ok(normalized.fingerprint);
  assert.equal(normalized.receivedAt, 1234567890);
});

test("GitLabAdapter - token verification", async () => {
  const adapter = new GitLabAdapter("src_gitlab", {
    secretToken: "gitlab-token",
  });

  const validEvent = {
    type: "gitlab.merge_request",
    payload: { object_kind: "merge_request" },
    headers: {
      "x-gitlab-token": "gitlab-token",
    },
  };

  const result = await adapter.verify(validEvent);
  assert.equal(result.valid, true);

  // Test invalid token
  const invalidEvent = {
    type: "gitlab.merge_request",
    payload: { object_kind: "merge_request" },
    headers: {
      "x-gitlab-token": "wrong-token",
    },
  };

  const invalidResult = await adapter.verify(invalidEvent);
  assert.equal(invalidResult.valid, false);
});

test("GitLabAdapter - normalization", async () => {
  const adapter = new GitLabAdapter("src_gitlab");

  const rawEvent = {
    payload: {
      object_kind: "merge_request",
      project: { id: 123 },
    },
  };

  const normalized = await adapter.normalize(rawEvent);

  assert.equal(normalized.sourceId, "src_gitlab");
  assert.equal(normalized.eventType, "gitlab.merge_request");
  assert.ok(normalized.fingerprint);
});

test("TimerAdapter - normalization", async () => {
  const adapter = new TimerAdapter("src_timer");

  const rawEvent = {
    type: "timer.tick",
    payload: { schedule: "0 18 * * *" },
  };

  const normalized = await adapter.normalize(rawEvent);

  assert.equal(normalized.sourceId, "src_timer");
  assert.equal(normalized.eventType, "timer.tick");
  assert.ok(normalized.fingerprint);
});

test("AdapterFactory - create adapters", () => {
  const webhookAdapter = AdapterFactory.createAdapter("src_1", "webhook", { secret: "test" });
  assert.ok(webhookAdapter instanceof WebhookAdapter);

  const gitlabAdapter = AdapterFactory.createAdapter("src_2", "gitlab", {});
  assert.ok(gitlabAdapter instanceof GitLabAdapter);

  const timerAdapter = AdapterFactory.createAdapter("src_3", "timer", {});
  assert.ok(timerAdapter instanceof TimerAdapter);

  const defaultAdapter = AdapterFactory.createAdapter("src_4", "unknown", {});
  assert.ok(defaultAdapter instanceof WebhookAdapter); // Default to webhook
});
