/**
 * I5 slice 6 fix (architect m6; NFR-07, RCT-08, BR-ACC-01): how many proxy hops the API trusts for the client address (Express
 * `trust proxy`). Production and staging run behind exactly one hop (the LKE ingress), so the per-source limits and the audit IP
 * read the address that hop forwards and nothing a client adds before it; everywhere else no hop is trusted.
 */
export function trustProxyFor(nodeEnv: string): 1 | false {
  return nodeEnv === 'production' || nodeEnv === 'staging' ? 1 : false;
}
