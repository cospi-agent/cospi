const SYM = "__cospiPrincipal";
export function setPrincipal(req, p) {
    req[SYM] = p;
}
export function principalOf(req) {
    return req[SYM];
}
