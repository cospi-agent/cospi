import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { resolveSecrets } from "@cospi/core";
const DEFAULTS = {
    port: 3470,
    default_alias: "worker",
    aliases: {
        worker: {
            base: "http://127.0.0.1:3425/v1",
            key: "cospi-m1",
            model: "auto/deepseek-flash",
            class: "m",
            transport: "gateway",
        },
        local: {
            base: "http://127.0.0.1:8081/v1",
            key: "local",
            model: "local",
            class: "s",
            transport: "local",
        },
        router: {
            base: "http://127.0.0.1:3425/v1",
            key: "cospi-m1",
            model: "auto/deepseek-flash",
            class: "m",
            transport: "gateway",
        },
    },
};
function isAliasConfig(v) {
    if (!v || typeof v !== "object")
        return false;
    const o = v;
    if (o.provider !== undefined && o.provider !== "openai-compatible" && o.provider !== "anthropic")
        return false;
    return typeof o.base === "string" && typeof o.key === "string" && typeof o.model === "string"
        && (o.class === "s" || o.class === "m" || o.class === "l" || o.class === "xl")
        && (o.transport === "gateway" || o.transport === "local" || o.transport === "direct");
}
function parseGwConfig(text) {
    const raw = JSON.parse(text);
    if (!raw || typeof raw !== "object")
        throw new Error("gw.json: not an object");
    const o = raw;
    if (typeof o.port !== "number" || typeof o.default_alias !== "string" || !o.aliases || typeof o.aliases !== "object") {
        throw new Error("gw.json: missing port/default_alias/aliases");
    }
    const aliases = {};
    for (const [k, v] of Object.entries(o.aliases)) {
        if (!isAliasConfig(v))
            throw new Error(`gw.json: bad alias ${k}`);
        aliases[k] = v;
    }
    return resolveSecrets({ port: o.port, default_alias: o.default_alias, aliases });
}
export function ensureGwConfig(path) {
    if (existsSync(path)) {
        return parseGwConfig(readFileSync(path, "utf8"));
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(DEFAULTS, null, 2));
    return structuredClone(DEFAULTS);
}
