import { OpenApiGeneratorV3 } from '@asteasolutions/zod-to-openapi';
import { stringify } from 'yaml';
import { modules } from '../modules';
import { createRegistry } from './registry';

export const OPENAPI_FILE = 'openapi/openapi.yaml';

/** Builds the OpenAPI 3.0 document from every registered module. Deterministic. */
export function buildOpenApiDocument() {
  const registry = createRegistry();
  for (const module of modules) module.registerOpenApi?.(registry);

  return new OpenApiGeneratorV3(registry.definitions).generateDocument({
    openapi: '3.0.3',
    info: {
      title: 'CCTV CRM API',
      version: '1.0.0',
      description:
        'CCTV operations + workforce attendance CRM. Generated from the Zod schemas of each module — ' +
        'do not edit by hand; run `npm run openapi:generate`.\n\n' +
        'Envelopes: single resource `{ data }`, list `{ data, meta }`, error `{ error: { code, message, requestId, details } }`. ' +
        'Browser sessions use cookies (`cctv_at`, `cctv_rt`, `cctv_csrf`); every POST/PUT/PATCH/DELETE under /api/v1 ' +
        'must send `X-CSRF-Token` equal to the `cctv_csrf` cookie.',
    },
    servers: [{ url: 'http://localhost:4000', description: 'Local development' }],
  });
}

/** The document as YAML with LF line endings (the exact content of openapi/openapi.yaml). */
export function renderOpenApiYaml(): string {
  const header = '# GENERATED FILE — do not edit. Run `npm run openapi:generate`.\n';
  return header + stringify(buildOpenApiDocument(), { lineWidth: 0, aliasDuplicateObjects: false });
}
