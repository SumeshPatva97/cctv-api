import { OpenApiGeneratorV3, zodToOpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { stringify } from 'yaml';
import type { ZodTypeAny } from '../common/validation/zod';
import { modules } from '../modules';
import { createRegistry } from './registry';

export const OPENAPI_FILE = 'openapi/openapi.yaml';

type RegistryDefinitions = ReturnType<typeof createRegistry>['definitions'];
type JsonObject = Record<string, unknown>;

const isZodSchema = (value: unknown): value is ZodTypeAny =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as { safeParse?: unknown }).safeParse === 'function';

/** The `.openapi()` bookkeeping of exactly this schema instance (name, parent of an `.extend()`). */
const openApiInternals = (schema: ZodTypeAny) => zodToOpenAPIRegistry.get(schema)?._internal;

/** The schemas a Zod schema is built from (one level down). */
function childSchemas(schema: ZodTypeAny): ZodTypeAny[] {
  const def = schema._zod.def as unknown as Record<string, unknown> & { type: string };
  const found: unknown[] = [openApiInternals(schema)?.extendedFrom?.schema];
  switch (def.type) {
    case 'object':
      found.push(...Object.values(def.shape as Record<string, ZodTypeAny>), def.catchall);
      break;
    case 'union':
      // includes discriminated unions
      found.push(...(def.options as ZodTypeAny[]));
      break;
    case 'tuple':
      found.push(...(def.items as ZodTypeAny[]), def.rest);
      break;
    case 'lazy':
      found.push((def.getter as () => ZodTypeAny)());
      break;
    default:
      // array: element · optional / nullable / default / prefault / catch / readonly / promise:
      // innerType · intersection: left, right · record / map: keyType, valueType · set:
      // valueType · pipe (transform, preprocess): in, out
      found.push(
        def.element,
        def.innerType,
        def.left,
        def.right,
        def.keyType,
        def.valueType,
        def.in,
        def.out,
      );
  }
  return found.filter(isZodSchema);
}

/**
 * Every schema named with `.openapi('Name')` that the registered paths use, dependencies first.
 *
 * They are generated before the paths, each from its own definition. Left to itself the
 * generator creates a component from the first place it meets the schema — and when that place
 * is `schema.nullable()`, the COMPONENT becomes nullable (`AttendanceDay | null` in every list)
 * while the property that is actually nullable is a bare `$ref`.
 */
function namedSchemas(definitions: RegistryDefinitions): ZodTypeAny[] {
  const ordered: ZodTypeAny[] = [];
  const names = new Set<string>();
  const seen = new Set<ZodTypeAny>();

  const visit = (schema: ZodTypeAny): void => {
    if (seen.has(schema)) return;
    seen.add(schema);
    for (const child of childSchemas(schema)) visit(child);
    const refId = openApiInternals(schema)?.refId;
    if (refId && !names.has(refId)) {
      names.add(refId);
      ordered.push(schema);
    }
  };
  const visitAll = (value: unknown, depth = 0): void => {
    if (isZodSchema(value)) visit(value);
    else if (typeof value === 'object' && value !== null && depth < 8) {
      for (const nested of Object.values(value)) visitAll(nested, depth + 1);
    }
  };

  for (const definition of definitions) {
    if (definition.type === 'schema') visit(definition.schema);
    else if (definition.type === 'route') visitAll(definition.route);
  }
  return ordered;
}

const REFERENCE_ANNOTATIONS = new Set(['nullable', 'description', 'example', 'deprecated', 'title']);

/**
 * `allOf: [{ $ref }, { nullable: true }]` (what the generator emits for a nullable reference)
 * says "any value" to most consumers — openapi-typescript renders it as `Ref & unknown`.
 * Rewritten to the OpenAPI 3.0 idiom `{ nullable: true, allOf: [{ $ref }] }` → `Ref | null`.
 */
function hoistReferenceAnnotations(node: unknown): void {
  if (Array.isArray(node)) {
    for (const item of node) hoistReferenceAnnotations(item);
    return;
  }
  if (typeof node !== 'object' || node === null) return;
  const schema = node as JsonObject;
  for (const value of Object.values(schema)) hoistReferenceAnnotations(value);

  const parts = schema.allOf;
  if (!Array.isArray(parts)) return;
  const references = parts.filter((part: JsonObject) => typeof part.$ref === 'string');
  const annotations = parts.filter((part: JsonObject) => typeof part.$ref !== 'string') as JsonObject[];
  const onlyAnnotations = annotations.every((part) =>
    Object.keys(part).every((key) => REFERENCE_ANNOTATIONS.has(key)),
  );
  if (references.length !== 1 || annotations.length === 0 || !onlyAnnotations) return;
  for (const part of annotations) Object.assign(schema, part);
  schema.allOf = references;
}

/** Fails the build on a missing or repeated `operationId` (generated clients key on it). */
function assertUniqueOperationIds(paths: Record<string, unknown>): void {
  const owners = new Map<string, string>();
  for (const [route, item] of Object.entries(paths)) {
    for (const [method, operation] of Object.entries(item as Record<string, { operationId?: string }>)) {
      const label = `${method.toUpperCase()} ${route}`;
      const id = operation.operationId;
      if (!id) throw new Error(`OpenAPI: ${label} has no operationId`);
      const other = owners.get(id);
      if (other) throw new Error(`OpenAPI: operationId "${id}" is used by ${other} and ${label}`);
      owners.set(id, label);
    }
  }
}

/** Builds the OpenAPI 3.0 document from every registered module. Deterministic. */
export function buildOpenApiDocument() {
  const registry = createRegistry();
  for (const module of modules) module.registerOpenApi?.(registry);

  const definitions = [...namedSchemas(registry.definitions), ...registry.definitions];
  const document = new OpenApiGeneratorV3(definitions).generateDocument({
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
  hoistReferenceAnnotations(document);
  assertUniqueOperationIds(document.paths);
  return document;
}

/** The document as YAML with LF line endings (the exact content of openapi/openapi.yaml). */
export function renderOpenApiYaml(): string {
  const header = '# GENERATED FILE — do not edit. Run `npm run openapi:generate`.\n';
  return header + stringify(buildOpenApiDocument(), { lineWidth: 0, aliasDuplicateObjects: false });
}
