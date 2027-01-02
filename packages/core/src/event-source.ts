// Phase 2: EventSource & Trigger System (issue #373)
// 事件源管理:创建、验证、标准化、去重、持久化

import type { Db } from "./db.ts";
import { eventSource, event, triggerRule } from "./schema.ts";
import { eq, and, desc } from "drizzle-orm";
import { createHash } from "node:crypto";

/**
 * 事件源类型
 */
export type EventSourceType = "webhook" | "gitlab" | "github" | "timer" | "api" | "custom";

/**
 * 事件源状态
 */
export type EventSourceStatus = "active" | "paused" | "disabled";

/**
 * 事件处理状态
 */
export type EventStatus = "received" | "processed" | "failed" | "dead";

/**
 * 原始事件(来自外部系统)
 */
export interface RawEvent {
  id?: string;
  type: string;
  payload: unknown;
  headers?: Record<string, string>;
  timestamp?: number;
}

/**
 * 标准化事件
 */
export interface NormalizedEvent {
  id: string;
  sourceId: string;
  eventType: string;
  payload: unknown;
  headers?: Record<string, string>;
  idempotencyKey?: string;
  fingerprint: string;
  receivedAt: number;
}

/**
 * 验证结果
 */
export interface VerificationResult {
  valid: boolean;
  reason?: string;
}

/**
 * 事件源适配器接口
 */
export interface EventSourceAdapter {
  /**
   * 验证事件来源(签名、IP白名单等)
   */
  verify(event: RawEvent): Promise<VerificationResult>;

  /**
   * 标准化事件格式
   */
  normalize(event: RawEvent): Promise<NormalizedEvent>;

  /**
   * 检查是否为重复事件
   */
  checkDuplicate(event: NormalizedEvent): Promise<boolean>;
}

/**
 * 事件源管理器
 */
export class EventSourceManager {
  private db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  /**
   * 创建事件源
   */
  async createSource(params: {
    id: string;
    name: string;
    type: EventSourceType;
    config: Record<string, unknown>;
    verification?: Record<string, unknown>;
    createdBy: string;
  }): Promise<void> {
    const now = Date.now();
    await this.db.insert(eventSource).values({
      id: params.id,
      name: params.name,
      type: params.type,
      config: JSON.stringify(params.config),
      status: "active",
      verification: params.verification ? JSON.stringify(params.verification) : null,
      created_at: now,
      created_by: params.createdBy,
      updated_at: now,
    });
  }

  /**
   * 列出事件源
   */
  async listSources(filter?: {
    type?: EventSourceType;
    status?: EventSourceStatus;
  }): Promise<Array<typeof eventSource.$inferSelect>> {
    const conditions = [];
    if (filter?.type) {
      conditions.push(eq(eventSource.type, filter.type));
    }
    if (filter?.status) {
      conditions.push(eq(eventSource.status, filter.status));
    }

    const query = this.db.select().from(eventSource);
    if (conditions.length > 0) {
      query.where(and(...conditions));
    }
    return query.orderBy(desc(eventSource.created_at)).all();
  }

  /**
   * 获取事件源详情
   */
  async getSource(sourceId: string): Promise<typeof eventSource.$inferSelect | null> {
    const result = await this.db
      .select()
      .from(eventSource)
      .where(eq(eventSource.id, sourceId))
      .get();
    return result || null;
  }

  /**
   * 更新事件源状态
   */
  async updateSourceStatus(sourceId: string, status: EventSourceStatus): Promise<void> {
    await this.db
      .update(eventSource)
      .set({
        status,
        updated_at: Date.now(),
      })
      .where(eq(eventSource.id, sourceId));
  }

