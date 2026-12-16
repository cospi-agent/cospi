// issue#52 受控 sync 插件面的数据原语(通用底座;具体同步协议/网络面归 marketplace 插件 node-sync/agent-mesh):
//  - exportDelta(cursor):按游标增量导出脱敏(已知凭据含派生形式 + 特征密钥)后的工单/消息/事件/台账摘要;
//  - importRecords(records):按 (origin_node, entity_type, entity_id, seq) 幂等导入远端只读事实。
//
// 不变量(红线):
//  - 永不同步 cospi.db 本体/.env/env_kv/daemon.secret/workers/——导出面是行级摘要,导入面是独立 sync_record 表;
//  - 导入永不覆盖本地主状态机(工单/消息/事件/台账只出不进,sync_record 只增不改);
//  - 出口脱敏单一收口 vault.redact:明文凭据与特征密钥绝不流出。
import { sql } from "drizzle-orm";
import type { Db } from "./db.ts";
import type { SecretVault } from "./secrets.ts";
import * as schema from "./schema.ts";

export interface SyncRecord {
  /** 来源节点 id(cospi.json node_id;导入侧幂等键的组成部分)。 */
  origin_node: string;
  entity_type: "ticket" | "message" | "event" | "ledger" | "chat";
  entity_id: string;
  /** 来源表 rowid(单调增量游标;幂等键的组成部分)。 */
  seq: number;
  payload: unknown;
  ts?: string;
}

/** 增量游标:各实体面的 rowid 高水位(导出方返回,消费方原样回传)。 */
export interface SyncCursor {
  tickets: number;
  messages: number;
  events: number;
  ledger: number;
  /** issue#53:Router 对话历史(router_message)高水位;旧游标缺省 0。 */
  chats?: number;
}

export interface SyncDelta {
  records: SyncRecord[];
  cursor: SyncCursor;
  /** 本节点身份(信封协议 from 字段)。 */
  node: string;
}

export interface SyncImportResult {
  imported: number;
  duplicates: number;
}

const PAGE = 1000;

export class SyncStore {
  private readonly db: Db;
  private readonly vault: SecretVault;
  private readonly nodeId: string;

  constructor(db: Db, vault: SecretVault, nodeId: string) {
    this.db = db;
    this.vault = vault;
    this.nodeId = nodeId;
    // issue#76 deployed 面:received(sync_record) ≠ deployed(sync_deploy)——「已收到」与「已生效」分账;
    // 独立表只增不改(与 sync_record 同口径,⚠ 裸 DDL);写入携带执行代次,过期即拒(会话防双写同口径)。
    db.$client.exec(
      `CREATE TABLE IF NOT EXISTS sync_deploy(
        origin_node TEXT NOT NULL, entity_type TEXT NOT NULL, entity_id TEXT NOT NULL, seq INTEGER NOT NULL,
        generation INTEGER NOT NULL, deployed_ts TEXT NOT NULL,
        PRIMARY KEY(origin_node, entity_type, entity_id, seq)
      )`,
    );
  }

  /** issue#76 标记「已部署」:云端收到某个版本不等于它已部署;generation=执行代次(过期代次拒)。 */
  markDeployed(rec: { origin_node: string; entity_type: string; entity_id: string; seq: number }, generation: number): void {
    this.db.$client
      .prepare("INSERT OR REPLACE INTO sync_deploy(origin_node, entity_type, entity_id, seq, generation, deployed_ts) VALUES (?,?,?,?,?,?)")
      .run(rec.origin_node, rec.entity_type, rec.entity_id, rec.seq, generation, new Date().toISOString());
  }

  /** 对账面:已收到未部署(远端事实到了但没生效)。 */
  receivedNotDeployed(): { origin_node: string; entity_type: string; entity_id: string; seq: number }[] {
    return this.db.$client
      .prepare(
        "SELECT r.origin_node, r.entity_type, r.entity_id, r.seq FROM sync_record r WHERE NOT EXISTS " +
          "(SELECT 1 FROM sync_deploy d WHERE d.origin_node=r.origin_node AND d.entity_type=r.entity_type AND d.entity_id=r.entity_id AND d.seq=r.seq)",
      )
      .all() as { origin_node: string; entity_type: string; entity_id: string; seq: number }[];
  }

  /** 出口脱敏(vault.redact 单一出口:已知值+派生形式打码,特征密钥规则兜底)。 */
  private seal(payload: unknown): unknown {
    return JSON.parse(this.vault.redact(JSON.stringify(payload)).text);
  }

