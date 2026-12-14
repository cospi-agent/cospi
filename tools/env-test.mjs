// env KV 验收:设→即时生效(env:KEY 可解析)、列表只回残影(不泄明文)、启动注入、删。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, resolveSecrets } from "../packages/core/src/index.ts";

const stateDir = mkdtempSync(join(tmpdir(), "cospi-env-"));
const engine = new Engine(stateDir);
const secret = "sk-secret-abcdef1234";

// ① 设→残影(不回明文)+ 即时生效
const r = engine.envSet("COSPI_TEST_TOKEN", secret);
assert.ok(r.hint.startsWith("••••"), `残影前缀:${r.hint}`);
assert.ok(!r.hint.includes(secret), `残影不得含明文:${r.hint}`);
assert.ok(r.hint.includes(secret.slice(-4)) && r.hint.includes(`${secret.length}字`), `残影含尾4+长度:${r.hint}`);

// ② 列表只回 key/hint/时间,任何出口不泄明文
const list = engine.envList();
const row = list.find((x) => x.key === "COSPI_TEST_TOKEN");
assert.ok(row, "列表含该 key");
assert.ok(!JSON.stringify(list).includes(secret), "列表不含明文");
assert.deepEqual(Object.keys(row).sort(), ["hint", "key", "updated_ts"], "行只有 key/hint/updated_ts");

// ③ 即时生效:env:KEY 解析链可见(secrets.ts fail-closed 语义不变)
assert.equal(resolveSecrets("env:COSPI_TEST_TOKEN"), secret);
assert.throws(() => resolveSecrets("env:COSPI_NOT_SET"), /环境变量未设置/, "缺失仍 fail-closed");

// ④ 启动注入(store 权威)
delete process.env.COSPI_TEST_TOKEN;
assert.equal(engine.envApply(), 1);
assert.equal(process.env.COSPI_TEST_TOKEN, secret, "envApply 注入 process.env");

// ⑤ 删:库与运行环境同步清
engine.envDelete("COSPI_TEST_TOKEN");
assert.equal(process.env.COSPI_TEST_TOKEN, undefined);
assert.equal(engine.envList().length, 0);

engine.db.$client.close();
rmSync(stateDir, { recursive: true, force: true });
console.log("env-test: OK");