  /**
   * 持久化事件
   */
  async persistEvent(normalizedEvent: NormalizedEvent): Promise<string> {
    const eventId = normalizedEvent.id || `evt_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;

    await this.db.insert(event).values({
      id: eventId,
      source_id: normalizedEvent.sourceId,
      event_type: normalizedEvent.eventType,
      payload: JSON.stringify(normalizedEvent.payload),
      headers: normalizedEvent.headers ? JSON.stringify(normalizedEvent.headers) : null,
      idempotency_key: normalizedEvent.idempotencyKey || null,
      fingerprint: normalizedEvent.fingerprint,
      status: "received",
      received_at: normalizedEvent.receivedAt,
    });

    return eventId;
  }

  /**
   * 列出事件
   */
  async listEvents(filter?: {
    sourceId?: string;
    eventType?: string;
    status?: EventStatus;
    limit?: number;
  }): Promise<Array<typeof event.$inferSelect>> {
    const conditions = [];
    if (filter?.sourceId) {
      conditions.push(eq(event.source_id, filter.sourceId));
    }
    if (filter?.eventType) {
      conditions.push(eq(event.event_type, filter.eventType));
    }
    if (filter?.status) {
      conditions.push(eq(event.status, filter.status));
    }

    let query = this.db.select().from(event);
    if (conditions.length > 0) {
      query = query.where(and(...conditions)) as typeof query;
    }

    query = query.orderBy(desc(event.received_at)) as typeof query;

    if (filter?.limit) {
      query = query.limit(filter.limit) as typeof query;
    }

    return query.all();
  }

  /**
   * 获取事件详情
   */
  async getEvent(eventId: string): Promise<typeof event.$inferSelect | null> {
    const result = await this.db
      .select()
      .from(event)
      .where(eq(event.id, eventId))
      .get();
    return result || null;
  }

  /**
   * 更新事件状态
   */
  async updateEventStatus(
    eventId: string,
    status: EventStatus,
    errorMessage?: string,
  ): Promise<void> {
    const updates: Partial<typeof event.$inferInsert> = {
      status,
      processed_at: status === "processed" || status === "failed" ? Date.now() : null,
    };

    if (errorMessage) {
      updates.error_message = errorMessage;
    }

    await this.db.update(event).set(updates).where(eq(event.id, eventId));
  }

  /**
   * 关联事件到触发规则
   */
  async linkEventToTriggerRule(eventId: string, triggerRuleId: string): Promise<void> {
    await this.db
      .update(event)
      .set({ trigger_rule_id: triggerRuleId })
      .where(eq(event.id, eventId));
  }

  /**
   * 关联事件到工单
   */
  async linkEventToTicket(eventId: string, ticketId: string): Promise<void> {
    await this.db.update(event).set({ ticket_id: ticketId }).where(eq(event.id, eventId));
  }

  /**
   * 计算事件指纹(用于去重)
   */
  static computeFingerprint(eventType: string, payload: unknown): string {
    const content = `${eventType}:${JSON.stringify(payload)}`;
    return createHash("sha256").update(content).digest("hex").slice(0, 16);
  }

  /**
   * 检查指纹是否已存在
   */
  async isFingerprintExists(fingerprint: string): Promise<boolean> {
    const result = await this.db
      .select({ id: event.id })
      .from(event)
      .where(eq(event.fingerprint, fingerprint))
      .get();
    return !!result;
  }
}

/**
 * 触发规则管理器
 */
export class TriggerRuleManager {
  private db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  /**
   * 创建触发规则
   */
  async createRule(params: {
    id: string;
    name: string;
    automationId: string;
    sourceId?: string;
    eventTypes: string[];
    filters?: Record<string, unknown>;
    employeeSelector: Record<string, unknown>;
    routingPolicy?: Record<string, unknown>;
    priority?: number;
  }): Promise<void> {
    const now = Date.now();
    await this.db.insert(triggerRule).values({
      id: params.id,
      name: params.name,
      automation_id: params.automationId,
      source_id: params.sourceId || null,
      event_types: JSON.stringify(params.eventTypes),
      filters: params.filters ? JSON.stringify(params.filters) : null,
      employee_selector: JSON.stringify(params.employeeSelector),
      routing_policy: params.routingPolicy ? JSON.stringify(params.routingPolicy) : null,
      priority: params.priority || 0,
      enabled: 1,
      created_at: now,
      updated_at: now,
    });
  }

  /**
   * 列出触发规则
   */
  async listRules(filter?: {
    automationId?: string;
    sourceId?: string;
    enabled?: boolean;
  }): Promise<Array<typeof triggerRule.$inferSelect>> {
    const conditions = [];
    if (filter?.automationId) {
      conditions.push(eq(triggerRule.automation_id, filter.automationId));
    }
    if (filter?.sourceId) {
      conditions.push(eq(triggerRule.source_id, filter.sourceId));
    }
    if (filter?.enabled !== undefined) {
      conditions.push(eq(triggerRule.enabled, filter.enabled ? 1 : 0));
    }

    const query = this.db.select().from(triggerRule);
    if (conditions.length > 0) {
      query.where(and(...conditions));
    }
    return query.orderBy(desc(triggerRule.priority)).all();
  }

  /**
   * 更新触发规则状态
   */
  async updateRuleStatus(ruleId: string, enabled: boolean): Promise<void> {
    await this.db
      .update(triggerRule)
      .set({
        enabled: enabled ? 1 : 0,
        updated_at: Date.now(),
      })
      .where(eq(triggerRule.id, ruleId));
  }
}
