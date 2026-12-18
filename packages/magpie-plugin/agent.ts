// magpie agent adapter for cospi.
// magpie writes the managed connection into ~/.cospi/magpie.json; cospi's
// modelgw reads it as a global override over gw.json (worker alias) and falls
// back to the original config when magpie disconnects (file removed/restored).
export const agent = {
  id: "cospi",
  name: "cospi",
  dir: "~/.cospi",
  config: "~/.cospi/magpie.json",
  format: "json",
  model: "model",
  notice: "cospi reads ~/.cospi/magpie.json as a global model override; reload or restart the daemon to apply it.",
};

// key is magpie-cospi: Usage attributes these calls under the cospi agent id.
export function connect({ gateway }: { gateway: { v1: string; key: string } }): { baseUrl: string; apiKey: string } {
  return { baseUrl: gateway.v1, apiKey: gateway.key };
}