  /** 按游标增量导出(每面 PAGE 上限,续拉靠新游标)。issue#53:含 chat(router_message),离线对话随增量回归。 */
  exportDelta(cursor: Partial<SyncCursor> = {}): SyncDelta {
    const t0 = cursor.tickets ?? 0;
    const m0 = cursor.messages ?? 0;
    const e0 = cursor.events ?? 0;
    const l0 = cursor.ledger ?? 0;
    const c0 = cursor.chats ?? 0;
    const records: SyncRecord[] = [];

    const tickets = this.db.all<Record<string, unknown>>(sql`SELECT rowid AS rid, * FROM ticket WHERE rowid > ${t0} ORDER BY rowid LIMIT ${PAGE}`);
    for (const r of tickets) records.push({ origin_node: this.nodeId, entity_type: "ticket", entity_id: String(r.id), seq: Number(r.rid), payload: this.seal(r), ts: String(r.created_ts ?? "") });
    const messages = this.db.all<Record<string, unknown>>(sql`SELECT rowid AS rid, * FROM trigger_msg WHERE rowid > ${m0} ORDER BY rowid LIMIT ${PAGE}`);
    for (const r of messages) records.push({ origin_node: this.nodeId, entity_type: "message", entity_id: String(r.id), seq: Number(r.rid), payload: this.seal(r), ts: String(r.ts ?? "") });
    const events = this.db.all<Record<string, unknown>>(sql`SELECT rowid AS rid, * FROM domain_events WHERE rowid > ${e0} ORDER BY rowid LIMIT ${PAGE}`);
    for (const r of events) records.push({ origin_node: this.nodeId, entity_type: "event", entity_id: `ev:${Number(r.rid)}`, seq: Number(r.rid), payload: this.seal(r), ts: String(r.ts ?? "") });
    const ledger = this.db.all<Record<string, unknown>>(sql`SELECT rowid AS rid, * FROM usage_ledger WHERE rowid > ${l0} ORDER BY rowid LIMIT ${PAGE}`);
    for (const r of ledger) records.push({ origin_node: this.nodeId, entity_type: "ledger", entity_id: String(r.gw_request_id ?? `led:${Number(r.rid)}`), seq: Number(r.rid), payload: this.seal(r), ts: String(r.ts ?? "") });
    const chats = this.db.all<Record<string, unknown>>(sql`SELECT rowid AS rid, * FROM router_message WHERE rowid > ${c0} ORDER BY rowid LIMIT ${PAGE}`);
    for (const r of chats) records.push({ origin_node: this.nodeId, entity_type: "chat", entity_id: `${String(r.session_id)}:${Number(r.seq)}`, seq: Number(r.rid), payload: this.seal(r), ts: String(r.ts ?? "") });

    return {
      records,
      cursor: {
        tickets: tickets.length ? Number(tickets[tickets.length - 1].rid) : t0,
        messages: messages.length ? Number(messages[messages.length - 1].rid) : m0,
        events: events.length ? Number(events[events.length - 1].rid) : e0,
        ledger: ledger.length ? Number(ledger[ledger.length - 1].rid) : l0,
        chats: chats.length ? Number(chats[chats.length - 1].rid) : c0,
      },
      node: this.nodeId,
    };
  }

  /**
   * 幂等导入远端只读事实:唯一键 (origin_node, entity_type, entity_id, seq) 重放=计重复不重写。
   * 只增 sync_record 行——本地工单/消息/事件/台账主状态机一概不动(不覆盖是不变量,不是选项)。
   */
  importRecords(records: SyncRecord[]): SyncImportResult {
    const out: SyncImportResult = { imported: 0, duplicates: 0 };
    for (const r of records) {
      if (!r || typeof r.origin_node !== "string" || !r.origin_node || typeof r.entity_type !== "string" || !r.entity_type
        || typeof r.entity_id !== "string" || !r.entity_id || typeof r.seq !== "number" || !Number.isInteger(r.seq)) {
        throw new Error("sync importRecords: 记录形状坏(需 origin_node/entity_type/entity_id/seq)");
      }
      const res = this.db.insert(schema.syncRecord).values({
        origin_node: r.origin_node,
        entity_type: r.entity_type,
        entity_id: r.entity_id,
        seq: r.seq,
        // issue#53:入口兜底脱敏——旧节点/外部源塞进来的未脱敏 payload 也不落明文(双保险)。
        payload: JSON.stringify(this.seal(r.payload ?? null)),
        ts: r.ts ?? new Date().toISOString(),
      }).onConflictDoNothing().run();
      if ((res.changes ?? 0) > 0) out.imported++;
      else out.duplicates++;
    }
    return out;
  }
}
