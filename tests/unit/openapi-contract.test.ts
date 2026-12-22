import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { buildOpenApiDocument } from '../../src/openapi/document';
import * as C from '../helpers/contract';
import { list, single } from '../helpers/contract';

/**
 * openapi/openapi.yaml feeds the web application's generated types, so it has to say exactly
 * what docs/API-CONTRACT.md says. This suite compares the generated document — structurally,
 * without a database — with
 *   - the response shapes of tests/helpers/contract.ts (transcribed by hand from the contract;
 *     the same shapes the live responses are checked against in contract-conformance.test.ts),
 *   - the request bodies and query parameters transcribed below from the contract's tables.
 * A field that is missing, extra, of another type, nullable on one side only, optional on one
 * side only, or an enum with other members fails the test and names the place.
 */

type Json = Record<string, unknown>;
const document = buildOpenApiDocument() as unknown as {
  paths: Record<string, Record<string, Operation>>;
  components: { schemas: Record<string, Json> };
};
type Operation = {
  operationId?: string;
  parameters?: Array<{ name: string; in: string; required?: boolean; schema: Json }>;
  requestBody?: { content: Record<string, { schema: Json }> };
  responses: Record<string, { content?: Record<string, { schema: Json }> }>;
};

// ───────────────────────── one structural form for both sides ─────────────────────────

type Shape =
  | { kind: 'unknown'; nullable: boolean }
  | { kind: 'string' | 'number' | 'boolean'; nullable: boolean; values?: string[] }
  | { kind: 'array'; nullable: boolean; items: Shape }
  | { kind: 'object'; nullable: boolean; fields: Record<string, { shape: Shape; required: boolean }> }
  | { kind: 'map'; nullable: boolean }
  | { kind: 'union'; nullable: boolean; options: Shape[] };

const withNullable = (shape: Shape, nullable: boolean): Shape => ({
  ...shape,
  nullable: shape.nullable || nullable,
});

/** A Zod schema of tests/helpers/contract.ts. */
function fromZod(schema: z.ZodTypeAny): Shape {
  if (schema instanceof z.ZodNullable) return withNullable(fromZod(schema.unwrap() as z.ZodTypeAny), true);
  if (schema instanceof z.ZodOptional) return fromZod(schema.unwrap() as z.ZodTypeAny);
  if (schema instanceof z.ZodString) return { kind: 'string', nullable: false };
  if (schema instanceof z.ZodNumber) return { kind: 'number', nullable: false };
  if (schema instanceof z.ZodBoolean) return { kind: 'boolean', nullable: false };
  if (schema instanceof z.ZodEnum) {
    return { kind: 'string', nullable: false, values: [...(schema.options as string[])].sort() };
  }
  if (schema instanceof z.ZodLiteral) {
    const value = schema.value as unknown;
    const kind = typeof value === 'boolean' ? 'boolean' : typeof value === 'number' ? 'number' : 'string';
    return { kind, nullable: false, values: [String(value)] };
  }
  if (schema instanceof z.ZodArray) {
    return { kind: 'array', nullable: false, items: fromZod(schema.element as z.ZodTypeAny) };
  }
  if (schema instanceof z.ZodRecord) return { kind: 'map', nullable: false };
  if (schema instanceof z.ZodObject) {
    const fields: Record<string, { shape: Shape; required: boolean }> = {};
    for (const [name, field] of Object.entries(schema.shape as Record<string, z.ZodTypeAny>)) {
      fields[name] = { shape: fromZod(field), required: !(field instanceof z.ZodOptional) };
    }
    return { kind: 'object', nullable: false, fields };
  }
  if (schema instanceof z.ZodDiscriminatedUnion || schema instanceof z.ZodUnion) {
    return { kind: 'union', nullable: false, options: (schema.options as z.ZodTypeAny[]).map(fromZod) };
  }
  if (schema instanceof z.ZodUnknown || schema instanceof z.ZodAny)
    return { kind: 'unknown', nullable: true };
  throw new Error(`Unsupported contract schema: ${(schema._def as { typeName: string }).typeName}`);
}

