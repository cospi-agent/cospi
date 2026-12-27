// issue#81 验收:host 优先级解析(flag>配置>env>默认)/非环回无 token 拒启(fail-closed)/探针与展示地址跟随。
import assert from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apiHostAt, apiHostOf, apiUrlHost, assertExposureAllowed, isLoopback, readListenHostAt, resolveListenHost } from "../packages/cli/src/listen.ts";

let fails = 0;
const ok = (c, m) => { console.log(`${c ? "ok  " : "FAIL"} ${m}`); if (!c) fails++; };

// ① 优先级:flag > 配置 > env > 默认(默认零破坏=127.0.0.1)
{
  assert.strictEqual(resolveListenHost({ flag: "0.0.0.0", config: "10.0.0.1", env: "10.0.0.2" }), "0.0.0.0", "flag 最高");
  assert.strictEqual(resolveListenHost({ config: "10.0.0.1", env: "10.0.0.2" }), "10.0.0.1", "配置次之");
  assert.strictEqual(resolveListenHost({ env: "10.0.0.2" }), "10.0.0.2", "env 再次");
  assert.strictEqual(resolveListenHost({}), "127.0.0.1", "缺省环回(默认零破坏)");
  ok(true, "host 优先级:flag > gw.json > COSPI_HOST > 127.0.0.1");
}

// ② 环回判定:0.0.0.0/:: 是暴露面不是环回
{
  ok(isLoopback("127.0.0.1") && isLoopback("localhost") && isLoopback("::1"), "环回三态识别");
  ok(!isLoopback("0.0.0.0") && !isLoopback("::") && !isLoopback("192.168.1.5"), "0.0.0.0/::/网卡 IP=暴露面");
}

// ③ fail-closed:非环回无 token 票面=拒启(可行动报错);有票/有 COSPI_TOKEN/环回=放行
{
  assert.throws(() => assertExposureAllowed("0.0.0.0", { envToken: false, principals: 0 }), /token|暴露/, "非环回零凭据拒启");
  assert.doesNotThrow(() => assertExposureAllowed("0.0.0.0", { envToken: true, principals: 0 }), "COSPI_TOKEN 在场放行");
  assert.doesNotThrow(() => assertExposureAllowed("0.0.0.0", { envToken: false, principals: 2 }), "principals 票面在场放行");
  assert.doesNotThrow(() => assertExposureAllowed("127.0.0.1", { envToken: false, principals: 0 }), "环回零凭据照旧(默认零破坏)");
  ok(true, "非环回必配 token fail-closed(拒启+可行动报错)");
}

// ④ 内部消费/探针地址跟随:0.0.0.0/:: 内部走环回;绑具体地址用之;IPv6 加括号
{
  assert.strictEqual(apiHostOf("0.0.0.0"), "127.0.0.1", "0.0.0.0 → 内部环回");
  assert.strictEqual(apiHostOf("10.0.0.1"), "10.0.0.1", "绑具体 IP → 用之");
  assert.strictEqual(apiUrlHost("::1"), "[::1]", "IPv6 URL 加括号");
  assert.strictEqual(apiUrlHost("0.0.0.0"), "127.0.0.1", "探针跟随且不写死环回以外");
  ok(true, "内部消费/探针地址跟随 bind(0.0.0.0 落环回,IPv6 括号)");
}

// ⑤ 实例级监听面读取(gw.json host > COSPI_HOST > 环回):daemon 启动与 CLI 自调/探针共用同一条解析
{
  const home = mkdtempSync(join(tmpdir(), "cospi-listen-"));
  const gw = (host) => writeFileSync(join(home, "gw.json"), JSON.stringify(host === undefined ? { port: 3470 } : { port: 3470, host }));
  gw("192.168.3.105");
  assert.strictEqual(readListenHostAt(home), "192.168.3.105", "gw.json host 优先于 env");
  assert.strictEqual(apiHostAt(home), "192.168.3.105", "绑单网卡口 → 探针走该口(环回侧没有 listener)");
  gw("0.0.0.0");
  assert.strictEqual(apiHostAt(home), "127.0.0.1", "0.0.0.0 → 内部落环回");
  assert.strictEqual(apiHostAt(home, "10.0.0.2"), "127.0.0.1", "配置压过 env");
  rmSync(join(home, "gw.json"));
  assert.strictEqual(apiHostAt(home, "10.0.0.2"), "10.0.0.2", "无 gw.json 才轮到 env");
  assert.strictEqual(apiHostAt(home), "127.0.0.1", "无 gw.json 无 env = 默认环回(默认零破坏)");
  assert.strictEqual(apiHostAt(home, ""), "127.0.0.1", "空 COSPI_HOST 不算配置");
  rmSync(home, { recursive: true, force: true });
  ok(true, "实例级监听面读取:gw.json > env > 环回(探针/自调不再写死 127.0.0.1)");
}

if (fails) { console.error(`host-config-test: ${fails} 项失败`); process.exit(1); }
console.log("host-config-test: 全链 ok");
