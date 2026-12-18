// issue#127 输出契约①验收(OutputDoc/Zod 单一真源 + 内置报表类 spec + format 注册表):
//   ① 合法/非法 OutputDoc:缺块字段 / 未知 block type / version !== 1 / 重复块 id / Table 列数不符;
//   ② z.toJSONSchema() 导出含 .describe() 描述;内置 report/approval/brief 三 spec 在位且 description 非空;
//   ③ G5 按需工具:output_format.list 只给 id+简介,get 给 description+JSON Schema;按票渠道过滤(2 渠道夹具各一断言);
//      真 workerPrompt(...) 反向断言:不含 JSON Schema(注入回去必红)+ 含极简指引(#134);
//   ④ format 注册表:插件命名空间 <plugin>:<id>、重复注册拒、坏 schema/空 description 装载期拒(插件装载失败)、
//      越权(无 report 域)拒、宿主关停/重载注销;工程偏好 config/output.json 通配 "*" 与 fail-closed。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  z,
  EventBus,
  Engine,
  PURE_HOST,
  openDb,
  OutputDocSchema,
  ReportDocSchema,
  ApprovalDocSchema,
  BriefDocSchema,
  OutputDeltaSchema,
  OutputFrameSchema,
  BUILTIN_OUTPUT_FORMATS,
  formatRegistry,
  qualifyFormatId,
  outputFormatList,
  outputFormatGet,
  listFormatsForChannel,
  getFormatForChannel,
  renderOutputFormatsJson,
  renderOutputFormatsMd,
  OutputDocToText,
  parseOutputConfig,
  resolveChannelOutput,
  formatsForCapabilities,
  channelSupportsFormat,
} from "../packages/core/src/index.ts";
import { PluginHost, StaticPluginLoader, detectCoreVersion } from "../packages/plugin/src/index.ts";
import { workerPrompt } from "../packages/cli/src/workerPrompt.ts";

