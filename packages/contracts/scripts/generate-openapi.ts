// Writes openapi/openapi.json from the Zod registrations. Run via `pnpm openapi:generate`.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { generateOpenApiDocument } from '../src/openapi-registry';

const root = join(__dirname, '..');
const pkg = JSON.parse(readFileSync(join(root, '..', '..', 'package.json'), 'utf8')) as { version?: string };
const doc = generateOpenApiDocument(pkg.version ?? '0.1.0');
mkdirSync(join(root, 'openapi'), { recursive: true });
writeFileSync(join(root, 'openapi', 'openapi.json'), JSON.stringify(doc, null, 2) + '\n');
console.log('openapi/openapi.json written');