/** A schema object of the generated document (`$ref`, `allOf`, `oneOf`/`anyOf` resolved). */
function fromOpenApi(schema: Json): Shape {
  const nullable = schema.nullable === true;
  if (typeof schema.$ref === 'string') {
    const name = schema.$ref.replace('#/components/schemas/', '');
    const target = document.components.schemas[name];
    if (!target) throw new Error(`Dangling reference ${schema.$ref}`);
    return withNullable(fromOpenApi(target), nullable);
  }
  if (Array.isArray(schema.allOf)) {
    const parts = (schema.allOf as Json[]).map(fromOpenApi);
    const fields: Record<string, { shape: Shape; required: boolean }> = {};
    for (const part of parts) {
      if (part.kind !== 'object') return withNullable(parts[0] as Shape, nullable);
      Object.assign(fields, part.fields);
    }
    return { kind: 'object', nullable: nullable || parts.some((part) => part.nullable), fields };
  }
  const alternatives = (schema.oneOf ?? schema.anyOf) as Json[] | undefined;
  if (Array.isArray(alternatives)) return { kind: 'union', nullable, options: alternatives.map(fromOpenApi) };

  const values = Array.isArray(schema.enum) ? (schema.enum as unknown[]).map(String).sort() : undefined;
  switch (schema.type) {
    case 'string':
      return { kind: 'string', nullable, ...(values ? { values } : {}) };
    case 'integer':
    case 'number':
      return { kind: 'number', nullable, ...(values ? { values } : {}) };
    case 'boolean':
      return { kind: 'boolean', nullable, ...(values ? { values } : {}) };
    case 'array':
      return { kind: 'array', nullable, items: fromOpenApi((schema.items ?? {}) as Json) };
    case 'object': {
      if (!schema.properties) return { kind: 'map', nullable };
      const required = new Set((schema.required ?? []) as string[]);
      const fields: Record<string, { shape: Shape; required: boolean }> = {};
      for (const [name, field] of Object.entries(schema.properties as Record<string, Json>)) {
        fields[name] = { shape: fromOpenApi(field), required: required.has(name) };
      }
      return { kind: 'object', nullable, fields };
    }
    default:
      return { kind: 'unknown', nullable: true };
  }
}

/** Every place where the document says something else than the contract. */
function differences(contract: Shape, actual: Shape, at: string): string[] {
  // `unknown` in the contract: the document may be (and should be) more specific.
  if (contract.kind === 'unknown') return [];
  if (actual.kind === 'unknown')
    return [`${at}: the document allows any value, the contract says ${contract.kind}`];
  // A map in the contract (`details[]` of an error) is any object, described or not.
  if (contract.kind === 'map' && actual.kind === 'object') return [];
  if (contract.kind !== actual.kind) return [`${at}: contract ${contract.kind}, document ${actual.kind}`];

  const found: string[] = [];
  if (contract.nullable !== actual.nullable) {
    found.push(
      `${at}: ${contract.nullable ? 'nullable in the contract only' : 'nullable in the document only'}`,
    );
  }
  if ('values' in contract && contract.values) {
    const documented = 'values' in actual ? actual.values : undefined;
    if (!documented)
      found.push(`${at}: the contract lists ${contract.values.join(' | ')}, the document has no enum`);
    else if (documented.join('|') !== contract.values.join('|')) {
      found.push(`${at}: contract ${contract.values.join(' | ')}, document ${documented.join(' | ')}`);
    }
  }
  if (contract.kind === 'array' && actual.kind === 'array') {
    found.push(...differences(contract.items, actual.items, `${at}[]`));
  }
  if (contract.kind === 'object' && actual.kind === 'object') {
    for (const [name, field] of Object.entries(contract.fields)) {
      const other = actual.fields[name];
      if (!other) found.push(`${at}.${name}: missing in the document`);
      else {
        if (field.required !== other.required) {
          found.push(`${at}.${name}: ${field.required ? 'always present' : 'optional'} in the contract only`);
        }
        found.push(...differences(field.shape, other.shape, `${at}.${name}`));
      }
    }
    for (const name of Object.keys(actual.fields)) {
      if (!contract.fields[name]) found.push(`${at}.${name}: not in the contract`);
    }
  }
  if (contract.kind === 'union' && actual.kind === 'union') {
    if (contract.options.length !== actual.options.length) {
      found.push(
        `${at}: ${contract.options.length} alternatives in the contract, ${actual.options.length} in the document`,
      );
    } else {
      // Alternatives are matched by their discriminator (`type`) when they have one.
      const tag = (shape: Shape): string | undefined => {
        if (shape.kind !== 'object') return undefined;
        const type = shape.fields.type?.shape;
        return type && 'values' in type ? type.values?.[0] : undefined;
      };
      contract.options.forEach((option, index) => {
        const wanted = tag(option);
        const match =
          (wanted === undefined
            ? undefined
            : actual.options.find((candidate) => tag(candidate) === wanted)) ?? actual.options[index];
        found.push(...differences(option, match as Shape, `${at}<${tag(option) ?? index}>`));
      });
    }
  }
  return found;
}

