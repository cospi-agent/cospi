// 资产系统验收:roundtrip、key 穿越拒绝、expires 优先、sweep 归档(冷存可读)→删除。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SWEEP, LocalAssetStore, archivePage, putFile } from "../packages/core/src/index.ts";

const root = mkdtempSync(join(tmpdir(), "cospi-assets-"));
const store = new LocalAssetStore(root);

// put/get/head roundtrip
const m = store.put("tickets/tkt_a/report.json", '{"ok":true}', { contentType: "application/json", ticket: "tkt_a" });
assert.equal(m.key, "tickets/tkt_a/report.json");
assert.equal(store.head(m.key)?.size, m.size);
const got = store.get(m.key);
assert.equal(got?.data.toString("utf8"), '{"ok":true}');
assert.equal(got?.meta.content_type, "application/json");
assert.equal(got?.meta.ticket, "tkt_a");

// 网页归档
archivePage(store, "pages/doc.html", "<html>hi</html>", { ticket: "tkt_a" });
assert.equal(store.head("pages/doc.html")?.content_type, "text/html; charset=utf-8");

// 临时产出文件捕获
const f = join(root, "tmp.bin");
writeFileSync(f, "abc");
assert.equal(putFile(store, "out/tmp.bin", f, { ticket: "tkt_a" }).size, 3);

// key 穿越/绝对路径/空一律拒绝(S3 key 语义,不是文件系统口子)
for (const bad of ["../x", "/etc/passwd", "a/../../b", "", "a\\b"]) {
  assert.throws(() => store.put(bad, "x"), /非法/, `key 应拒绝: ${bad}`);
}

// list 前缀
assert.equal(store.list("tickets/").length, 1);
assert.equal(store.list().length, 3);

// expires_ts 过期即删(优先于归档)
store.put("tmp/expiring", "x", { expiresTs: new Date(Date.now() - 1000).toISOString() });
let r = store.sweep(DEFAULT_SWEEP);
assert.equal(r.deleted, 1);
assert.equal(store.head("tmp/expiring"), null);

// 归档档:冷存仍可 get;删除档:超 deleteAfter 彻底删
mkdirSync(join(root, "meta", "cold"), { recursive: true });
store.put("cold/old", "old-data", {});
const old = new Date(Date.now() - 40 * 86_400_000).toISOString();
writeFileSync(join(root, "meta/cold/old.json"), JSON.stringify({ ...store.head("cold/old"), created_ts: old }));
r = store.sweep({ archiveAfterDays: 30, deleteAfterDays: 90 });
assert.equal(r.archived, 1);
assert.equal(store.head("cold/old")?.archived, true);
assert.equal(store.get("cold/old")?.data.toString("utf8"), "old-data");

const older = new Date(Date.now() - 100 * 86_400_000).toISOString();
writeFileSync(join(root, "meta/cold/old.json"), JSON.stringify({ ...store.head("cold/old"), created_ts: older }));
r = store.sweep({ archiveAfterDays: 30, deleteAfterDays: 90 });
assert.equal(r.deleted, 1);
assert.equal(store.head("cold/old"), null);

rmSync(root, { recursive: true, force: true });
console.log("assets-test: OK");