let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "ok  " : "FAIL"} ${m}`);
  if (!c) fails++;
};
const throws = (fn, re, msg) => {
  try {
    fn();
    ok(false, `${msg}(期望抛错,实际未抛)`);
  } catch (e) {
    ok(re.test(String(e?.message ?? e)), `${msg}(实录:${String(e?.message ?? e).slice(0, 80)})`);
  }
};

const allBlocksDoc = () => ({
  version: 1,
  format: "report",
  docId: "doc_1",
  sessionKey: "ticket:1",
  final: true,
  blocks: [
    { type: "Text", id: "t1", text: "正文", tone: "plain" },
    { type: "Table", id: "tb1", columns: ["列A", "列B"], rows: [["1", "2"]], caption: "表" },
    { type: "KeyValue", id: "kv1", title: "键值", items: [{ key: "k", label: "键", value: "值" }] },
    { type: "ToolTrace", id: "tt1", entries: [{ tool: "read", ok: true, durationMs: 12 }, { tool: "run", ok: false, durationMs: null }] },
    { type: "FourLine", id: "fl1", lines: { blocker: "卡点", tried: "已尝试", suggested: "推荐动作", need: "唯一输入" } },
    { type: "Approval", id: "ap1", title: "待批", text: "请批准", actions: [{ actionId: "ok", label: "批准", style: "primary", payload: { k: "v" } }] },
    { type: "Form", id: "fm1", title: "填表", fields: [{ name: "n", label: "名字", kind: "text", required: true }], submitLabel: "交" },
    { type: "Divider", id: "dv1" },
  ],
});

// ① 合法/非法 OutputDoc
{
  const good = allBlocksDoc();
  assert.ok(OutputDocSchema.safeParse(good).success, "全块词表 OutputDoc 合法");
  ok(OutputDocSchema.safeParse(good).success, "合法 OutputDoc(八种公共块)过 Zod");

  const badField = allBlocksDoc();
  delete badField.blocks[0].text;
  ok(!OutputDocSchema.safeParse(badField).success, "非法:缺块字段(Text 缺 text)被拒");

  const unknownType = allBlocksDoc();
  unknownType.blocks.push({ type: "Chart", id: "c1", series: [] });
  ok(!OutputDocSchema.safeParse(unknownType).success, "非法:未知 block type(Chart)被拒");

  const badVersion = allBlocksDoc();
  badVersion.version = 2;
  ok(!OutputDocSchema.safeParse(badVersion).success, "非法:version !== 1 被拒");

  const noFormat = allBlocksDoc();
  noFormat.format = "";
  ok(!OutputDocSchema.safeParse(noFormat).success, "非法:format 为空被拒");

  const badFormat = allBlocksDoc();
  badFormat.format = "Report 空格";
  ok(!OutputDocSchema.safeParse(badFormat).success, "非法:format id 形态不合法被拒");

  const dupId = allBlocksDoc();
  dupId.blocks[1].id = "t1";
  ok(!OutputDocSchema.safeParse(dupId).success, "非法:块 id 重复被拒(delta 定位键必须唯一)");

  const badTable = allBlocksDoc();
  badTable.blocks[1].rows = [["只有一列"]];
  ok(!OutputDocSchema.safeParse(badTable).success, "非法:Table 行列数≠列头数被拒");

  const badBlockFieldType = allBlocksDoc();
  badBlockFieldType.blocks[0].text = 42;
  ok(!OutputDocSchema.safeParse(badBlockFieldType).success, "非法:块字段类型错(number 当 text)被拒");

  ok(ReportDocSchema.safeParse({ ...good, blocks: good.blocks.filter((b) => !["Approval", "Form"].includes(b.type)) }).success, "report spec:允许 Text/Table/KeyValue/ToolTrace/FourLine/Divider");
  ok(!ReportDocSchema.safeParse(good).success, "report spec:含 Approval/Form 被拒");
  ok(ApprovalDocSchema.safeParse({ version: 1, format: "approval", blocks: [{ type: "Approval", id: "a", text: "批", actions: [{ actionId: "y", label: "准" }] }] }).success, "approval spec:Approval 块合法");
  ok(!ApprovalDocSchema.safeParse({ version: 1, format: "report", blocks: [] }).success, "approval spec:format 身份必须为 approval");
  ok(BriefDocSchema.safeParse({ version: 1, format: "brief", blocks: [{ type: "FourLine", id: "f", lines: { blocker: "b", tried: "t", suggested: "s", need: "n" } }] }).success, "brief spec:FourLine 合法");

  ok(OutputDeltaSchema.safeParse({ op: "appendText", blockId: "t1", text: "x" }).success, "OutputDelta:appendText 合法");
  ok(OutputDeltaSchema.safeParse({ op: "upsertBlock", block: { type: "Divider", id: "d" } }).success, "OutputDelta:upsertBlock 合法");
  ok(OutputDeltaSchema.safeParse({ op: "removeBlock", blockId: "t1" }).success, "OutputDelta:removeBlock 合法");
  ok(!OutputDeltaSchema.safeParse({ op: "appendText", blockId: "t1" }).success, "OutputDelta:appendText 缺 text 被拒");
  ok(!OutputDeltaSchema.safeParse({ op: "setIntent", blockId: "t1" }).success, "OutputDelta:未知 op(意图型)被拒");

  ok(OutputFrameSchema.safeParse({ t: "start", seq: 0 }).success, "OutputFrame:start(seq 0) 合法");
  ok(!OutputFrameSchema.safeParse({ t: "start", seq: 1 }).success, "OutputFrame:start seq 必须为 0");
  ok(OutputFrameSchema.safeParse({ t: "final", seq: 6, doc: good }).success, "OutputFrame:final 合法");
  ok(!OutputFrameSchema.safeParse({ t: "delta", seq: 1.5, delta: { op: "removeBlock", blockId: "x" } }).success, "OutputFrame:seq 非整数被拒");
  ok(!OutputFrameSchema.safeParse({ t: "delta", seq: -1, delta: { op: "removeBlock", blockId: "x" } }).success, "OutputFrame:seq 负数被拒");
  ok(!OutputFrameSchema.safeParse({ t: "final", seq: 2 }).success, "OutputFrame:final 缺全量 doc 被拒");
  ok(!OutputFrameSchema.safeParse({ t: "chunk", seq: 2 }).success, "OutputFrame:未知帧类型被拒");
  console.log("① OutputDoc/Delta/Frame Zod 校验: OK");
}

// ② z.toJSONSchema() 含 .describe() 描述;内置三 spec 在位
{
  const reg = formatRegistry();
  ok(BUILTIN_OUTPUT_FORMATS.length === 3, "内置报表类 spec 恰 3 个");
  for (const id of ["report", "approval", "brief"]) ok(reg.has(id) && reg.get(id).builtin === true, `内置 spec 在位:${id}`);
  const descs = { report: "报表", approval: "审批", brief: "简报" };
  for (const [id, kw] of Object.entries(descs)) {
    const spec = reg.get(id);
    ok(typeof spec.description === "string" && spec.description.length > 8 && spec.description.includes(kw), `${id} description 非空且含关键词「${kw}」`);
    const json = z.toJSONSchema(spec.schema);
    ok(json.type === "object" && typeof json.description === "string" && json.description.includes(kw), `${id} toJSONSchema 含根 description`);
    const txt = JSON.stringify(json);
    ok(txt.includes('"description"') && txt.includes("块 id") && txt.includes("协议版本"), `${id} toJSONSchema 字段级 .describe() 在位`);
  }
  const docJson = z.toJSONSchema(OutputDocSchema);
  const txt = JSON.stringify(docJson);
  for (const probe of ["输出协议版本", "format 全名", "块 id", "输出块(公共块词表)", "文本块(Text)", "表格块(Table)", "键值块(KeyValue)", "工具轨迹块(ToolTrace)", "四行块(FourLine)", "审批块(Approval)", "表单块(Form)", "分隔线块(Divider)"]) {
    ok(txt.includes(probe), `OutputDoc JSON Schema 含描述「${probe}」`);
  }
  ok(Array.isArray(docJson.properties.blocks.items.oneOf) && docJson.properties.blocks.items.oneOf.length === 8, "OutputDoc JSON Schema:八种块 oneOf 齐全");
  const deltaTxt = JSON.stringify(z.toJSONSchema(OutputDeltaSchema));
  ok(deltaTxt.includes("appendText") && deltaTxt.includes("upsertBlock") && deltaTxt.includes("removeBlock") && deltaTxt.includes("可执行增量指令"), "OutputDelta JSON Schema 三种指令 + 描述");
  const frameTxt = JSON.stringify(z.toJSONSchema(OutputFrameSchema));
  ok(["start", "update", "delta", "final", "error"].every((t) => frameTxt.includes(`"const":"${t}"`)), "OutputFrame JSON Schema 五种帧齐全");
  console.log("② z.toJSONSchema 描述与内置 spec: OK");
}

// ③ G5:按需工具 list/get;prompt 里不塞 schema
{
  const list = outputFormatList();
  ok(list.length === 3 && list.every((f) => f.id && f.description && f.builtin === true), "output_format.list:3 个内置 format(id+简介)");
  ok(list.every((f) => !("schema" in f)), "output_format.list 不带 schema(省上下文)");

  // issue#134:两渠道两 format 夹具(chat-a 只准 brief;chat-b 准 report/approval),各一断言。过滤 = 渠道偏好(精确覆盖 "*" 通配)→ 能力位 ∩ 注册表。
  const cfg2 = parseOutputConfig(
    JSON.stringify({
      version: 1,
      channels: {
        "*": { format: "report" },
        "chat-a": { format: "brief", capabilities: { formats: ["brief"] } },
        "chat-b": { format: "report", capabilities: { formats: ["report", "approval"] } },
      },
    }),
  );
  const listA = listFormatsForChannel("chat-a", cfg2);
  ok(listA.map((f) => f.id).join(",") === "brief" && listA.every((f) => !("schema" in f)), "渠道过滤 chat-a:只 brief(且不带 schema)");
  ok(listFormatsForChannel("chat-b", cfg2).map((f) => f.id).join(",") === "report,approval", "渠道过滤 chat-b:report+approval");
  ok(listFormatsForChannel(undefined, cfg2).length === 3, "未给渠道=全表(不过滤)");
  const gotB = getFormatForChannel("report", "chat-b", cfg2);
  ok(!!gotB?.schema?.properties?.blocks && JSON.stringify(gotB.schema).includes("文本块(Text)"), "get 按渠道:完整 JSON Schema 含 z.toJSONSchema() 描述");
  ok(getFormatForChannel("brief", "chat-b", cfg2) === undefined && getFormatForChannel("report", "chat-a", cfg2) === undefined && getFormatForChannel("nope", undefined, cfg2) === undefined, "get 渠道外/未注册=查无(fail-closed,不泄漏渠道外契约)");

  // 真 workerPrompt(packages/cli/src/workerPrompt.ts)反向断言:有牙——把 schema 文本塞回真实 prompt,下面的不含断言必红。
  const realPrompt = workerPrompt("修复登录限流", "tkt_real1", null, null, null, "");
  const triagePrompt = workerPrompt("排障", "tkt_real2", "triage", null, null, "");
  ok(realPrompt.includes("format list") && realPrompt.includes("format get"), "真 workerPrompt:含极简指引(按需查输出契约)");
  ok(realPrompt.length < 1200, `真 workerPrompt 精简(${realPrompt.length} 字符,无 schema 膨胀)`);
  for (const [label, p] of [["plain", realPrompt], ["triage", triagePrompt]]) {
    ok(!p.includes("$schema") && !p.includes('"properties"') && !p.includes("additionalProperties"), `G5 反向断言(真 workerPrompt/${label}):不含 JSON Schema`);
  }

  const got = outputFormatGet("report");
  ok(got.id === "report" && got.schema && got.schema.$schema && got.schema.properties?.blocks, "output_format.get:完整 description + JSON Schema");
  ok(JSON.stringify(got.schema).includes("文本块(Text)"), "get 的 JSON Schema 含 .describe() 字段描述");
  const produced = { version: 1, format: "report", blocks: [{ type: "Text", id: "t1", text: "按 get 的 schema 产出" }] };
  ok(ReportDocSchema.safeParse(produced).success, "按 get 拿到的 schema 产出的 doc 过 Zod");
  throws(() => outputFormatGet("nope"), /未知输出 format/, "output_format.get 未知 id 抛(可行动)");

  const jsonCatalog = renderOutputFormatsJson(formatRegistry(), parseOutputConfig(null));
  const parsedCatalog = JSON.parse(jsonCatalog);
  ok(parsedCatalog.version === 1 && parsedCatalog.formats.length === 3 && parsedCatalog.formats.every((f) => f.schema?.properties?.blocks), "output-formats.json:全表含 schema + 工程偏好");
  ok(parsedCatalog.channels["*"].format === "report", "output-formats.json 含工程偏好通配项");
  const md = renderOutputFormatsMd(formatRegistry(), parseOutputConfig(null));
  ok(md.includes("# cospi 输出 format 目录") && md.includes("### report") && md.includes("文本块(Text)") && md.includes("公共块词表"), "output-formats.md:人/AI 可读目录");
  console.log("③ G5 list/get、按票渠道过滤、真 workerPrompt 反向断言与 output-formats.json/.md: OK");
}

// ④ format 注册表:命名空间 / 重复 / 坏 schema / 权限闸 / 关停注销
{
  const mem = formatRegistry();
  try {
    mem.register({ id: "report", description: "dup builtin", schema: z.object({ a: z.string() }) });
    ok(false, "重复注册内置 id 应被拒");
  } catch (e) {
    ok(/重复注册/.test(String(e.message)), "重复注册拒(内置 id)");
  }
  throws(() => mem.register({ id: "x", description: "", schema: z.object({ a: z.string() }) }), /description 必填/, "空 description 拒");
  throws(() => mem.register({ id: "x", description: "d", schema: { safeParse: 1 } }), /坏 schema/, "坏 schema(非 Zod)拒");
  throws(() => mem.register({ id: "x", description: "d", schema: "not-a-schema" }), /坏 schema/, "坏 schema(字符串)拒");
  throws(() => mem.register({ id: "x", description: "d", schema: z.string() }), /根必须是 object/, "坏 schema(非对象型 JSON Schema)拒");
  throws(() => mem.register({ id: "bad id", description: "d", schema: z.object({}) }), /形态非法/, "非法 id 形态拒");
  ok(!mem.has("x") && !mem.has("bad id"), "注册失败不留残影");

  ok(qualifyFormatId("pf", "card") === "pf:card", "qualifyFormatId:裸 id 自动命名空间 <plugin>:<id>");
  ok(qualifyFormatId("pf", "pf:card") === "pf:card", "qualifyFormatId:本插件显式命名空间放行");
  throws(() => qualifyFormatId("pf", "other:card"), /不得注册命名空间/, "qualifyFormatId:跨插件命名空间拒");
  throws(() => qualifyFormatId("pf", "a:b:c"), /至多一个命名空间冒号/, "qualifyFormatId:多冒号拒");
  throws(() => qualifyFormatId("pf", "Bad Id"), /形态非法/, "qualifyFormatId:非法段拒");

  // 插件装载期注册/拒绝(静态插件宿主;捕获 console 噪声断言装载失败)
  const stateDir = mkdtempSync(join(tmpdir(), "output-test-"));
  const engine = new Engine(stateDir, { db: openDb(":memory:"), host: PURE_HOST, bus: new EventBus() });
  const manifest = [
    { module: "m-good", name: "pfmt", enabled: true, permissions: ["report"] },
    { module: "m-explicit", name: "pfmt2", enabled: true, permissions: ["report"] },
    { module: "m-dup", name: "pdup", enabled: true, permissions: ["report"] },
    { module: "m-bad", name: "pbad", enabled: true, permissions: ["report"] },
    { module: "m-ns", name: "pns", enabled: true, permissions: ["report"] },
    { module: "m-noperm", name: "pnoperm", enabled: true, permissions: ["event"] },
  ];
  const cardSchema = z.object({ title: z.string().describe("卡片标题") }).describe("插件自定义卡片");
  const modules = {
    "m-good": {
      default: (api) => {
        const r = api.report.format({ id: "card", description: "插件自定义卡片输出(命名空间自管)", schema: cardSchema });
        if (r.id !== "pfmt:card") throw new Error(`format 注册返回 id 不符: ${r.id}`);
      },
    },
    "m-explicit": {
      default: (api) => {
        api.report.format({ id: "pfmt2:card", description: "显式本插件命名空间", schema: cardSchema });
      },
    },
    "m-dup": {
      default: (api) => {
        api.report.format({ id: "card", description: "一次", schema: cardSchema });
        api.report.format({ id: "card", description: "二次重复", schema: cardSchema }); // 应抛
      },
    },
    "m-bad": {
      default: (api) => {
        api.report.format({ id: "x", description: "坏 schema", schema: { safeParse: () => ({ success: true }) } });
      },
    },
    "m-ns": {
      default: (api) => {
        api.report.format({ id: "pfmt:card", description: "跨插件劫持", schema: cardSchema });
      },
    },
    "m-noperm": {
      default: (api) => {
        api.report.format({ id: "x", description: "无 report 域", schema: cardSchema });
      },
    },
  };
  const errors = [];
  const origError = console.error;
  const origLog = console.log;
  console.error = (...a) => errors.push(a.map(String).join(" "));
  console.log = () => {};
  const loader = new StaticPluginLoader(manifest, modules);
  const host = PluginHost.fromLoader(loader, { stateDir, engine, bus: engine.bus, coreVersion: detectCoreVersion() });
  await host.start();
  console.error = origError;
  console.log = origLog;

  ok(mem.has("pfmt:card") && !mem.has("card"), "插件自管 format 注册为命名空间 pfmt:card");
  ok(mem.get("pfmt:card").builtin === false && mem.get("pfmt:card").description.includes("插件自定义卡片输出"), "插件 format description/来源在位");
  ok(JSON.stringify(outputFormatGet("pfmt:card").schema).includes("卡片标题"), "插件 format 的 Zod → JSON Schema 可导出");
  ok(mem.has("pfmt2:card"), "显式本插件命名空间 pfmt2:card 放行");
  ok(mem.ids().includes("pdup:card") && errors.some((e) => e.includes("pdup") && e.includes("重复注册")), "插件内重复注册拒(装载失败,不静默)");
  ok(!mem.has("pbad:x") && errors.some((e) => e.includes("pbad") && e.includes("坏 schema")), "坏 schema 装载期拒");
  ok(!mem.has("pns:card") && errors.some((e) => e.includes("pns") && e.includes("不得注册命名空间")), "跨插件命名空间劫持装载期拒");
  ok(!mem.has("pnoperm:x") && errors.some((e) => e.includes("pnoperm") && e.includes("越权")), "无 report 域越权注册拒(fail-closed)");
  ok(mem.list().filter((s) => s.id === "pdup:card").length === 1, "重复注册只留一份(pdup:card)");

  await host.stop();
  ok(!mem.has("pfmt:card") && !mem.has("pfmt2:card") && !mem.has("pdup:card"), "宿主关停注销插件 format(无残影)");
  ok(mem.has("report") && mem.has("approval") && mem.has("brief"), "内置三 spec 不被注销");
  await engine.db.$client.close?.();
  rmSync(stateDir, { recursive: true, force: true });
  console.log("④ format 注册表(命名空间/重复/坏 schema/权限/注销): OK");
}

// ⑤ 工程偏好 config/output.json + 能力位过滤 + OutputDocToText 降级文本
{
  const def = parseOutputConfig(null);
  ok(def.channels["*"].format === "report", "缺 config → 出厂默认(通配 report)");
  const cfg = parseOutputConfig(JSON.stringify({ version: 1, channels: { "*": { format: "brief", capabilities: { stream: true } }, "tui-x": { format: "approval", capabilities: { stream: false, formats: ["approval", "brief"] } } } }));
  ok(resolveChannelOutput(cfg, "tui-x").format === "approval", "精确渠道名覆盖通配");
  ok(resolveChannelOutput(cfg, "other").format === "brief", "通配缺省生效");
  const cap = resolveChannelOutput(cfg, "tui-x").capabilities;
  ok(cap.stream === false && cap.formats.join(",") === "approval,brief", "capabilities 浅合并(精确覆盖通配)");
  throws(() => parseOutputConfig("{ broken"), /不是合法 JSON/, "坏 JSON fail-closed");
  throws(() => parseOutputConfig(JSON.stringify({ version: 2, channels: {} })), /config\/output\.json 非法/, "version!=1 fail-closed");
  throws(() => parseOutputConfig(JSON.stringify({ version: 1, channels: { "*": { format: "ghost" } } })), /未注册 format/, "引用未注册 format fail-closed");

  ok(formatsForCapabilities({ formats: ["report", "zzz"] }).map((s) => s.id).join(",") === "report", "capabilities.formats 收窄可用 format(未知 id 不出现)");
  ok(formatsForCapabilities({}).length === 3 && formatsForCapabilities(undefined).length === 3, "未声明/[\"*\"] 能力 = 全部 format");
  ok(channelSupportsFormat({ formats: ["approval"] }, "approval") && !channelSupportsFormat({ formats: ["approval"] }, "report"), "channelSupportsFormat 按能力位判定");

  const text = OutputDocToText({ version: 1, format: "report", blocks: allBlocksDoc().blocks, error: { kind: "turn_error", message: "超时了" } });
  ok(text.includes("正文") && text.includes("列A | 列B") && text.includes("键: 值") && text.includes("✓ read (12ms)") && text.includes("✗ run"), "OutputDocToText:Text/Table/KeyValue/ToolTrace");
  ok(text.includes("卡点: 卡点") && text.includes("推荐动作: 推荐动作") && text.includes("[批准](ok)") && text.includes("- 名字*") && text.includes("———"), "OutputDocToText:FourLine/Approval/Form/Divider");
  ok(text.includes("错误(turn_error): 超时了"), "OutputDocToText:错误态显式呈现,不静默");
  console.log("⑤ config/output.json + 能力位 + 降级文本: OK");
}

// ⑥ 第四个消费者(MCP 资源面):output-formats.json / output-formats.md 挂得上、读得出;坏 config/output.json fail-closed
{
  const home = mkdtempSync(join(tmpdir(), "output-mcp-"));
  mkdirSync(join(home, "config"), { recursive: true });
  writeFileSync(join(home, "config", "output.json"), JSON.stringify({ version: 1, channels: { "*": { format: "report" }, "tui-x": { format: "brief" } } }));
  const child = spawn(process.execPath, ["packages/mcp/src/main.ts"], {
    cwd: process.cwd(),
    env: { ...process.env, COSPI_HOME: home, COSPI_URL: "http://127.0.0.1:1/v1", COSPI_TOKEN: "" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = "";
  let seq = 0;
  const pending = new Map();
  child.stdout.on("data", (c) => {
    buf += c;
    for (;;) {
      const nl = buf.indexOf("\n");
      if (nl < 0) break;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });
  const rpc = (method, params, notify = false) => {
    const id = ++seq;
    const payload = { jsonrpc: "2.0", method, params };
    if (notify) {
      child.stdin.write(JSON.stringify(payload) + "\n");
      return Promise.resolve(null);
    }
    payload.id = id;
    child.stdin.write(JSON.stringify(payload) + "\n");
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("mcp rpc timeout " + method)), 8000);
      pending.set(id, (m) => {
        clearTimeout(t);
        resolve(m);
      });
    });
  };
  try {
    await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "output-test", version: "0" } });
    await rpc("notifications/initialized", {}, true);
    const list = await rpc("resources/list", {});
    const uris = (list.result?.resources ?? []).map((r) => r.uri);
    ok(uris.includes("cospi://output-formats.json") && uris.includes("cospi://output-formats.md"), "MCP 资源:output-formats.json/.md 已挂出(resources/list)");
    const jr = await rpc("resources/read", { uri: "cospi://output-formats.json" });
    const parsed = JSON.parse(jr.result?.contents?.[0]?.text ?? "{}");
    ok(jr.result?.contents?.[0]?.mimeType === "application/json" && parsed.formats?.map((f) => f.id).join(",") === "report,approval,brief", "MCP 读 output-formats.json:内置三 spec + JSON Schema");
    ok(parsed.channels?.["tui-x"]?.format === "brief", "MCP 资源带工程偏好(config/output.json 精确渠道)");
    const mr = await rpc("resources/read", { uri: "cospi://output-formats.md" });
    ok(mr.result?.contents?.[0]?.mimeType === "text/markdown" && mr.result.contents[0].text.includes("### approval"), "MCP 读 output-formats.md:Markdown 目录");
    // 坏 config/output.json → 资源读显式报错(fail-closed,不静默兜底)
    writeFileSync(join(home, "config", "output.json"), "{ broken");
    const bad = await rpc("resources/read", { uri: "cospi://output-formats.json" });
    ok(bad.error !== undefined && /不是合法 JSON/.test(JSON.stringify(bad.error)), "坏 config/output.json:资源读显式报错(fail-closed)");
    console.log("⑥ MCP 资源面(output-formats.json/.md): OK");
  } finally {
    child.kill();
    rmSync(home, { recursive: true, force: true });
  }
}

if (fails) {
  console.error(`output-test: ${fails} 项失败`);
  process.exit(1);
}
console.log("output-test: 全链路 ✓");
