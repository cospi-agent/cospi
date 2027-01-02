// Phase 2: EventSource & Trigger System (issue #373)
// 事件适配器:Webhook、GitLab、Timer 等事件源的标准化处理

import { createHmac, timingSafeEqual } from "node:crypto";
import type { EventSourceAdapter, RawEvent, NormalizedEvent, VerificationResult } from "./event-source.ts";
import { EventSourceManager } from "./event-source.ts";

/**
 * Webhook 适配器配置
 */
export interface WebhookAdapterConfig {
  /**
   * 签名密钥(用于 HMAC 验证)
   */
  secret?: string;

  /**
   * 签名算法
   */
  algorithm?: "sha256" | "sha1" | "md5";

  /**
   * 签名头部名称
   */
  signatureHeader?: string;

  /**
   * IP 白名单
   */
  ipWhitelist?: string[];

  /**
   * 防重放:时间窗口(秒)
   */
  replayProtectionWindow?: number;
}

/**
 * Webhook 适配器
 */
export class WebhookAdapter implements EventSourceAdapter {
  private sourceId: string;
  private config: WebhookAdapterConfig;
  private eventManager?: EventSourceManager;

  constructor(
    sourceId: string,
    config: WebhookAdapterConfig = {},
    eventManager?: EventSourceManager,
  ) {
    this.sourceId = sourceId;
    this.config = config;
    this.eventManager = eventManager;
  }

  /**
   * 验证 Webhook 请求
   */
  async verify(event: RawEvent): Promise<VerificationResult> {
    // 1. 验证签名(如果配置了)
    if (this.config.secret && event.headers) {
      const signatureHeader = this.config.signatureHeader || "x-webhook-signature";
      const providedSignature = event.headers[signatureHeader];

      if (!providedSignature) {
        return { valid: false, reason: "Missing signature header" };
      }

      const expectedSignature = this.computeSignature(event.payload, this.config.secret);
      if (!this.compareSignatures(providedSignature, expectedSignature)) {
        return { valid: false, reason: "Invalid signature" };
      }
    }

    // 2. 验证 IP 白名单(如果配置了)
    if (this.config.ipWhitelist && this.config.ipWhitelist.length > 0 && event.headers) {
      const clientIp = event.headers["x-forwarded-for"] || event.headers["x-real-ip"];
      if (clientIp && !this.config.ipWhitelist.includes(clientIp)) {
        return { valid: false, reason: `IP ${clientIp} not in whitelist` };
      }
    }

    // 3. 防重放攻击(如果配置了时间窗口)
    if (this.config.replayProtectionWindow && event.headers) {
      const timestamp = event.headers["x-timestamp"] || event.headers["x-request-time"];
      if (timestamp) {
        const eventTime = parseInt(timestamp, 10);
        const now = Math.floor(Date.now() / 1000);
        const window = this.config.replayProtectionWindow;

        if (Math.abs(now - eventTime) > window) {
          return { valid: false, reason: "Request timestamp outside acceptable window" };
        }
      }
    }

    return { valid: true };
  }

  /**
   * 标准化 Webhook 事件
   */
  async normalize(event: RawEvent): Promise<NormalizedEvent> {
    const eventType = event.type || "webhook.received";
    const fingerprint = EventSourceManager.computeFingerprint(eventType, event.payload);

    return {
      id: event.id || `evt_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`,
      sourceId: this.sourceId,
      eventType,
      payload: event.payload,
      headers: event.headers,
      idempotencyKey: event.headers?.["x-idempotency-key"],
      fingerprint,
      receivedAt: event.timestamp || Date.now(),
    };
  }

  /**
   * 检查是否为重复事件
   */
  async checkDuplicate(event: NormalizedEvent): Promise<boolean> {
    if (!this.eventManager) {
      return false;
    }
    return this.eventManager.isFingerprintExists(event.fingerprint);
  }

  /**
   * 计算签名
   */
  private computeSignature(payload: unknown, secret: string): string {
    const algorithm = this.config.algorithm || "sha256";
    const hmac = createHmac(algorithm, secret);
    hmac.update(JSON.stringify(payload));
    return hmac.digest("hex");
  }