const operation = (method: string, path: string): Operation => {
  const found = document.paths[path]?.[method];
  if (!found) throw new Error(`The document has no ${method.toUpperCase()} ${path}`);
  return found;
};
const jsonSchemaOf = (content: Record<string, { schema: Json }> | undefined): Json | undefined =>
  content?.['application/json']?.schema;

// ───────────────────────── responses (§2–§7, §10) ─────────────────────────

const API = '/api/v1';
const NO_CONTENT = null;
const Today = single(C.AttendanceToday);
const Correction = single(C.CorrectionRequest);

const RESPONSES: Array<[method: string, path: string, status: number, body: z.ZodTypeAny | null]> = [
  // §10
  ['get', '/health/live', 200, C.HealthLive],
  ['get', '/health/ready', 200, C.HealthReady],
  // §2
  ['get', `${API}/auth/csrf`, 200, single(C.CsrfToken)],
  ['post', `${API}/auth/login`, 200, single(z.union([C.SessionUser, C.MfaChallenge]))],
  ['post', `${API}/auth/mfa/verify`, 200, single(C.SessionUser)],
  ['post', `${API}/auth/refresh`, 200, single(C.SessionUser)],
  ['post', `${API}/auth/logout`, 204, NO_CONTENT],
  ['get', `${API}/auth/me`, 200, single(C.Me)],
  ['post', `${API}/auth/change-password`, 204, NO_CONTENT],
  ['post', `${API}/auth/mfa/setup`, 200, single(C.MfaSetup)],
  ['post', `${API}/auth/mfa/enable`, 204, NO_CONTENT],
  ['post', `${API}/auth/mfa/disable`, 204, NO_CONTENT],
  // §4
  ['get', `${API}/organization`, 200, single(C.Organization)],
  ['patch', `${API}/organization`, 200, single(C.Organization)],
  ['get', `${API}/sites`, 200, list(C.Site)],
  ['post', `${API}/sites`, 201, single(C.Site)],
  ['get', `${API}/sites/{siteId}`, 200, single(C.Site)],
  ['patch', `${API}/sites/{siteId}`, 200, single(C.Site)],
  ['get', `${API}/users`, 200, list(C.User)],
  ['post', `${API}/users`, 201, single(C.User)],
  ['get', `${API}/users/{userId}`, 200, single(C.User)],
  ['patch', `${API}/users/{userId}`, 200, single(C.User)],
  ['post', `${API}/users/{userId}/reset-password`, 204, NO_CONTENT],
  ['post', `${API}/users/{userId}/reset-mfa`, 204, NO_CONTENT],
  ['post', `${API}/users/{userId}/revoke-sessions`, 204, NO_CONTENT],
  ['get', `${API}/roles`, 200, list(C.Role)],
  ['post', `${API}/roles`, 201, single(C.Role)],
  ['get', `${API}/roles/{roleId}`, 200, single(C.Role)],
  ['patch', `${API}/roles/{roleId}`, 200, single(C.Role)],
  ['delete', `${API}/roles/{roleId}`, 204, NO_CONTENT],
  ['get', `${API}/permissions`, 200, single(C.Permission.array())],
  // §5
  ['get', `${API}/departments`, 200, list(C.Department)],
  ['post', `${API}/departments`, 201, single(C.Department)],
  ['get', `${API}/departments/{departmentId}`, 200, single(C.Department)],
  ['patch', `${API}/departments/{departmentId}`, 200, single(C.Department)],
  ['delete', `${API}/departments/{departmentId}`, 204, NO_CONTENT],
  ['get', `${API}/employees`, 200, list(C.Employee)],
  ['post', `${API}/employees`, 201, single(C.Employee)],
  ['get', `${API}/employees/me`, 200, single(C.Employee)],
  ['get', `${API}/employees/{employeeId}`, 200, single(C.Employee)],
  ['patch', `${API}/employees/{employeeId}`, 200, single(C.Employee)],
  ['get', `${API}/employees/{employeeId}/shift-assignments`, 200, single(C.ShiftAssignment.array())],
  ['post', `${API}/employees/{employeeId}/shift-assignments`, 201, single(C.ShiftAssignment)],
  ['delete', `${API}/employees/{employeeId}/shift-assignments/{assignmentId}`, 204, NO_CONTENT],
  ['get', `${API}/shifts`, 200, list(C.Shift)],
  ['post', `${API}/shifts`, 201, single(C.Shift)],
  ['get', `${API}/shifts/{shiftId}`, 200, single(C.Shift)],
  ['patch', `${API}/shifts/{shiftId}`, 200, single(C.Shift)],
  ['delete', `${API}/shifts/{shiftId}`, 204, NO_CONTENT],
  // §6
  ['get', `${API}/attendance/me/today`, 200, Today],
  ['get', `${API}/attendance/me`, 200, list(C.AttendanceDay)],
  ['get', `${API}/attendance/me/summary`, 200, single(C.AttendanceSummary)],
  ['post', `${API}/attendance/check-in`, 201, Today],
  ['post', `${API}/attendance/check-out`, 200, Today],
  ['post', `${API}/attendance/breaks/start`, 201, Today],
  ['post', `${API}/attendance/breaks/end`, 200, Today],
  ['get', `${API}/attendance`, 200, list(C.AttendanceDay)],
  ['get', `${API}/attendance/{attendanceId}`, 200, single(C.AttendanceDayDetail)],
  ['post', `${API}/attendance/adjustments`, 201, single(C.AttendanceDayDetail)],
  ['get', `${API}/attendance/corrections`, 200, list(C.CorrectionRequest)],
  ['get', `${API}/attendance/corrections/{id}`, 200, Correction],
  ['post', `${API}/attendance/corrections`, 201, Correction],
  ['post', `${API}/attendance/corrections/{id}/approve`, 200, Correction],
  ['post', `${API}/attendance/corrections/{id}/reject`, 200, Correction],
  ['post', `${API}/attendance/corrections/{id}/cancel`, 200, Correction],
  // §7
  ['get', `${API}/dashboard/summary`, 200, single(C.DashboardSummary)],
  ['get', `${API}/reports/attendance`, 200, list(C.AttendanceReportRow, C.attendanceReportMeta)],
  ['get', `${API}/reports/working-hours`, 200, list(C.WorkingHoursRow)],
  ['get', `${API}/reports/camera-health`, 200, list(C.CameraHealthRow)],
  ['get', `${API}/audit-logs`, 200, list(C.AuditLog)],
];

