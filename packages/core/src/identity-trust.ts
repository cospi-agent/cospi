/**
 * Identity Trust & Pairing System(issue #396)
 *
 * 统一身份认证:ExternalIdentity/IdentityMapping/ChannelTrust/PairingSession/Device
 * 核心原则:
 *   - ChannelTrust ≠ IdentityMapping(信任来源 ≠ 自动创建用户)
 *   - Provider 优先级 ≠ 权限优先级(选源与授权是两道闸)
 *   - Secret 不进 Skill Package 或普通配置
 *   - 外部业务数据默认不复制进本地库/Memory
 */

import type { Db } from "./db.js";
import { eq, and, sql } from "drizzle-orm";
import { randomBytes, createHash } from "node:crypto";

// ============================================================================
// Types
// ============================================================================

export interface ExternalIdentity {
  id: string;
  provider: string;
  subject: string;
  tenant?: string;
  displayName?: string;
  createdAt: string;
  updatedAt: string;
}

export interface IdentityMapping {
  id: string;
  externalIdentityId: string;
  principalId: string;
  mappingType: "pairing" | "trusted_channel" | "manual" | "admin_bind";
  trustedChannelId?: string;
  status: "active" | "revoked" | "pending";
  createdBy?: string;
  createdAt: string;
  revokedAt?: string;
}

export interface ChannelTrust {
  id: string;
  channelId: string;
  issuer: string;
  identityField: string;
  trustEnabled: boolean;
  mappingStrategy: "pre_registered" | "auto_create" | "reject";
  unknownUserPolicy: "reject" | "prompt_pairing" | "anonymous";
  signatureVerified: boolean;
  replayProtection: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PairingSession {
  id: string;
  code: string;
  principalId: string;
  channelId?: string;
  status: "pending" | "confirmed" | "expired" | "revoked";
  expiresAt: string;
  usedAt?: string;
  confirmedAt?: string;
  createdAt: string;
}

export interface Device {
  id: string;
  principalId: string;
  deviceType: "channel_account" | "desktop" | "mobile" | "cli";
  deviceName?: string;
  channelTrustId?: string;
  status: "active" | "disabled" | "revoked";
  lastSeenAt?: string;
  createdAt: string;
}

export interface AuthenticationContext {
  principalId: string;
  method: "anonymous" | "pairing" | "trusted_channel" | "device_credential";
  channelId?: string;
  externalIdentityId?: string;
  channelTrustId?: string;
  deviceId?: string;
  context?: Record<string, unknown>;
}

// ============================================================================
// IdentityTrustManager
// ============================================================================

export class IdentityTrustManager {
  private db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  // ------------------------------------------------------------------------
  // External Identity
  // ------------------------------------------------------------------------

  async findOrCreateExternalIdentity(
    provider: string,
    subject: string,
    tenant?: string,
    displayName?: string
  ): Promise<ExternalIdentity> {
    const existing = await this.db.$client
      .prepare("SELECT * FROM external_identity WHERE provider = ? AND subject = ? AND tenant IS ?")
      .get(provider, subject, tenant ?? null) as ExternalIdentity | undefined;

    if (existing) return existing;

    const id = `ext_${randomBytes(12).toString("hex")}`;
    const now = new Date().toISOString();
    await this.db.$client
      .prepare(
        "INSERT INTO external_identity (id, provider, subject, tenant, display_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
      )
      .run(id, provider, subject, tenant ?? null, displayName ?? null, now, now);

    return {
      id,
      provider,
      subject,
      tenant,
      displayName,
      createdAt: now,
      updatedAt: now,
    };
  }

  // ------------------------------------------------------------------------
  // Identity Mapping(ChannelTrust ≠ IdentityMapping)
  // ------------------------------------------------------------------------

  async createMapping(
    externalIdentityId: string,
    principalId: string,
    mappingType: IdentityMapping["mappingType"],
    trustedChannelId?: string,
    createdBy?: string
  ): Promise<IdentityMapping> {
    const id = `map_${randomBytes(12).toString("hex")}`;
    const now = new Date().toISOString();
    await this.db.$client
      .prepare(
        `INSERT INTO identity_mapping (id, external_identity_id, principal_id, mapping_type, trusted_channel_id, status, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`
      )
      .run(id, externalIdentityId, principalId, mappingType, trustedChannelId ?? null, createdBy ?? null, now);

    return {
      id,
      externalIdentityId,
      principalId,
      mappingType,
      trustedChannelId,
      status: "active",
      createdBy,
      createdAt: now,
    };
  }

  async findMappingByExternalIdentity(externalIdentityId: string): Promise<IdentityMapping | undefined> {
    const row = await this.db.$client
      .prepare("SELECT * FROM identity_mapping WHERE external_identity_id = ? AND status = 'active' ORDER BY created_at DESC LIMIT 1")
      .get(externalIdentityId) as any;
    if (!row) return undefined;
    return {
      id: row.id,
      externalIdentityId: row.external_identity_id,
      principalId: row.principal_id,
      mappingType: row.mapping_type,
      trustedChannelId: row.trusted_channel_id,
      status: row.status,
      createdBy: row.created_by,
      createdAt: row.created_at,
      revokedAt: row.revoked_at,
    };
  }

