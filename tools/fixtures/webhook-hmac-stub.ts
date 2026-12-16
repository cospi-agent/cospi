import { createHmac, timingSafeEqual } from "node:crypto";
import type { PluginApi } from "@cospi/plugin";

/**
 * 测试专用桩插件(issue #63):webhook HMAC 验签面——external-integration-test 用它覆盖
 * 「有效签名 200 / 篡改 401 / 未配 secret 跳过」契约(github-sync 已迁 marketplace)。不进发布产物。
 */
export interface StubHookConfig {
  webhook_secret?: string;
}

export default function setup(api: PluginApi, cfg: StubHookConfig): void {
  api.http({
    method: "POST",
    path: "webhook",
    handler: async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString("utf8");
      if (cfg.webhook_secret) {
        const sig = String(req.headers["x-hub-signature-256"] ?? "");
        const expect = `sha256=${createHmac("sha256", cfg.webhook_secret).update(raw).digest("hex")}`;
        const ok = sig.length === expect.length && timingSafeEqual(Buffer.from(sig), Buffer.from(expect));
        if (!ok) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "bad signature" }));
          return true;
        }
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return true;
    },
  });
}