// ───────────────────────── requests (transcribed from the contract's tables) ─────────────────────────

/** `name` required · `name?` optional · `name|null` may be sent as null (always optional in a PATCH). */
type Fields = string[];
const PAGING = ['page', 'pageSize', 'sort', 'q'];

const BODIES: Array<[method: string, path: string, fields: Fields]> = [
  ['post', '/auth/login', ['email', 'password']],
  ['post', '/auth/mfa/verify', ['mfaToken', 'code']],
  ['post', '/auth/change-password', ['currentPassword', 'newPassword']],
  ['post', '/auth/mfa/enable', ['code']],
  ['post', '/auth/mfa/disable', ['password', 'code']],
  ['patch', '/organization', ['name?', 'timezone?', 'settings?']],
  ['post', '/sites', ['name', 'address?|null', 'timezone?|null']],
  ['patch', '/sites/{siteId}', ['name?', 'address?|null', 'timezone?|null', 'status?']],
  ['post', '/users', ['email', 'fullName', 'password', 'roles', 'employeeId?|null']],
  ['patch', '/users/{userId}', ['fullName?', 'status?', 'roles?', 'employeeId?|null']],
  ['post', '/users/{userId}/reset-password', ['newPassword']],
  ['post', '/roles', ['name', 'description?|null', 'dataScope', 'isPrivileged?', 'permissions']],
  ['patch', '/roles/{roleId}', ['name?', 'description?|null', 'dataScope?', 'isPrivileged?', 'permissions?']],
  ['post', '/departments', ['name', 'description?|null', 'siteId?|null', 'managerEmployeeId?|null']],
  [
    'patch',
    '/departments/{departmentId}',
    ['name?', 'description?|null', 'siteId?|null', 'managerEmployeeId?|null', 'status?'],
  ],
  [
    'post',
    '/employees',
    [
      'employeeCode',
      'firstName',
      'lastName',
      'email?|null',
      'phone?|null',
      'jobTitle?|null',
      'departmentId?|null',
      'managerId?|null',
      'siteId?|null',
      'hireDate?|null',
      'status?',
    ],
  ],
  [
    'patch',
    '/employees/{employeeId}',
    [
      'employeeCode?',
      'firstName?',
      'lastName?',
      'email?|null',
      'phone?|null',
      'jobTitle?|null',
      'departmentId?|null',
      'managerId?|null',
      'siteId?|null',
      'hireDate?|null',
      'status?',
      'terminationDate?|null',
      'userId?|null',
    ],
  ],
  ['post', '/employees/{employeeId}/shift-assignments', ['shiftId', 'effectiveFrom', 'effectiveTo?|null']],
  [
    'post',
    '/shifts',
    ['name', 'startLocalTime', 'endLocalTime', 'workDays', 'lateGraceMinutes?', 'breakPolicy?'],
  ],
  [
    'patch',
    '/shifts/{shiftId}',
    [
      'name?',
      'startLocalTime?',
      'endLocalTime?',
      'workDays?',
      'lateGraceMinutes?',
      'breakPolicy?',
      'status?',
    ],
  ],
  ['post', '/attendance/check-in', ['clientTime?', 'siteId?', 'note?']],
  ['post', '/attendance/check-out', ['clientTime?', 'note?']],
  ['post', '/attendance/breaks/start', ['breakType?', 'clientTime?']],
  ['post', '/attendance/breaks/end', ['clientTime?']],
  ['post', '/attendance/adjustments', ['employeeId', 'change', 'reason']],
  ['post', '/attendance/corrections', ['localWorkDate', 'change', 'reason']],
  ['post', '/attendance/corrections/{id}/approve', ['note?']],
  ['post', '/attendance/corrections/{id}/reject', ['note']],
  ['post', '/reports/exports', ['report', 'filters']],
];