  async revokeMapping(mappingId: string): Promise<void> {
    const now = new Date().toISOString();
    await this.db.$client
      .prepare("UPDATE identity_mapping SET status = 'revoked', revoked_at = ? WHERE id = ?")
      .run(now, mappingId);
  }

  // ------------------------------------------------------------------------
  // Channel Trust(信任来源,不是信任任意 user_id)
  // ------------------------------------------------------------------------

  async createChannelTrust(config: Omit<ChannelTrust, "id" | "createdAt" | "updatedAt">): Promise<ChannelTrust> {
    const id = `trust_${randomBytes(12).toString("hex")}`;
    const now = new Date().toISOString();
    await this.db.$client
      .prepare(
        `INSERT INTO channel_trust (id, channel_id, issuer, identity_field, trust_enabled, mapping_strategy, unknown_user_policy, signature_verified, replay_protection, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        config.channelId,
        config.issuer,
        config.identityField,
        config.trustEnabled ? 1 : 0,
        config.mappingStrategy,
        config.unknownUserPolicy,
        config.signatureVerified ? 1 : 0,
        config.replayProtection ? 1 : 0,
        now,
        now
      );

    return { ...config, id, createdAt: now, updatedAt: now };
  }

  async findChannelTrust(channelId: string, issuer: string): Promise<ChannelTrust | undefined> {
    const row = await this.db.$client
      .prepare("SELECT * FROM channel_trust WHERE channel_id = ? AND issuer = ?")
      .get(channelId, issuer) as any;
    if (!row) return undefined;
    return {
      id: row.id,
      channelId: row.channel_id,
      issuer: row.issuer,
      identityField: row.identity_field,
      trustEnabled: !!row.trust_enabled,
      mappingStrategy: row.mapping_strategy,
      unknownUserPolicy: row.unknown_user_policy,
      signatureVerified: !!row.signature_verified,
      replayProtection: !!row.replay_protection,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /**
   * 验证 Channel 身份声明的安全要求:
   *   - trust_enabled = true
   *   - signature_verified = true(webhook 签名已验证)
   *   - replay_protection = true(时间戳+nonce 防重放)
   *   - issuer 与 tenant 校验(由调用方提供)
   * 信任 Channel ≠ 信任任意客户端传的 user_id。
   */
  async verifyChannelIdentity(
    channelId: string,
    issuer: string,
    claimedSubject: string,
    tenant?: string
  ): Promise<{ valid: boolean; reason?: string; externalIdentity?: ExternalIdentity }> {
    const trust = await this.findChannelTrust(channelId, issuer);
    if (!trust) return { valid: false, reason: "channel_trust_not_found" };
    if (!trust.trustEnabled) return { valid: false, reason: "trust_not_enabled" };
    if (!trust.signatureVerified) return { valid: false, reason: "signature_not_verified" };
    if (!trust.replayProtection) return { valid: false, reason: "replay_protection_not_enabled" };

    // TODO: issuer 与 tenant 校验(由调用方在消息解析时提供,此处只检查 trust 配置)
    // TODO: 防重放(时间戳+nonce,由调用方实现)

    const externalIdentity = await this.findOrCreateExternalIdentity(issuer, claimedSubject, tenant);
    return { valid: true, externalIdentity };
  }

  // ------------------------------------------------------------------------
  // Pairing Session(一次性、短时、限流)
  // ------------------------------------------------------------------------

  /** 生成配对码:8XK-29PQ 格式,不可预测,短时有效(5-15 分钟),单次使用 */
  async createPairingSession(principalId: string, channelId?: string, ttlMinutes = 10): Promise<PairingSession> {
    const code = this.generatePairingCode();
    const id = `pair_${randomBytes(12).toString("hex")}`;
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlMinutes * 60 * 1000).toISOString();

    await this.db.$client
      .prepare(
        `INSERT INTO pairing_session (id, code, principal_id, channel_id, status, expires_at, created_at)
         VALUES (?, ?, ?, ?, 'pending', ?, ?)`
      )
      .run(id, code, principalId, channelId ?? null, expiresAt, now.toISOString());

    return {
      id,
      code,
      principalId,
      channelId,
      status: "pending",
      expiresAt,
      createdAt: now.toISOString(),
    };
  }

  /** 配对码格式:8 位大写字母+数字,去掉易混淆字符(0/O/1/I) */
  private generatePairingCode(): string {
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 去掉 0/O/1/I
    const bytes = randomBytes(8);
    let code = "";
    for (let i = 0; i < 8; i++) {
      code += chars[bytes[i] % chars.length];
    }
    return `${code.slice(0, 4)}-${code.slice(4)}`; // 8XK-29PQ 格式
  }

  async confirmPairing(code: string, channelId: string, externalSubject: string): Promise<{ success: boolean; reason?: string; mapping?: IdentityMapping }> {
    const session = await this.db.$client
      .prepare("SELECT * FROM pairing_session WHERE code = ? AND status = 'pending'")
      .get(code) as any;

    if (!session) return { success: false, reason: "pairing_code_not_found_or_used" };

    const now = new Date();
    if (new Date(session.expires_at) < now) {
      await this.db.$client.prepare("UPDATE pairing_session SET status = 'expired' WHERE id = ?").run(session.id);
      return { success: false, reason: "pairing_code_expired" };
    }

    // 单次使用
    await this.db.$client
      .prepare("UPDATE pairing_session SET status = 'confirmed', used_at = ?, confirmed_at = ? WHERE id = ?")
      .run(now.toISOString(), now.toISOString(), session.id);

    // 创建外部身份 + 映射
    const externalIdentity = await this.findOrCreateExternalIdentity(channelId, externalSubject);
    const mapping = await this.createMapping(
      externalIdentity.id,
      session.principal_id,
      "pairing",
      undefined,
      session.principal_id
    );

    // 创建设备记录(Channel Account Pairing)
    await this.db.$client
      .prepare(
        `INSERT INTO device (id, principal_id, device_type, device_name, status, last_seen_at, created_at)
         VALUES (?, ?, 'channel_account', ?, 'active', ?, ?)`
      )
      .run(`dev_${randomBytes(12).toString("hex")}`, session.principal_id, `${channelId}:${externalSubject}`, now.toISOString(), now.toISOString());

    return { success: true, mapping };
  }

  // ------------------------------------------------------------------------
  // Authentication(统一入口)
  // ------------------------------------------------------------------------

  /**
   * 解析 Channel 消息的认证上下文:
   *   1. 查找 ChannelTrust(若配置)
   *   2. 验证身份声明(签名/防重放/issuer)
   *   3. 查找 IdentityMapping
   *   4. 返回 AuthenticationContext 或拒绝
   */
  async authenticateChannelMessage(
    channelId: string,
    issuer: string,
    claimedSubject: string,
    tenant?: string
  ): Promise<{ authenticated: boolean; context?: AuthenticationContext; reason?: string }> {
    const trust = await this.findChannelTrust(channelId, issuer);

    // 无 ChannelTrust 配置 → 可能是 Anonymous 或 Pairing 模式
    if (!trust) {
      // TODO: 检查是否为 Anonymous 模式(公开机器人)或 Pairing 模式(待配对)
      return { authenticated: false, reason: "no_channel_trust_configured" };
    }

    // 验证身份声明
    const verification = await this.verifyChannelIdentity(channelId, issuer, claimedSubject, tenant);
    if (!verification.valid || !verification.externalIdentity) {
      return { authenticated: false, reason: verification.reason };
    }

    // 查找映射
    const mapping = await this.findMappingByExternalIdentity(verification.externalIdentity.id);
    if (!mapping) {
      // 未知用户策略
      if (trust.unknownUserPolicy === "reject") {
        return { authenticated: false, reason: "unknown_user_rejected" };
      }
      if (trust.unknownUserPolicy === "prompt_pairing") {
        return { authenticated: false, reason: "pairing_required" };
      }
      // anonymous:返回匿名 Principal
      return {
        authenticated: true,
        context: {
          principalId: "anonymous",
          method: "anonymous",
          channelId,
          externalIdentityId: verification.externalIdentity.id,
        },
      };
    }

    // 映射策略检查(trusted_channel)
    if (trust.mappingStrategy === "pre_registered" && mapping.mappingType !== "trusted_channel") {
      return { authenticated: false, reason: "mapping_type_mismatch_pre_registered_required" };
    }

    return {
      authenticated: true,
      context: {
        principalId: mapping.principalId,
        method: "trusted_channel",
        channelId,
        externalIdentityId: verification.externalIdentity.id,
        channelTrustId: trust.id,
      },
    };
  }

  // ------------------------------------------------------------------------
  // Device Management
  // ------------------------------------------------------------------------

  async createDevice(principalId: string, deviceType: Device["deviceType"], deviceName?: string, channelTrustId?: string): Promise<Device> {
    const id = `dev_${randomBytes(12).toString("hex")}`;
    const now = new Date().toISOString();
    await this.db.$client
      .prepare(
        `INSERT INTO device (id, principal_id, device_type, device_name, channel_trust_id, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'active', ?)`
      )
      .run(id, principalId, deviceType, deviceName ?? null, channelTrustId ?? null, now);

    return {
      id,
      principalId,
      deviceType,
      deviceName,
      channelTrustId,
      status: "active",
      createdAt: now,
    };
  }

  async listDevices(principalId: string): Promise<Device[]> {
    const rows = await this.db.$client
      .prepare("SELECT * FROM device WHERE principal_id = ? ORDER BY created_at DESC")
      .all(principalId) as any[];
    return rows.map((r) => ({
      id: r.id,
      principalId: r.principal_id,
      deviceType: r.device_type,
      deviceName: r.device_name,
      channelTrustId: r.channel_trust_id,
      status: r.status,
      lastSeenAt: r.last_seen_at,
      createdAt: r.created_at,
    }));
  }

  async revokeDevice(deviceId: string): Promise<void> {
    await this.db.$client.prepare("UPDATE device SET status = 'revoked' WHERE id = ?").run(deviceId);
  }
}
