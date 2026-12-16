// issue#74 本地 SQLite 驱动(node:sqlite,默认本地实现):PRAGMA + 迁移的本地装配面。
// node:sqlite 是实验特性,每次进程都弹 ExperimentalWarning——仅静音该条,其余告警照常透传。
import "./sqlite-quiet.ts";
import { DatabaseSync } from "node:sqlite";
import { drizzleFrom, migrate, type Db, type SqliteDriver } from "./db.ts";

/**
 * 数据面开箱(双形,issue#74):传文件=node:sqlite 本地全量(同步 PRAGMA + 建表);
 * 传驱动=只接 drizzle(内存/替代驱动自管 PRAGMA/迁移,如 DO storage.sql)。
 * node:sqlite 的 DatabaseSync 结构即 SqliteDriver(exec/prepare/setReturnArrays 同步面)。
 */
export function openDb(source: string | SqliteDriver, opts: { readOnly?: boolean } = {}): Db {
  if (typeof source !== "string") return drizzleFrom(source);
  const raw = new DatabaseSync(source, opts.readOnly ? { readOnly: true } : {});
  const db = drizzleFrom(raw);
  if (opts.readOnly) {
    raw.exec("PRAGMA busy_timeout=5000;"); // ⚠ 不可移植点
    return db;
  }
  raw.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;"); // ⚠ 不可移植点
  migrate(db);
  return db;
}
