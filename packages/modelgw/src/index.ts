export { createGwServer } from "./server.ts";
export { makeAuthGate, principalOf, type Principal, type PrincipalDef } from "./auth.ts";
export { verifyJwt, type OAuthConfig, type JwtClaims } from "./oauth.ts";
export type { AuthGate } from "./auth.ts";
export type { GwDeps, Attribution } from "./server.ts";
export { ensureGwConfig, magpieConfigPath } from "./config-local.ts";
export { applyMagpieConfig, parseMagpieConfig, type MagpieConfig } from "./config.ts";
export { createGwFetch } from "./app.ts";
export type { GwConfig, AliasConfig } from "./config.ts";
