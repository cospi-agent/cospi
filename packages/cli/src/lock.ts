// issue#26 单写者:独占写锁——daemon 全程持有;离线直写必须先取锁。「网络失败」绝不等于「没有其他写者」。
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { dirname } from "node:path";

export class WriteLock {
  private readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  /** 取锁:持有者已死=接管陈旧锁;持有者活着=抛错(fail-closed,绝不并写)。返回释放函数(幂等)。 */
  acquire(): () => void {
    // 锁文件的父目录可以不存在(还原到一个还没生成的 state 目录=合法离线写),
    // 但缺目录不等于「有别的写者」:先补出来,否则 ENOENT 会被当成取锁失败。
    if (!existsSync(dirname(this.path))) mkdirSync(dirname(this.path), { recursive: true });
    for (;;) {
      try {
        const fd = openSync(this.path, "wx");
        writeSync(fd, String(process.pid));
        closeSync(fd);
        let released = false;
        return () => {
          if (!released) {
            released = true;
            rmSync(this.path, { force: true });
          }
        };
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        let holder = 0;
        try {
          holder = Number(readFileSync(this.path, "utf8").trim());
        } catch {
          holder = 0;
        }
        let holderAlive = false;
        if (holder) {
          try {
            process.kill(holder, 0);
            holderAlive = true;
          } catch (err) {
            holderAlive = (err as NodeJS.ErrnoException).code === "EPERM"; // 别的用户:进程在其,只是不许探
          }
        }
        if (holderAlive) {
          throw new Error(`写锁被占(pid ${holder}):daemon 在跑时写走 HTTP 命令面;真离线写才允许直写`);
        }
        rmSync(this.path, { force: true }); // 陈旧锁:持有者已死,接管
      }
    }
  }
}

/** 离线直写包一层:取锁→写→放锁;fn 抛错原样冒(锁必放)。 */
export function withWriteLock<T>(lockPath: string, fn: () => T): T {
  const release = new WriteLock(lockPath).acquire();
  try {
    return fn();
  } finally {
    release();
  }
}
