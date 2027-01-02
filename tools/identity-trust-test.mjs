#!/usr/bin/env node
/**
 * Identity Trust & Pairing System 测试(issue #396)
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../packages/core/src/sqlite-node.ts";
import { IdentityTrustManager } from "../packages/core/src/identity-trust.ts";

describe("Identity Trust & Pairing System (#396)", () => {
  let db;
  let manager;
  let stateDir;

  before(async () => {
    stateDir = mkdtempSync(join(tmpdir(), "cospi-identity-test-"));
    db = await openDb(":memory:");
    manager = new IdentityTrustManager(db);
  });

  after(() => {
    if (db) db.$client.close();
    if (stateDir) rmSync(stateDir, { recursive: true, force: true });
  });

  it("should create and find external identity", async () => {
    const identity = await manager.findOrCreateExternalIdentity("enterprise-im", "ou_123456", "tenant_001", "Alice");
    assert.ok(identity.id);
    assert.equal(identity.provider, "enterprise-im");
    assert.equal(identity.subject, "ou_123456");
    assert.equal(identity.tenant, "tenant_001");
    assert.equal(identity.displayName, "Alice");

    // 再次调用应返回同一记录
    const same = await manager.findOrCreateExternalIdentity("enterprise-im", "ou_123456", "tenant_001");
    assert.equal(same.id, identity.id);
  });

  it("should create identity mapping", async () => {
    const identity = await manager.findOrCreateExternalIdentity("chat-app", "user_789");
    const mapping = await manager.createMapping(identity.id, "principal_alice", "pairing", undefined, "admin");
    assert.ok(mapping.id);
    assert.equal(mapping.externalIdentityId, identity.id);
    assert.equal(mapping.principalId, "principal_alice");
    assert.equal(mapping.mappingType, "pairing");
    assert.equal(mapping.status, "active");

    const found = await manager.findMappingByExternalIdentity(identity.id);
    assert.ok(found);
    assert.equal(found.principalId, "principal_alice");
  });

  it("should revoke identity mapping", async () => {
    const identity = await manager.findOrCreateExternalIdentity("community-app", "disc_456");
    const mapping = await manager.createMapping(identity.id, "principal_bob", "manual");
    await manager.revokeMapping(mapping.id);

    const found = await manager.findMappingByExternalIdentity(identity.id);
    assert.equal(found, undefined); // revoked 的不返回
  });

  it("should create channel trust", async () => {
    const trust = await manager.createChannelTrust({
      channelId: "enterprise-im",
      issuer: "enterprise-im",
      identityField: "open_id",
      trustEnabled: true,
      mappingStrategy: "pre_registered",
      unknownUserPolicy: "reject",
      signatureVerified: true,
      replayProtection: true,
    });
    assert.ok(trust.id);
    assert.equal(trust.channelId, "enterprise-im");
    assert.equal(trust.trustEnabled, true);

    const found = await manager.findChannelTrust("enterprise-im", "enterprise-im");
    assert.ok(found);
    assert.equal(found.identityField, "open_id");
  });

  it("should verify channel identity with security checks", async () => {
    await manager.createChannelTrust({
      channelId: "enterprise-im-secure",
      issuer: "enterprise-im-secure",
      identityField: "open_id",
      trustEnabled: true,
      mappingStrategy: "pre_registered",
      unknownUserPolicy: "reject",
      signatureVerified: true,
      replayProtection: true,
    });

    const result = await manager.verifyChannelIdentity("enterprise-im-secure", "enterprise-im-secure", "ou_abc123", "tenant_x");
    assert.equal(result.valid, true);
    assert.ok(result.externalIdentity);
    assert.equal(result.externalIdentity.subject, "ou_abc123");
  });

  it("should reject channel identity when trust not enabled", async () => {
    await manager.createChannelTrust({
      channelId: "enterprise-im-disabled",
      issuer: "enterprise-im-disabled",
      identityField: "open_id",
      trustEnabled: false, // 未启用
      mappingStrategy: "pre_registered",
      unknownUserPolicy: "reject",
      signatureVerified: true,
      replayProtection: true,
    });

    const result = await manager.verifyChannelIdentity("enterprise-im-disabled", "enterprise-im-disabled", "ou_xyz");
    assert.equal(result.valid, false);
    assert.equal(result.reason, "trust_not_enabled");
  });

  it("should reject channel identity when signature not verified", async () => {
    await manager.createChannelTrust({
      channelId: "enterprise-im-nosig",
      issuer: "enterprise-im-nosig",
      identityField: "open_id",
      trustEnabled: true,
      mappingStrategy: "pre_registered",
      unknownUserPolicy: "reject",
      signatureVerified: false, // 未验证签名
      replayProtection: true,
    });

    const result = await manager.verifyChannelIdentity("enterprise-im-nosig", "enterprise-im-nosig", "ou_xyz");
    assert.equal(result.valid, false);
    assert.equal(result.reason, "signature_not_verified");
  });

  it("should create pairing session with valid code format", async () => {
    const session = await manager.createPairingSession("principal_alice", "chat-app-bot", 10);
    assert.ok(session.id);
    assert.ok(session.code);
    assert.equal(session.code.length, 9); // 8XK-29PQ 格式(8 字符+1 横杠)
    assert.match(session.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/); // 去掉 0/O/1/I
    assert.equal(session.status, "pending");
    assert.equal(session.principalId, "principal_alice");
  });

  it("should confirm pairing and create mapping + device", async () => {
    const session = await manager.createPairingSession("principal_carol", "chat-app-bot", 10);
    const result = await manager.confirmPairing(session.code, "chat-app-bot", "tg_user_999");
    assert.equal(result.success, true);
    assert.ok(result.mapping);
    assert.equal(result.mapping.principalId, "principal_carol");
    assert.equal(result.mapping.mappingType, "pairing");

    // 设备应已创建
    const devices = await manager.listDevices("principal_carol");
    assert.ok(devices.length > 0);
    assert.equal(devices[0].deviceType, "channel_account");
  });

  it("should reject expired pairing code", async () => {
    const session = await manager.createPairingSession("principal_dave", "community-app-bot", 0); // TTL=0 立即过期
    await new Promise((r) => setTimeout(r, 100));
    const result = await manager.confirmPairing(session.code, "community-app-bot", "disc_111");
    assert.equal(result.success, false);
    assert.equal(result.reason, "pairing_code_expired");
  });

  it("should reject used pairing code (single use)", async () => {
    const session = await manager.createPairingSession("principal_eve", "slack-bot", 10);
    const first = await manager.confirmPairing(session.code, "slack-bot", "slack_U123");
    assert.equal(first.success, true);

    const second = await manager.confirmPairing(session.code, "slack-bot", "slack_U123");
    assert.equal(second.success, false);
    assert.equal(second.reason, "pairing_code_not_found_or_used");
  });

  it("should authenticate channel message with trusted channel", async () => {
    await manager.createChannelTrust({
      channelId: "enterprise-im-enterprise",
      issuer: "enterprise-im-enterprise",
      identityField: "open_id",
      trustEnabled: true,
      mappingStrategy: "pre_registered",
      unknownUserPolicy: "reject",
      signatureVerified: true,
      replayProtection: true,
    });

    // 先创建映射
    const identity = await manager.findOrCreateExternalIdentity("enterprise-im-enterprise", "ou_alice001", "tenant_ent");
    await manager.createMapping(identity.id, "principal_alice_ent", "trusted_channel", undefined, "admin");

    const result = await manager.authenticateChannelMessage("enterprise-im-enterprise", "enterprise-im-enterprise", "ou_alice001", "tenant_ent");
    assert.equal(result.authenticated, true);
    assert.equal(result.context.principalId, "principal_alice_ent");
    assert.equal(result.context.method, "trusted_channel");
  });

  it("should reject unknown user when policy is reject", async () => {
    await manager.createChannelTrust({
      channelId: "enterprise-im-strict",
      issuer: "enterprise-im-strict",
      identityField: "open_id",
      trustEnabled: true,
      mappingStrategy: "pre_registered",
      unknownUserPolicy: "reject",
      signatureVerified: true,
      replayProtection: true,
    });

    const result = await manager.authenticateChannelMessage("enterprise-im-strict", "enterprise-im-strict", "ou_unknown999");
    assert.equal(result.authenticated, false);
    assert.equal(result.reason, "unknown_user_rejected");
  });

  it("should create and list devices", async () => {
    const device = await manager.createDevice("principal_frank", "desktop", "MacBook Pro");
    assert.ok(device.id);
    assert.equal(device.deviceType, "desktop");
    assert.equal(device.deviceName, "MacBook Pro");
    assert.equal(device.status, "active");

    const devices = await manager.listDevices("principal_frank");
    assert.ok(devices.length > 0);
    assert.equal(devices[0].deviceName, "MacBook Pro");
  });

  it("should revoke device", async () => {
    const device = await manager.createDevice("principal_grace", "mobile", "iPhone");
    await manager.revokeDevice(device.id);

    const devices = await manager.listDevices("principal_grace");
    const revoked = devices.find((d) => d.id === device.id);
    assert.equal(revoked.status, "revoked");
  });

  it("ChannelTrust ≠ IdentityMapping:信任租户不自动创建用户", async () => {
    await manager.createChannelTrust({
      channelId: "enterprise-im-tenant-x",
      issuer: "enterprise-im-tenant-x",
      identityField: "open_id",
      trustEnabled: true,
      mappingStrategy: "pre_registered", // 预注册策略:不自动创建
      unknownUserPolicy: "reject",
      signatureVerified: true,
      replayProtection: true,
    });

    // 新用户发消息,但未预注册映射 → 应拒绝
    const result = await manager.authenticateChannelMessage("enterprise-im-tenant-x", "enterprise-im-tenant-x", "ou_newuser");
    assert.equal(result.authenticated, false);
    assert.equal(result.reason, "unknown_user_rejected");
  });
});
