/**
 * 密钥不落盘(§49):配置里的 `"env:VAR"` 字符串在加载时解析为 `process.env[VAR]`——
 * gw.json 的 key、extensions.json 的 token/secret、oauth.json 的 secret 都走这一约定。
 * fail-closed:变量缺失=加载即拒(空密钥是静默故障,响亮失败才是对的)。
 * 解析深度=全结构递归(对象/数组);非 env: 前缀的字符串原样通过。
 */
const ENV_PREFIX = "env:";
export function resolveSecrets(value) {
    if (typeof value === "string") {
        if (!value.startsWith(ENV_PREFIX))
            return value;
        const name = value.slice(ENV_PREFIX.length).trim();
        const got = name ? process.env[name] : undefined;
        if (got === undefined || got === "")
            throw new Error(`环境变量未设置: ${name}(配置引用 env:${name})`);
        return got;
    }
    if (Array.isArray(value))
        return value.map((v) => resolveSecrets(v));
    if (value && typeof value === "object") {
        const out = {};
        for (const [k, v] of Object.entries(value))
            out[k] = resolveSecrets(v);
        return out;
    }
    return value;
}
/** 明文探测(doctor 用):配置文本里是否存在不走 env: 的疑似密钥字段。 */
export function hasInlineSecrets(cfg, fields = ["key", "token", "secret", "apiKey", "app_secret", "webhook_secret"]) {
    const walk = (v) => {
        if (typeof v === "string")
            return false;
        if (Array.isArray(v))
            return v.some(walk);
        if (v && typeof v === "object") {
            for (const [k, val] of Object.entries(v)) {
                if (fields.includes(k) && typeof val === "string" && val.length > 0 && !val.startsWith(ENV_PREFIX) && val !== "any-string")
                    return true;
                if (walk(val))
                    return true;
            }
        }
        return false;
    };
    return walk(cfg);
}
