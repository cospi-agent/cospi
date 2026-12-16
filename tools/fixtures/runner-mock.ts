import type { PluginApi } from "@cospi/plugin";

/**
 * 测试专用桩插件(issue #64):平台中立 Runner 协议的 mock 后端——runner-fn-test 用它覆盖
 * ephemeral/deployed 两档能力面与按名路由。不进发布产物。
 */
export default function setup(api: PluginApi): void {
  // 主 Runner:ephemeral + deployed 全能力。
  api.exec({
    name: "mock",
    capabilities: ["ephemeral", "deployed"],
    health: async () => ({ ok: true, detail: "mock ok" }),
    run: async (input) => {
      if (String(input.code).includes("THROW")) return { ok: false, error: "boom" };
      if (String(input.code).includes("SLOW")) {
        // 超时判定用单调时钟(墙钟在 CI 会回拨/截断误判),-2ms 容差保确定性。
        const t0 = performance.now();
        await new Promise((r) => setTimeout(r, Math.min(input.timeoutMs ?? 50, 200)));
        if (performance.now() - t0 >= (input.timeoutMs ?? 50) - 2) return { ok: false, error: "timeout" };
      }
      return { ok: true, output: JSON.stringify({ echo: input.args ?? null }) };
    },
    deploy: async (fn) => ({ id: `mock:${fn.name}`, version: fn.version, endpoint: `mock://fn/${fn.name}` }),
    invoke: async (name, args) => ({ ok: true, output: JSON.stringify({ invoked: name, args }) }),
    remove: async () => {},
  });
  // 第二 Runner:仅 ephemeral——按名路由断言用。
  api.exec({
    name: "mock2",
    capabilities: ["ephemeral"],
    health: async () => ({ ok: true }),
    run: async () => ({ ok: true, output: '"from-mock2"' }),
  });
}