  /**
   * 安全比较签名(防止时序攻击)
   */
  private compareSignatures(provided: string, expected: string): boolean {
    if (provided.length !== expected.length) {
      return false;
    }
    try {
      return timingSafeEqual(Buffer.from(provided, "hex"), Buffer.from(expected, "hex"));
    } catch {
      return false;
    }
  }
}

/**
 * GitLab 适配器配置
 */
export interface GitLabAdapterConfig {
  /**
   * GitLab Webhook Secret Token
   */
  secretToken?: string;
}

/**
 * GitLab 适配器
 */
export class GitLabAdapter implements EventSourceAdapter {
  private sourceId: string;
  private config: GitLabAdapterConfig;
  private eventManager?: EventSourceManager;

  constructor(
    sourceId: string,
    config: GitLabAdapterConfig = {},
    eventManager?: EventSourceManager,
  ) {
    this.sourceId = sourceId;
    this.config = config;
    this.eventManager = eventManager;
  }

  /**
   * 验证 GitLab Webhook
   */
  async verify(event: RawEvent): Promise<VerificationResult> {
    if (!this.config.secretToken) {
      return { valid: true }; // 没有配置 secret token,跳过验证
    }

    if (!event.headers) {
      return { valid: false, reason: "Missing headers" };
    }

    const providedToken = event.headers["x-gitlab-token"];
    if (!providedToken) {
      return { valid: false, reason: "Missing X-Gitlab-Token header" };
    }

    if (providedToken !== this.config.secretToken) {
      return { valid: false, reason: "Invalid GitLab token" };
    }

    return { valid: true };
  }

  /**
   * 标准化 GitLab 事件
   */
  async normalize(event: RawEvent): Promise<NormalizedEvent> {
    // GitLab 事件的 object_kind 字段指示事件类型
    const payload = event.payload as Record<string, unknown>;
    const objectKind = (payload.object_kind as string) || "unknown";
    const eventType = `gitlab.${objectKind}`;

    const fingerprint = EventSourceManager.computeFingerprint(eventType, event.payload);

    return {
      id: event.id || `evt_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`,
      sourceId: this.sourceId,
      eventType,
      payload: event.payload,
      headers: event.headers,
      fingerprint,
      receivedAt: event.timestamp || Date.now(),
    };
  }

  /**
   * 检查是否为重复事件
   */
  async checkDuplicate(event: NormalizedEvent): Promise<boolean> {
    if (!this.eventManager) {
      return false;
    }
    return this.eventManager.isFingerprintExists(event.fingerprint);
  }
}

/**
 * Timer 适配器(定时任务触发)
 */
export class TimerAdapter implements EventSourceAdapter {
  private sourceId: string;

  constructor(sourceId: string) {
    this.sourceId = sourceId;
  }

  /**
   * Timer 事件不需要验证
   */
  async verify(_event: RawEvent): Promise<VerificationResult> {
    return { valid: true };
  }

  /**
   * 标准化 Timer 事件
   */
  async normalize(event: RawEvent): Promise<NormalizedEvent> {
    const eventType = event.type || "timer.tick";
    const fingerprint = EventSourceManager.computeFingerprint(eventType, event.payload);

    return {
      id: event.id || `evt_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`,
      sourceId: this.sourceId,
      eventType,
      payload: event.payload,
      fingerprint,
      receivedAt: event.timestamp || Date.now(),
    };
  }

  /**
   * Timer 事件通常不需要去重
   */
  async checkDuplicate(_event: NormalizedEvent): Promise<boolean> {
    return false;
  }
}

/**
 * 适配器工厂
 */
export class AdapterFactory {
  /**
   * 根据事件源类型创建适配器
   */
  static createAdapter(
    sourceId: string,
    type: string,
    config: Record<string, unknown>,
    eventManager?: EventSourceManager,
  ): EventSourceAdapter {
    switch (type) {
      case "webhook":
        return new WebhookAdapter(sourceId, config as WebhookAdapterConfig, eventManager);

      case "gitlab":
        return new GitLabAdapter(sourceId, config as GitLabAdapterConfig, eventManager);

      case "timer":
        return new TimerAdapter(sourceId);

      default:
        // 默认使用 Webhook 适配器
        return new WebhookAdapter(sourceId, config as WebhookAdapterConfig, eventManager);
    }
  }
}
