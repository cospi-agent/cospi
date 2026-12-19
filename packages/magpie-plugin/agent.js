// magpie agent adapter for cospi.
// magpie writes the managed connection into ~/.cospi/magpie.json; cospi's
// modelgw reads it as a global override over gw.json (worker alias) and falls
// back to the original config when magpie disconnects (file removed/restored).
// Keep this file plain JavaScript: magpie's agent loader parses it as JS (no
// TypeScript transform), and magpie only treats the package as an agent
// adapter when package.json declares magpie.agent with no main/exports.
export const agent = {
  id: "cospi",
  name: "cospi",
  // issue#162:the instance directory is NOT fixed (personal defaults to ~/.cospi, while team/plain
  // kits land in the cwd, in --dir or in $COSPI_HOME), so anchoring on ~/.cospi made every instance
  // outside that path undetectable. `cospi create` now upserts every instance into a dedicated
  // registry directory, which is what this anchor points at — empty registry file = still Missing.
  // cospi prunes stale entries on read (cospi doctor --prune) and on uninstall, so the marker
  // disappears together with the last instance instead of staying a false positive.
  dir: "~/.local/share/cospi/instances",
  config: "~/.cospi/magpie.json",
  format: "json",
  model: "model",
  notice: "cospi reads ~/.cospi/magpie.json as a global model override; reload or restart the daemon to apply it.",
};

// key is magpie-cospi: Usage attributes these calls under the cospi agent id.
/** @param {{ gateway: { v1: string, key: string } }} arg */
export function connect({ gateway }) {
  return { baseUrl: gateway.v1, apiKey: gateway.key };
}