/** Query parameters the contract names, per list/report endpoint (paging parameters apart). */
const QUERIES: Array<[path: string, parameters: string[], required?: string[]]> = [
  ['/sites', ['status', 'q']],
  ['/users', ['q', 'status', 'roleId']],
  ['/roles', []],
  ['/departments', ['q', 'status', 'siteId']],
  ['/employees', ['q', 'status', 'departmentId', 'siteId', 'managerId']],
  ['/shifts', ['q', 'status']],
  ['/attendance/me', ['from', 'to']],
  ['/attendance/me/summary', ['from', 'to']],
  ['/attendance', ['from', 'to', 'employeeId', 'departmentId', 'siteId', 'status', 'isLate', 'flagged', 'q']],
  ['/attendance/corrections', ['scope', 'status', 'employeeId', 'from', 'to']],
  ['/dashboard/summary', ['date']],
  ['/reports/attendance', ['from', 'to', 'employeeId', 'departmentId', 'siteId', 'status'], ['from', 'to']],
  [
    '/reports/working-hours',
    ['from', 'to', 'employeeId', 'departmentId', 'siteId', 'status'],
    ['from', 'to'],
  ],
  ['/reports/camera-health', ['from', 'to', 'siteId'], ['from', 'to']],
  ['/audit-logs', ['from', 'to', 'actorUserId', 'action', 'entityType', 'entityId', 'q']],
];

