// issue#127 输出契约:format 注册表的第四个消费者(MCP 资源面)。
// 复用现成机制,不自建 MCP 商店/资源库:MCP SDK `McpServer.registerResource`(与既有 registerTool 同层)+
// core 唯一真源 `formatRegistry()`(内置报表类 report/approval/brief + 插件命名空间 format)生成目录。
// 工程偏好读 config/output.json 走与 core paths.readTextOrNull 同口径的「读不出即 null」缝(缺文件=出厂默认);
// 有文件但非法/引用未注册 format = parseOutputConfig fail-closed 抛(资源 read 回 MCP 错误,绝不静默降级)。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { formatRegistry, parseOutputConfig, renderOutputFormatsJson, renderOutputFormatsMd, type OutputConfig } from "@cospi/core";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

/** core paths.readTextOrNull 同口径:缺文件/读不动=null(工程偏好缺省=出厂默认)。 */
function readTextOrNull(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** 工程输出偏好(config/output.json):缺失=出厂默认;非法=fail-closed 抛。 */
export function readProjectOutputConfig(stateDir: string): OutputConfig {
  return parseOutputConfig(readTextOrNull(join(stateDir, "config", "output.json")));
}

/** 挂 `cospi://output-formats.json` 与 `cospi://output-formats.md` 两个只读 MCP 资源(resources/list + resources/read)。 */
export function registerOutputFormatResources(server: McpServer, stateDir: string): void {
  server.registerResource(
    "output-formats.json",
    "cospi://output-formats.json",
    {
      title: "输出 format 目录(JSON)",
      description: "内置报表类 format(report/approval/brief)与插件自管 format 的 id/description/JSON Schema,附工程输出偏好(config/output.json)。",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: "application/json", text: renderOutputFormatsJson(formatRegistry(), readProjectOutputConfig(stateDir)) }],
    }),
  );
  server.registerResource(
    "output-formats.md",
    "cospi://output-formats.md",
    {
      title: "输出 format 目录(Markdown)",
      description: "输出契约人/AI 可读说明:公共块词表、内置 format 与 JSON Schema、工程输出偏好。",
      mimeType: "text/markdown",
    },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: "text/markdown", text: renderOutputFormatsMd(formatRegistry(), readProjectOutputConfig(stateDir)) }],
    }),
  );
}
