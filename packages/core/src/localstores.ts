// issue#76 本地实现面(版本存储 / 内容 provider 的本地形态):目录实现与 Git 对象库实现。
// Git 只是内容 provider 之一(开发域工具),不进任何运行时语义——目标环境全程零 git 进程;
// 本地资产仓直接当内容源(git cat-file 按摘要取),零迁移。
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { contentDigest, verifyContent, type AssetVersionManifest, type ContentProvider, type VersionStore } from "./stores.ts";

/** 本地目录实现:blobs/<digest> + manifests/<digest>.json,内容寻址(同 digest 恒同内容)。 */
export class DirVersionStore implements VersionStore, ContentProvider {
  private readonly root: string;
  constructor(root: string) {
    this.root = root;
  }

  verify(digest: string, content: Uint8Array | string): boolean {
    return verifyContent(digest, content);
  }

  /** ContentProvider 形:getBlob 即按摘要取。 */
  fetch(digest: string): Uint8Array | null {
    return this.getBlob(digest);
  }

  putBlob(content: Uint8Array | string): string {
    const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
    const digest = contentDigest(bytes);
    mkdirSync(join(this.root, "blobs"), { recursive: true });
    writeFileSync(join(this.root, "blobs", digest), bytes);
    return digest;
  }

  getBlob(digest: string): Uint8Array | null {
    const p = join(this.root, "blobs", digest);
    return existsSync(p) ? readFileSync(p) : null;
  }

  putManifest(m: Omit<AssetVersionManifest, "digest">): string {
    const entries = [...m.entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const digest = contentDigest(JSON.stringify({ parent: m.parent ?? null, author: m.author, reason: m.reason, entries, diff: m.diff ?? null }));
    mkdirSync(join(this.root, "manifests"), { recursive: true });
    writeFileSync(join(this.root, "manifests", `${digest}.json`), JSON.stringify({ ...m, entries, digest }, null, 2));
    writeFileSync(join(this.root, "HEAD"), digest);
    return digest;
  }

  getManifest(digest: string): AssetVersionManifest | null {
    const p = join(this.root, "manifests", `${digest}.json`);
    return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as AssetVersionManifest) : null;
  }

  latest(): string | null {
    const p = join(this.root, "HEAD");
    return existsSync(p) ? readFileSync(p, "utf8").trim() || null : null;
  }
}

/** Git 对象库 provider:fetch(digest) → verify(hash) 两步协议的 Git 实现(cat-file blob <digest>)。
 *  digest=blob id(Git 命名空间);零迁移=本地资产仓直接当内容源,不需要把历史搬进新存储。 */
export class GitObjectProvider implements ContentProvider {
  private readonly repo: string;
  constructor(repo: string) {
    this.repo = repo;
  }

  fetch(digest: string): Uint8Array | null {
    try {
      return execFileSync("git", ["-C", this.repo, "cat-file", "blob", digest], { maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      return null;
    }
  }

  verify(digest: string, content: Uint8Array | string): boolean {
    try {
      // stdin 必须保留(input 走它);只静音 stderr。
      return execFileSync("git", ["hash-object", "--stdin"], { input: content, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] }).trim() === digest;
    } catch {
      return false;
    }
  }
}

/** 统一取用协议:fetch(digest) → verify(hash) → materialize(write)——provider 自验 hash 命名空间,落位归调用侧。 */
export function materialize(provider: ContentProvider, digest: string, write: (content: Uint8Array) => void): boolean {
  const content = provider.fetch(digest);
  if (content === null || !provider.verify(digest, content)) return false;
  write(content);
  return true;
}
