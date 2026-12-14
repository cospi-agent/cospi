// OAuth2 资源服务器认证面(设计单 03/§33.1):**只验签不发 token**——authorization_code+PKCE 归公司 IdP,
// 本平台纯资源服务器。支持 HS256(共享密钥)与 RS256(公钥 PEM);alg=none 与未列出算法一律拒。
// sub→person 的映射与自动建人策略不在这层——由 identityOf 回调(中心 identity 表)裁定。
import { createHmac, createPublicKey, createVerify, timingSafeEqual } from "node:crypto";
const SKEW_S = 60;
/** 通过=返回 claims;任何一步不过=null(调用方 401)。 */
export function verifyJwt(bearer, cfg) {
    const parts = bearer.split(".");
    if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2])
        return null;
    let alg;
    let claims;
    try {
        alg = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")).alg;
        claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    }
    catch {
        return null;
    }
    const data = `${parts[0]}.${parts[1]}`;
    const sig = Buffer.from(parts[2], "base64url");
    if (alg === "HS256") {
        if (!cfg.secret)
            return null;
        const want = createHmac("sha256", cfg.secret).update(data).digest();
        if (want.length !== sig.length || !timingSafeEqual(want, sig))
            return null;
    }
    else if (alg === "RS256") {
        if (!cfg.public_key_pem)
            return null;
        try {
            const ok = createVerify("RSA-SHA256").update(data).verify(createPublicKey(cfg.public_key_pem), sig);
            if (!ok)
                return null;
        }
        catch {
            return null;
        }
    }
    else {
        return null; // none/未知算法
    }
    if (typeof claims !== "object" || claims === null)
        return null;
    const c = claims;
    const nowS = Math.floor(Date.now() / 1000);
    if (typeof c.exp === "number" && c.exp + SKEW_S < nowS)
        return null;
    if (typeof c.nbf === "number" && c.nbf - SKEW_S > nowS)
        return null;
    if (cfg.issuer && c.iss !== cfg.issuer)
        return null;
    if (cfg.audience && c.aud !== cfg.audience)
        return null;
    if (typeof c.sub !== "string" || !c.sub)
        return null;
    return c;
}
