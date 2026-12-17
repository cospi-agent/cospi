// issue#79 node 解析真相(只读诊断,零修复动作——PATH 收口哲学:报告真相,不动用户 PATH、不卸载任何 node)。
// 三大病根对号:多 node 叠罗汉(多管理器混装)、WindowsApps 幽灵 stub(弹「打开方式」窗)、版本不足;
// npx 启动的 CLI 无法自选 node(node 就是启动它的那个进程)——真相报告 + 版本锚(.node-version)是正解,
// 不造 node 路径配置项/环境变量。判定纯函数可 mock(单测三病态),平台探针独立可替换。
import { execFileSync } from "node:child_process";

export interface NodeHealth {
  /** 实际运行的 node 绝对路径(process.execPath:不看 PATH 猜测,直接报真相)。 */
  execPath: string;
  version: string;
  engines: string;
  enginesOk: boolean;
  /** 全部命中(PATH 解析顺序=优先级,首个=赢家)。 */
  hits: string[];
  /** 幽灵 stub 命中(WindowsApps 应用执行别名)。 */
  ghost: string[];
  /** 人话病症(含修法提示)。 */
  issues: string[];
}

/** engines 形如 `>=23.6` 的最低版判定(大版本优先,其次小版本)。 */
export function enginesOk(version: string, engines: string): boolean {
  const have = version.match(/^v?(\d+)\.(\d+)/);
  const need = engines.match(/(\d+)\.(\d+)/);
  if (!have || !need) return false;
  const [hm, hn] = [Number(have[1]), Number(have[2])];
  const [nm, nn] = [Number(need[1]), Number(need[2])];
  return hm > nm || (hm === nm && hn >= nn);
}

/** 管理器指纹(shim+install 同属一家不算叠罗汉;两家起 = 混装必乱)。 */
function managerOf(hit: string): string {
  for (const [name, re] of [["mise", /mise/i], ["fnm", /fnm/i], ["nvm", /nvm/i], ["volta", /volta/i], ["winget", /WindowsApps/i], ["msi", /nodejs/i]] as const) {
    if (re.test(hit)) return name;
  }
  return "other";
}

/** 纯判定(mock 可测):叠罗汉 / 幽灵 stub / 版本不足 → 逐条给病症与修法。 */
export function diagnoseNode(input: { execPath: string; version: string; hits: string[]; engines?: string }): NodeHealth {
  const engines = input.engines ?? ">=23.6";
  const enginesOkNow = enginesOk(input.version, engines);
  const ghost = input.hits.filter((h) => /WindowsApps/i.test(h));
  const issues: string[] = [];
  if (!enginesOkNow) issues.push(`node ${input.version} 低于 engines ${engines}:升到 ${engines.replace(/^[><=]+/, "")}+(mise use node / fnm install)`);
  const managers = new Set(input.hits.map(managerOf));
  if (managers.size > 1) issues.push(`node 叠罗汉(${[...managers].join("+")} 混装,共 ${input.hits.length} 个命中,首个=赢家):${input.hits.join(" → ")} —— 一台机器只装一个 node 管理器,混装必乱`);
  else if (input.hits.length > 1) issues.push(`node 多命中 ${input.hits.length} 个(同一管理器 shim+install,非叠罗汉;解析顺序首个=赢家):${input.hits.join(" → ")}`);
  for (const g of ghost) issues.push(`幽灵 stub:${g} —— 弹「打开方式」窗=Microsoft Store 应用执行别名 stub;处置:设置→应用→高级应用设置→应用执行别名,关掉 node.exe/npm.exe`);
  return { execPath: input.execPath, version: input.version, engines, enginesOk: enginesOkNow, hits: input.hits, ghost, issues };
}

/** 平台探针:列出 PATH 上的全部 node 命中(解析顺序)。Windows=where node(等价 Get-Command -All);POSIX=which -a。 */
export function probeNodeHits(): string[] {
  const [cmd, args] = process.platform === "win32" ? ["where", ["node"]] : ["which", ["-a", "node"]];
  try {
    return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      .split("\n").map((l) => l.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

/** 组装完整诊断(真相取自本进程:execPath/version 不可伪造)。 */
export function probeNode(engines = ">=23.6"): NodeHealth {
  return diagnoseNode({ execPath: process.execPath, version: process.version, hits: probeNodeHits(), engines });
}
