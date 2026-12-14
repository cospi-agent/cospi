// M18 数据源验收(§45 / 设计单 05):外部源落同一索引(source+acl 两维)、检索统一 wiki_search
// (source 过滤不按源分裂)、MCP client 复用现成 server、增量游标、删除与权限变更感知、
// identity 映射归中心未映射 fail-closed。纯进程内 + 假 MCP server(stdio)。CI 常跑。
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../packages/core/src/engine.ts";
import { ExtensionHost, ExtHttpRegistry } from "../packages/ext/src/index.ts";

let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "ok  " : "FAIL"} ${m}`);
  if (!c) fails++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const root = mkdtempSync(join(tmpdir(), "knowledge-"));

// 假 MCP server:按 cursor 从载荷表应答(一行一条 JSON-RPC)
const fakeMcp = join(root, "fake-mcp.mjs");
writeFileSync(
  fakeMcp,
  `import { readFileSync } from "node:fs";
const table = JSON.parse(readFileSync(process.argv[2], "utf8"));
let buf = "";
process.stdin.on("data", (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { capabilities: {} } }) + "\\n");
    } else if (msg.method === "tools/call") {
      const cursor = msg.params.arguments?.cursor ?? "";
      const payload = table[cursor] ?? table[""];
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify(payload) }] } }) + "\\n");
    }
  }
});
`,
);

// ---- A) WikiIndex 外部行:同索引两维,不被磁盘清扫误删 ----
const stateA = join(root, "stateA");
const eA = new Engine(stateA);
eA.wiki.upsertPage({ repo: "feishu", path: "doc1", title: "外部文档", body: "zeta 外部正文\n第二行", source: "feishu", acl: "public" });
eA.wiki.sync();
eA.wiki.sync(); // 两次清扫:外部行必须存活
ok(eA.wiki.search("zeta", {}).length === 1, "外部行入同一索引且磁盘清扫不误删");
ok(eA.wiki.search("zeta", { source: "deepwiki" }).length === 0 && eA.wiki.search("zeta", { source: "feishu" }).length === 1, "source 过滤(不按源分裂工具面)");
const pg = eA.wiki.page("feishu", "doc1");
ok(pg?.content.includes("zeta 外部正文") && pg?.title === "外部文档", "page() 外部行走 wiki_doc 回退");
ok(eA.wiki.tree({ all: true })[0].pages[0].source === "feishu", "tree 带 source 标注");
eA.wiki.removePage("feishu", "doc1");
ok(eA.wiki.search("zeta", {}).length === 0 && eA.db.$client.prepare("SELECT COUNT(*) c FROM wiki_acl WHERE repo='feishu' AND path='doc1'").get().c === 0, "removePage 删行连带 ACL");
ok(eA.wiki.syncCursor("feishu") === null, "游标初始为空");
eA.wiki.setSyncCursor("feishu", "c0");
ok(eA.wiki.syncCursor("feishu") === "c0", "游标读写");
eA.db.$client.close();

// ---- B) knowledge-sync 插件:MCP 复用 + acl 映射 + 增量 ----
const stateB = join(root, "stateB");
const engine = new Engine(stateB);
// identity 映射(归中心):alice 已认领,bob/ghost 未映射
const now = new Date().toISOString();
engine.db.$client.prepare("INSERT INTO person(id,display,role,created_ts) VALUES('alice','Alice','user',?)").run(now);
engine.db.$client.prepare("INSERT INTO identity(provider,external_id,person_id,claimed_ts) VALUES('feishu','ou_alice','alice',?)").run(now);

const payloadFile = join(root, "payload.json");
writeFileSync(
  payloadFile,
  JSON.stringify({
    "": {
      docs: [
        { id: "doc1", title: "飞书周会纪要", body: "zeta 部署流程文档内容", readers: [{ provider: "feishu", external_id: "ou_alice" }] },
        { id: "doc2", title: "公开设计稿", body: "zeta 设计说明", public: true },
        { id: "doc3", title: "私有笔记", body: "zeta 私有笔记", readers: [{ provider: "feishu", external_id: "ou_bob" }, { provider: "feishu", external_id: "ou_ghost" }] },
      ],
      next_cursor: "c1",
    },
  }),
);

const entries = [
  {
    module: join(process.cwd(), "extensions/knowledge-sync.ts"),
    name: "knowledge-sync",
    enabled: true,
    permissions: ["knowledge", "cron"],
    config: { interval_s: 999999, sources: [{ name: "feishu", command: process.execPath, args: [fakeMcp, payloadFile], tool: "sync" }] },
  },
];
writeFileSync(join(stateB, "extensions.json"), JSON.stringify(entries));
const httpReg = new ExtHttpRegistry();
const host = ExtensionHost.fromConfig({ stateDir: stateB, engine, http: httpReg });
await host.start();
await sleep(400);

const s = (opts) => engine.wiki.search("zeta", opts);
ok(s({ all: true }).length === 3, "同步 3 篇入库");
ok(s({ all: true }).every((h) => h.source === "feishu"), "hit 带 source 标注");
ok(s({ person: "alice" }).map((h) => h.path).sort().join() === "doc1,doc2", "alice=映射读者:见自己的+public");
ok(s({ person: "bob" }).map((h) => h.path).join() === "doc2", "bob=未映射:只见 public(负向核心)");
ok(s({ person: "alice", source: "feishu" }).length === 2 && s({ person: "alice", source: "deepwiki" }).length === 0, "source 过滤与 acl 组合");
ok(engine.wiki.syncCursor("feishu") === "c1", "首轮游标推进");
// 权限变更=源重发该文档,每次同步重写 acl;删除=delta 报 deleted
writeFileSync(
  payloadFile,
  JSON.stringify({
    c1: {
      docs: [{ id: "doc1", title: "飞书周会纪要", body: "zeta 部署流程 v2 更新版", readers: [] }],
      deleted: ["doc2"],
      next_cursor: "c2",
    },
  }),
);
host.stop();
const host2 = ExtensionHost.fromConfig({ stateDir: stateB, engine, http: httpReg });
await host2.start();
await sleep(400);

ok(engine.wiki.page("feishu", "doc1")?.content.includes("v2"), "增量:文档更新覆盖");
ok(s({ all: true }).length === 2 && s({ all: true }).every((h) => h.path !== "doc2"), "delta 删除生效");
ok(s({ person: "alice" }).length === 0 && s({ all: true }).some((h) => h.path === "doc1"), "权限变更感知:读者清空后 alice 不可见(admin 仍可见)");
ok(engine.wiki.syncCursor("feishu") === "c2", "二轮游标推进");
// 删除幂等 + 未映射身份不 fail-open
engine.wiki.removePage("feishu", "doc2");
ok(!existsSync(join(stateB, "wiki", "feishu", "doc2")), "外部行无文件(不落盘,索引即接口)");
host2.stop();
engine.db.$client.close();
rmSync(root, { recursive: true, force: true });

if (fails) {
  console.log(`\n${fails} FAILURES`);
  process.exit(1);
}
console.log("\nknowledge-test: all green");
