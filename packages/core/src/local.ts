// issue#74 本地宿主装配面:本地 daemon/CLI 的开箱组合(本地 SQLite 驱动 + 本地宿主组件 + Engine)。
// 纯域/云端装配自选:直接 `new Engine(stateDir, { db, host: PURE_HOST })`——零磁盘、无 Git 脏门。
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { Engine, type EngineOpts } from "./engine.ts";
import { LocalAssetStore } from "./assets.ts";
import { createLocalFace } from "./paths.ts";
import { openDb } from "./sqlite-node.ts";
import { TRIGGER_NO_INSTANCE } from "./trigger.ts";

/**
 * issue#321 读本机节点身份。读不到 = `local` 哨兵(**不是**「没有来源」)。
 *
 * 为什么允许读不到:CLI 一次性命令可以在没有 `cospi.json` 的目录里跑,那时没有节点身份这回事。
 * daemon 侧另有硬闸(缺 `node_id` 拒启),不在这里兜。
 */
function resolveNodeId(stateDir: string): string {
  try {
    const m = JSON.parse(readFileSync(join(stateDir, "cospi.json"), "utf8")) as { node_id?: string };
    return m.node_id || TRIGGER_NO_INSTANCE;
  } catch {
    return TRIGGER_NO_INSTANCE;
  }
}

export function openEngine(stateDir: string, opts: Partial<EngineOpts> = {}): Engine {
  // issue#202: 执行侧引用面(资产面)缺省注入=注入位点决定 — 本地形态给 <stateDir>/assets(与 daemon 每日 sweep 同一文件后端);
  // 显式注入 host(纯域/云端)⇒ 不给 ⇒ worker 产物采集链显式关死(纯域不落盘)。
  const assets = opts.assets ?? (opts.host ? undefined : new LocalAssetStore(join(stateDir, "assets")));
  return new Engine(stateDir, {
    readOnly: opts.readOnly,
    nodeId: opts.nodeId ?? resolveNodeId(stateDir),
    ...(opts.bus ? { bus: opts.bus } : {}),
    db: opts.db ?? openDb(join(stateDir, "cospi.db"), { readOnly: opts.readOnly }),
    host: opts.host ?? createLocalFace(stateDir),
    ...(assets ? { assets } : {}),
  });
}
