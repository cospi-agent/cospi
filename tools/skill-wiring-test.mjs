// skills→worker 消费链(内核 v8 + issue#19):每票物化最小视图(settings.skills 注入)+ pi 真实发现器
// (loadSkillsFromDir)可解析;授权文件逐文件落视图,未授权/越界不落——worker 不再指向全局技能目录。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeAgentDir } from "../packages/kernel/src/agentdir.ts";

const stateDir = mkdtempSync(join(tmpdir(), "cospi-skill-"));
mkdirSync(join(stateDir, "skills", "demo"), { recursive: true });
writeFileSync(join(stateDir, "skills", "demo", "SKILL.md"), "---\nname: demo-skill\ndescription: probe skill for wiring test\n---\n# Demo\n");
writeFileSync(join(stateDir, "skills", "hidden.md"), "---\nname: hidden-skill\ndescription: not granted\n---\n# Hidden\n");

const dir = join(stateDir, ".agentdir");
// issue#19:per-ticket 物化视图——只落授权文件(skillsAllow),未授权/越界路径不落
writeAgentDir(dir, "127.0.0.1", 3470, ["worker"], "tok", {
  skillsDir: join(stateDir, "skills"),
  skillsAllow: ["demo/SKILL.md", "sub/../../evil.md", "sub/missing.md"],
});

// ① settings.skills 显式指向每票物化视图(pi loadSkills 只吃这个;includeDefaults=false 默认目录不扫)
const settings = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
assert.deepEqual(settings.skills, [join(dir, "skills")], "settings.skills 指每票物化视图(issue#19 不指全局目录)");

// ② 授权文件逐文件软链进视图;未授权/越界/缺失不落
assert.ok(readFileSync(join(dir, "skills", "demo", "SKILL.md"), "utf8").includes("demo-skill"), "授权技能落视图");
assert.equal(existsSync(join(dir, "skills", "hidden.md")), false, "未授权技能不落视图");
assert.equal(existsSync(join(dir, "skills", "evil.md")), false, "越界路径不落");

// ③ pi 的真实发现器:视图目录确实解析出技能(loadSkillsFromDir 语义)
const skillsJs = new URL("../packages/kernel/node_modules/@earendil-works/pi-coding-agent/dist/core/skills.js", import.meta.url);
const skillsMod = await import(skillsJs.href);
const r = skillsMod.loadSkillsFromDir({ dir: join(dir, "skills"), source: "user" });
assert.equal(r.skills.length, 1);
assert.equal(r.skills[0].name, "demo-skill");
assert.ok(r.skills[0].description.includes("probe skill"));
const prompt = skillsMod.formatSkillsForPrompt(r.skills, "read");
assert.ok(prompt.includes("demo-skill") && prompt.includes("<available_skills>"));

// ④ issue#19/#148 MCP 面:只进 resolver 放行的 server(每票最小配置),且落 <agentDir>/mcp.json 才有人读;
//    settings.json 里那个 mcpServers 键从 #19 起就没有读者(僵尸注入)——不落文件、不留旧文件。
writeAgentDir(dir, "127.0.0.1", 3470, ["worker"], "tok", {
  skillsDir: join(stateDir, "skills"),
  skillsAllow: ["demo/SKILL.md"],
  mcpServers: { github: { command: "gh-mcp" } },
});
assert.deepEqual(
  JSON.parse(readFileSync(join(dir, "mcp.json"), "utf8")).mcpServers,
  { github: { command: "gh-mcp" } },
  "MCP 最小视图注入 <agentDir>/mcp.json",
);
assert.equal(statSync(join(dir, "mcp.json")).mode & 0o777, 0o600, "mcp.json 落盘 0600(与 models.json 同纪律)");
writeAgentDir(dir, "127.0.0.1", 3470, ["worker"], "tok", { skillsDir: join(stateDir, "skills"), skillsAllow: ["demo/SKILL.md"] });
assert.equal(existsSync(join(dir, "mcp.json")), false, "无放行 MCP=不注入(且清掉上一票残留配置)");

rmSync(stateDir, { recursive: true, force: true });
console.log("skill-wiring-test: OK");
