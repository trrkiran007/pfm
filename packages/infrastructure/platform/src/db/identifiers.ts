/** PostgreSQL schema names used by contexts: lower snake case, ≤ 63 chars. Validated before any SQL interpolation. */
const SCHEMA_RE = /^[a-z][a-z0-9_]{0,62}$/;

export function assertSchemaName(schema: string): string {
  if (!SCHEMA_RE.test(schema)) throw new Error(`invalid schema name: ${JSON.stringify(schema)}`);
  return schema;
}

/** Double-quoted identifier for a validated schema name. */
export const quoteSchema = (schema: string): string => `"${assertSchemaName(schema)}"`;