/** Sort fields the contract names (§5–§7); other lists choose their own allowlist. */
const SORT_FIELDS: Record<string, string[]> = {
  '/employees': ['employeeCode', 'lastName', 'createdAt'],
  '/attendance': ['localWorkDate', 'netWorkSeconds'],
  '/audit-logs': ['createdAt'],
};

// ───────────────────────── the tests ─────────────────────────

describe('openapi.yaml agrees with docs/API-CONTRACT.md', () => {
  it('documents every response of §2–§7 and §10 with exactly the contract shape', () => {
    const problems: string[] = [];
    for (const [method, path, status, body] of RESPONSES) {
      const label = `${method.toUpperCase()} ${path} → ${status}`;
      const response = operation(method, path).responses[String(status)];
      if (!response) {
        problems.push(`${label}: status not documented`);
        continue;
      }
      const schema = jsonSchemaOf(response.content);
      if (body === NO_CONTENT) {
        if (response.content) problems.push(`${label}: a 204 must not document a body`);
        continue;
      }
      if (!schema) problems.push(`${label}: no application/json schema`);
      else problems.push(...differences(fromZod(body), fromOpenApi(schema), label));
    }
    expect(problems).toEqual([]);
  });

  it('covers every non-camera operation of the document', () => {
    const covered = new Set(RESPONSES.map(([method, path]) => `${method} ${path}`));
    covered.add(`post ${API}/reports/exports`); // text/csv, checked below
    const uncovered = Object.entries(document.paths)
      .flatMap(([path, item]) => Object.keys(item).map((method) => `${method} ${path}`))
      .filter((key) => !/\/(cameras|stream-sessions|internal)\b/.test(key) && !covered.has(key));
    expect(uncovered).toEqual([]);
  });

  it('documents the CSV export as text/csv and the readiness failure as its own body', () => {
    const exported = operation('post', `${API}/reports/exports`).responses['200'];
    expect(Object.keys(exported?.content ?? {})).toEqual(['text/csv']);
    const unavailable = jsonSchemaOf(operation('get', '/health/ready').responses['503']?.content);
    expect(fromOpenApi(unavailable as Json)).toMatchObject({
      fields: { status: { shape: { values: ['unavailable'] } } },
    });
  });

  it('documents every error answer with the error envelope of §1', () => {
    const problems: string[] = [];
    const envelope = fromZod(C.errorEnvelope);
    for (const [path, item] of Object.entries(document.paths)) {
      for (const [method, op] of Object.entries(item)) {
        for (const [status, response] of Object.entries(op.responses)) {
          if (Number(status) < 400 || (path === '/health/ready' && status === '503')) continue;
          if (path.startsWith('/internal/')) continue; // the gateway hook answers with an empty body
          const schema = jsonSchemaOf(response.content);
          const label = `${method.toUpperCase()} ${path} → ${status}`;
          if (!schema) problems.push(`${label}: no error schema`);
          else problems.push(...differences(envelope, fromOpenApi(schema), label));
        }
      }
    }
    expect([...new Set(problems)]).toEqual([]);
    // details[] is `{ path, message }` for validation errors and open for the other codes.
    const code = (
      document.components.schemas.ErrorResponse as { properties: { error: { properties: { code: Json } } } }
    ).properties.error.properties.code;
    expect(code.enum).toEqual(
      expect.arrayContaining(['VALIDATION_ERROR', 'INVALID_STATE_TRANSITION', 'ACCOUNT_LOCKED']),
    );
  });

  it('accepts exactly the request-body fields the contract lists', () => {
    const problems: string[] = [];
    for (const [method, path, fields] of BODIES) {
      const label = `${method.toUpperCase()} ${path}`;
      const schema = jsonSchemaOf(operation(method, `${API}${path}`).requestBody?.content);
      const described = schema ? fromOpenApi(schema) : undefined;
      // A body that depends on a discriminator (the export's `report`) is one object per case.
      const bodies = described?.kind === 'union' ? described.options : [described];
      for (const body of bodies) checkBody(label, method, fields, body, problems);
    }
    expect(problems).toEqual([]);
  });

  function checkBody(
    label: string,
    method: string,
    fields: Fields,
    body: Shape | undefined,
    problems: string[],
  ): void {
    {
      if (!body || body.kind !== 'object') {
        problems.push(`${label}: no object request body`);
        return;
      }
      const expected = new Map(
        fields.map((field) => {
          const name = field.replace(/[?]|\|null/g, '');
          return [name, { required: !field.includes('?'), nullable: field.endsWith('|null') }] as const;
        }),
      );
      for (const [name, rule] of expected) {
        const field = body.fields[name];
        if (!field) problems.push(`${label}: "${name}" is not accepted`);
        else {
          if (field.required !== rule.required) {
            problems.push(`${label}: "${name}" should be ${rule.required ? 'required' : 'optional'}`);
          }
          // Create bodies may refuse null (omit the field instead); a PATCH must accept it (§9a).
          if (method === 'patch' && rule.nullable && !field.shape.nullable) {
            problems.push(`${label}: "${name}" must accept null`);
          }
          if (!rule.nullable && field.shape.nullable)
            problems.push(`${label}: "${name}" should not accept null`);
        }
      }
      for (const name of Object.keys(body.fields)) {
        if (!expected.has(name)) problems.push(`${label}: "${name}" is not in the contract`);
      }
    }
  }

  it('accepts the query parameters the contract names, and no others', () => {
    const problems: string[] = [];
    for (const [path, names, required = []] of QUERIES) {
      const parameters = (operation('get', `${API}${path}`).parameters ?? []).filter(
        (parameter) => parameter.in === 'query',
      );
      const documented = new Map(parameters.map((parameter) => [parameter.name, parameter]));
      for (const name of names) {
        if (!documented.has(name)) problems.push(`GET ${path}: "${name}" is not accepted`);
      }
      for (const parameter of parameters) {
        if (!names.includes(parameter.name) && !PAGING.includes(parameter.name)) {
          problems.push(`GET ${path}: "${parameter.name}" is not in the contract`);
        }
        if (Boolean(parameter.required) !== required.includes(parameter.name)) {
          problems.push(
            `GET ${path}: "${parameter.name}" should be ${required.includes(parameter.name) ? 'required' : 'optional'}`,
          );
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it('types `sort` as an enum of the allowed "field:direction" values', () => {
    for (const [path, item] of Object.entries(document.paths)) {
      const sort = item.get?.parameters?.find(
        (parameter) => parameter.in === 'query' && parameter.name === 'sort',
      );
      if (!sort) continue;
      const values = sort.schema.enum as string[] | undefined;
      expect(values, `GET ${path}`).toBeDefined();
      expect(
        (values ?? []).every((value) => /^[A-Za-z]+:(asc|desc)$/.test(value)),
        `GET ${path}`,
      ).toBe(true);
      const fields = SORT_FIELDS[path.replace(API, '')];
      if (fields) {
        expect(
          [...new Set((values ?? []).map((value) => value.split(':')[0]))].sort(),
          `GET ${path}`,
        ).toEqual([...fields].sort());
      }
    }
  });
});

describe('openapi.yaml is usable for code generation', () => {
  const operations = Object.entries(document.paths).flatMap(([path, item]) =>
    Object.entries(item).map(([method, op]) => ({ label: `${method.toUpperCase()} ${path}`, op })),
  );

  it('gives every operation a unique camelCase operationId', () => {
    const ids = operations.map(({ op }) => op.operationId);
    expect(operations.filter(({ op }) => !/^[a-z][A-Za-z0-9]+$/.test(op.operationId ?? ''))).toEqual([]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(expect.arrayContaining(['login', 'checkIn', 'listEmployees', 'getDashboardSummary']));
  });

  it('never makes a component nullable, and never expresses "nullable reference" as allOf[$ref, nullable]', () => {
    const nullableComponents = Object.entries(document.components.schemas)
      .filter(([, schema]) => schema.nullable === true)
      .map(([name]) => name);
    expect(nullableComponents).toEqual([]);

    const loose: string[] = [];
    const walk = (node: unknown, at: string): void => {
      if (Array.isArray(node)) return node.forEach((item, index) => walk(item, `${at}[${index}]`));
      if (typeof node !== 'object' || node === null) return;
      const schema = node as Json;
      if (
        Array.isArray(schema.allOf) &&
        (schema.allOf as Json[]).some((part) => part.nullable === true && !part.type && !part.$ref)
      ) {
        loose.push(at);
      }
      for (const [key, value] of Object.entries(schema)) walk(value, `${at}.${key}`);
    };
    walk(document, '#');
    expect(loose).toEqual([]);
  });

  it('has no untyped ("any") schema in a non-camera response', () => {
    const untyped: string[] = [];
    const seen = new Set<Json>();
    const walk = (schema: Json, at: string): void => {
      if (seen.has(schema)) return;
      seen.add(schema);
      if (typeof schema.$ref === 'string') {
        const name = schema.$ref.replace('#/components/schemas/', '');
        return walk(document.components.schemas[name] as Json, `#${name}`);
      }
      const composed = [
        ...((schema.allOf ?? []) as Json[]),
        ...((schema.oneOf ?? []) as Json[]),
        ...((schema.anyOf ?? []) as Json[]),
      ];
      if (!schema.type && composed.length === 0) untyped.push(at);
      composed.forEach((part, index) => walk(part, `${at}/${index}`));
      if (schema.items) walk(schema.items as Json, `${at}[]`);
      for (const [name, field] of Object.entries((schema.properties ?? {}) as Record<string, Json>)) {
        walk(field, `${at}.${name}`);
      }
    };
    for (const { label, op } of operations) {
      if (/\/(cameras|stream-sessions|internal)\b/.test(label)) continue;
      for (const [status, response] of Object.entries(op.responses)) {
        const schema = jsonSchemaOf(response.content);
        if (schema) walk(schema, `${label} → ${status}`);
      }
    }
    expect(untyped).toEqual([]);
  });
});
