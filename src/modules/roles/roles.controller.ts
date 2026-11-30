import type { RequestHandler } from 'express';
import { getPrincipal } from '../../common/auth/middleware';
import { single, validatedBody, validatedParams, validatedQuery } from '../../common/validation';
import type { CreateRoleBody, ListRolesQuery, RoleParams, UpdateRoleBody } from './roles.schema';
import * as service from './roles.service';

export const list: RequestHandler = async (req, res) => {
  res.json(await service.listRoles(getPrincipal(req), validatedQuery<ListRolesQuery>(req)));
};

export const get: RequestHandler = async (req, res) => {
  res.json(single(await service.getRole(getPrincipal(req), validatedParams<RoleParams>(req).roleId)));
};

export const create: RequestHandler = async (req, res) => {
  const role = await service.createRole(getPrincipal(req), validatedBody<CreateRoleBody>(req));
  res.status(201).json(single(role));
};

export const update: RequestHandler = async (req, res) => {
  const role = await service.updateRole(
    getPrincipal(req),
    validatedParams<RoleParams>(req).roleId,
    validatedBody<UpdateRoleBody>(req),
  );
  res.json(single(role));
};

export const remove: RequestHandler = async (req, res) => {
  await service.deleteRole(getPrincipal(req), validatedParams<RoleParams>(req).roleId);
  res.status(204).end();
};
