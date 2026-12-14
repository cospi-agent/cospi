export interface OAuthConfig {
    /** HS256 共享密钥(IdP 与本服务同钥)。 */
    secret?: string;
    /** RS256 公钥 PEM(JWKS 导出或 IdP 提供)。 */
    public_key_pem?: string;
    issuer?: string;
    audience?: string;
    /** 未映射 sub 是否自动建 person(默认 false:先认证后认人,认人走认领)。 */
    auto_project_person?: boolean;
}
export interface JwtClaims {
    sub?: string;
    iss?: string;
    aud?: string;
    exp?: number;
    nbf?: number;
    [k: string]: unknown;
}
/** 通过=返回 claims;任何一步不过=null(调用方 401)。 */
export declare function verifyJwt(bearer: string, cfg: OAuthConfig): JwtClaims | null;
