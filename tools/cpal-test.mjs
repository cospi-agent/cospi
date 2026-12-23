// 架构层守卫(§13 四层职责分层 + §1 包布局):检查 @cospi/* 之间的依赖**方向**。
// 判据取「形状」而非「写死的数」——写死 import 条数 = 派生数,改一处必漏另一处(AGENTS §6 口径纪律)。
// 两条真判据(任一命中即红):
//   ① 循环依赖 = 红(A→B 且 B→A ⇒ 拓扑序无解,锁步发布必炸)。
//   ② 反向依赖 = 红(低层引用高层:core 引用 cli 之类,等于把内核钉死在 UI/CLI 上)。
//   跳层(同向跨层)合法,只点名不判红——DESIGN §13 允许「一层换实现」。
// 层序真源 = tools/publish-order.mjs 的 PUBLISH_ORDER(唯一真源:此处**读取**它,不重抄清单)。
import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { join, relative, sep, posix } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;
const PKG_DIR = join(ROOT, "packages");

// —— 层序:从 publish-order.mjs 解析(清单里是不带前缀的裸名)————————————
const orderSrc = readFileSync(join(ROOT, "tools/publish-order.mjs"), "utf8");
const ARR = orderSrc.match(/PUBLISH_ORDER\s*=\s*\[([^\]]*)\]/);
if (!ARR) {
  console.error("cpal-test: 取不到 PUBLISH_ORDER(真源改名了?先修真源,别在本文件硬写层序)");
  process.exit(1);
}
const ORDER = [...ARR[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
if (ORDER.length < 2) {
  console.error(`cpal-test: PUBLISH_ORDER 解析出 ${ORDER.length} 项,疑解析式失效(勿信空扫面)`);
  process.exit(1);
}
const rank = new Map(ORDER.map((n, i) => [n, i]));

function walk(dir, out = []) {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith(".ts") || p.endsWith(".tsx")) out.push(p);
  }
  return out;
}

// 每包要扫的目录:src 之外,cli 的 builtin/ 是随包发布的内置面(同样参与分层)
const SCAN_DIRS = ["src", "builtin", "ui/src"];
const PKGS = readdirSync(PKG_DIR).filter((d) => {
  if (!rank.has(d)) return false;
  return SCAN_DIRS.some((s) => {
    try {
      return statSync(join(PKG_DIR, d, s)).isDirectory();
    } catch {
      return false;
    }
  });
});

const cycles = [];
const reverse = [];
const undeclared = [];
const edges = new Map(); // "a->b":反向查表用,用于成环判定
let scanned = 0;

for (const pkg of PKGS) {
  const pkgJson = JSON.parse(readFileSync(join(PKG_DIR, pkg, "package.json"), "utf8"));
  const declared = new Set(Object.keys(pkgJson.dependencies ?? {}));
  for (const sub of SCAN_DIRS) {
    const dir = join(PKG_DIR, pkg, sub);
    if (!existsSync(dir)) continue;
    for (const f of walk(dir)) {
      scanned++;
      const rel = relative(PKG_DIR, f).split(sep).join(posix.sep);
      const lines = readFileSync(f, "utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        for (const mm of lines[i].matchAll(/from\s*['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]/g)) {
          const spec = mm[1] ?? mm[2];
          let to = null;
          if (spec.startsWith("@cospi/")) to = spec.slice(7).split("/")[0];
          else if (spec.startsWith("../") || spec.startsWith("./")) {
            // 仓内相对引用也参与分层:单文件双用 = #140 那类写放大的入口
            const resolved = posix.normalize(posix.dirname(rel) + "/" + spec);
            const head = resolved.split("/")[0];
            if (rank.has(head)) to = head;
          }
          if (!to || to === pkg || !rank.has(to)) continue;
          const key = `${pkg}->${to}`;
          if (edges.has(`${to}->${pkg}`)) cycles.push(`${to}↔${pkg}(首个出现 ${rel}:${i + 1})`);
          if (!edges.has(key)) edges.set(key, []);
          if (rank.get(pkg) < rank.get(to)) reverse.push(`${pkg}(第 ${rank.get(pkg) + 1} 层)→ ${to}(第 ${rank.get(to) + 1} 层):${rel}:${i + 1}`);
          if (!declared.has(`@cospi/${to}`)) undeclared.push(`${rel}:${i + 1} → @cospi/${to}(package.json 未声明,发布产物里解析不到)`);
        }
      }
    }
  }
}

let failed = false;
const uniq = (a) => [...new Set(a)];
if (cycles.length) {
  console.error(`cpal-test: 循环依赖 ${uniq(cycles).length} 处:`);
  for (const c of uniq(cycles).slice(0, 10)) console.error(`  ✗ ${c}`);
  failed = true;
}
if (reverse.length) {
  console.error(`cpal-test: 反向依赖(低层引用高层)${uniq(reverse).length} 处:`);
  for (const r of uniq(reverse).slice(0, 10)) console.error(`  ✗ ${r}`);
  failed = true;
}
if (undeclared.length) {
  console.error(`cpal-test: 未声明的跨包引用 ${uniq(undeclared).length} 处:`);
  for (const u of uniq(undeclared).slice(0, 10)) console.error(`  ✗ ${u}`);
  failed = true;
}
if (failed) process.exit(1);
const skips = [...edges.keys()].filter((k) => {
  const [a, b] = k.split("->");
  return Math.abs(rank.get(a) - rank.get(b)) > 1;
});
console.log(`cpal-test: clean(扫 ${scanned} 文件 / ${PKGS.length} 包;无环、无反向、无未声明引用${skips.length ? `;同向跨层 ${skips.length} 处` : ""})`);
