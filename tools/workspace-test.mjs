// issue#12 验收:归属过滤负向 / 存储分层 / curate 全链 / _shared 审批 / 导出。
import assert from "node:assert";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../packages/core/src/sqlite-node.ts";
import { ensureRuntime, PathGuard } from "../packages/core/src/index.ts";
import { WikiIndex } from "../packages/core/src/wiki.ts";
import { WorkspaceStore } from "../packages/core/src/workspace.ts";

const root = mkdtempSync(join(tmpdir(), "cospi-ws-"));
const home = join(root, "home");
const guard = new PathGuard({ home });
ensureRuntime(guard);
const db = openDb(join(root, "ws.db"));
const wiki = new WikiIndex(db, join(home, "wiki"));
const commits = [];
const store = new WorkspaceStore(db, { wiki, guard, commitAssets: (m) => commits.push(m) });

// ① 归属过滤负向:无 person_id 拒写;A 的 query 看不到 B 的条目
assert.throws(() => store.putMemory("", "/memory/x", "v"), /person_id/, "无 person_id 拒写");
assert.throws(() => store.putMemory(undefined, "/memory/x", "v"), /person_id/, "undefined person 拒写");
store.putMemory("alice", "/memory/prefs/ui", "alice喜欢深色主题 alpha-secret");
store.putMemory("bob", "/memory/prefs/ui", "bob 喜欢浅色主题 beta-secret");
assert.ok(store.search("alpha-secret", { person: "alice" }).some((h) => h.source === "memory"), "A 命中自己");
assert.equal(store.search("beta-secret", { person: "alice" }).length, 0, "A 看不到 B 的条目");
assert.equal(store.search("alpha-secret", { person: "bob" }).length, 0, "B 看不到 A 的条目");
assert.ok(store.search("beta-secret", { person: "bob" }).some((h) => h.person === "bob"), "B 命中自己");
console.log("① 归属过滤负向(无 person 拒写 / A 不见 B)✓");

// ② 存储分层:memory 写库、knowledge 写文件;一次 search 双源命中并标 source
const mem = store.putMemory("alice", "/memory/notes/needle", "needle-xyz 在 memory 侧");
assert.equal(mem.rev, 1, "rev 起步");
assert.equal(mem.content_hash.length, 64, "内容哈希");
assert.ok(store.getMemory("alice", "/memory/notes/needle"), "memory 可取回");
const mem2 = store.putMemory("alice", "/memory/notes/needle", "needle-xyz 改写");
assert.equal(mem2.rev, 2, "改写 rev 递增");
const fpath = store.putKnowledge("alice", "notes/needle.md", "needle-xyz 在 knowledge 侧");
assert.ok(existsSync(fpath), "knowledge 落文件");
assert.ok(readFileSync(fpath, "utf8").includes("needle-xyz"), "文件内容正确");
assert.ok(commits.length >= 1, "写后 commit(版本=CAS)");
const both = store.search("needle-xyz", { person: "alice" });
const sources = new Set(both.map((h) => h.source));
assert.ok(sources.has("memory"), `双源之一 memory:${[...sources]}`);
assert.ok(sources.size >= 2, `一次 search 命中双源并标 source:${[...sources]}`);
assert.ok(store.search("needle-xyz", { person: "bob" }).every((h) => h.person !== "alice"), "B 不可见 A 的 knowledge(acl 收口)");
console.log("② 存储分层(memory 库 / knowledge 文件 / 双源检索 / acl)✓");

// ③ curate 全链:pending → 批准 → 落地;拒绝 → 不落地
const pid = store.curate("alice", { kind: "memory", path: "/memory/curated", content: "审批后才落地 curated-value" });
assert.equal(store.pending().length, 1, "pending 在列");
assert.equal(store.getMemory("alice", "/memory/curated"), undefined, "pending 期间不落地");
assert.ok(store.review(pid, "approve", "reviewer"), "批准");
assert.ok(store.getMemory("alice", "/memory/curated"), "批准后落地");
assert.equal(store.pending().length, 0, "队列清空");
const rid = store.curate("alice", { kind: "memory", path: "/memory/rejected", content: "nope" });
assert.ok(store.review(rid, "reject", "reviewer"), "拒绝");
assert.equal(store.getMemory("alice", "/memory/rejected"), undefined, "拒绝不落地");
assert.equal(store.review(rid, "approve", "reviewer"), false, "已决不可再审");
console.log("③ curate 全链(approve 落地 / reject 不落地 / 不可复审)✓");

// ④ _shared/ 写入需审批:直写被拒;curate→批准后落地且共享可见
assert.throws(() => store.putKnowledge("alice", "_shared/announce.md", "hi"), /审批/, "_shared 直写被拒");
assert.throws(() => store.putMemory("_shared", "/memory/global", "hi"), /审批/, "_shared memory 直写同拒");
const sid = store.curate("alice", { kind: "knowledge", path: "_shared/announce.md", content: "全员公告 shared-note-content" });
assert.ok(store.review(sid, "approve", "reviewer"), "_shared 批准");
assert.ok(existsSync(join(home, "workspaces", "_shared", "announce.md")), "_shared 文件落位");
assert.ok(store.search("shared-note-content", { person: "bob" }).some((h) => h.path.includes("_shared")), "共享条目对他人可见");
console.log("④ _shared 需审批(直写拒 / 批准落地 / 共享可见)✓");

// ⑤ 生命周期:工作区可导出
const exp = store.exportWorkspace("alice");
assert.ok(exp.files.some((f) => f.path === "notes/needle.md"), "导出含 knowledge 文件");
assert.ok(exp.memory.some((m) => m.path === "/memory/prefs/ui"), "导出含 memory 条目");
console.log("⑤ 工作区导出 ✓");

db.$client.close();
rmSync(root, { recursive: true, force: true });
console.log("workspace-test: OK");
