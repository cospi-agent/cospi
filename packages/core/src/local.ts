// issue#74 本地宿主装配面:本地 daemon/CLI 的开箱组合(本地 SQLite 驱动 + 本地宿主组件 + Engine)。
// 纯域/云端装配自选:直接 `new Engine(stateDir, { db, host: PURE_HOST })`——零磁盘、无 Git 脏门。
import { join } from "node:path";
import { Engine, type EngineOpts } from "./engine.ts";
import { createLocalFace } from "./paths.ts";
import { openDb } from "./sqlite-node.ts";

export function openEngine(stateDir: string, opts: Partial<EngineOpts> = {}): Engine {
  return new Engine(stateDir, {
    readOnly: opts.readOnly,
    ...(opts.bus ? { bus: opts.bus } : {}),
    db: opts.db ?? openDb(join(stateDir, "cospi.db"), { readOnly: opts.readOnly }),
    host: opts.host ?? createLocalFace(stateDir),
  });
}
