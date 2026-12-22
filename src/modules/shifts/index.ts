import { registerApiPath, type OpenAPIRegistry } from '../../openapi/registry';
import type { ModuleDefinition } from '../module.types';
import { shiftsRouter } from './shifts.routes';
import {
  createShiftBodySchema,
  listShiftsQuerySchema,
  shiftParamsSchema,
  shiftSchema,
  updateShiftBodySchema,
} from './shifts.schema';

const tags = ['Shifts'];
const read = ['shifts:read', 'employees:read'];

function registerOpenApi(registry: OpenAPIRegistry): void {
  registerApiPath(registry, {
    method: 'get',
    path: '/shifts',
    operationId: 'listShifts',
    tags,
    summary: 'List shifts',
    description: 'Also readable with `employees:read` (shift picker).',
    auth: 'session',
    permission: read,
    request: { query: listShiftsQuerySchema },
    response: { status: 200, list: shiftSchema },
  });
  registerApiPath(registry, {
    method: 'post',
    path: '/shifts',
    operationId: 'createShift',
    tags,
    summary: 'Create a shift',
    description:
      'When `endLocalTime` <= `startLocalTime` the shift is overnight and ends on the next local day.',
    auth: 'session',
    permission: 'shifts:manage',
    request: { body: createShiftBodySchema },
    response: { status: 201, data: shiftSchema },
    errors: ['CONFLICT'],
  });
  registerApiPath(registry, {
    method: 'get',
    path: '/shifts/{shiftId}',
    operationId: 'getShift',
    tags,
    summary: 'Get a shift',
    auth: 'session',
    permission: read,
    request: { params: shiftParamsSchema },
    response: { status: 200, data: shiftSchema },
  });
  registerApiPath(registry, {
    method: 'patch',
    path: '/shifts/{shiftId}',
    operationId: 'updateShift',
    tags,
    summary: 'Update, archive or restore a shift',
    auth: 'session',
    permission: 'shifts:manage',
    request: { params: shiftParamsSchema, body: updateShiftBodySchema },
    response: { status: 200, data: shiftSchema },
    errors: ['CONFLICT'],
  });
  registerApiPath(registry, {
    method: 'delete',
    path: '/shifts/{shiftId}',
    operationId: 'archiveShift',
    tags,
    summary: 'Archive a shift (409 while it has current or future assignments)',
    auth: 'session',
    permission: 'shifts:manage',
    request: { params: shiftParamsSchema },
    response: { status: 204 },
    errors: ['CONFLICT'],
  });
}

export const shiftsModule: ModuleDefinition = {
  name: 'shifts',
  basePath: '/shifts',
  router: shiftsRouter,
  registerOpenApi,
};
