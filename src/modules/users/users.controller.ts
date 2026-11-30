import type { RequestHandler } from 'express';
import { getPrincipal } from '../../common/auth/middleware';
import { single, validatedBody, validatedParams, validatedQuery } from '../../common/validation';
import type {
  CreateUserBody,
  ListUsersQuery,
  ResetPasswordBody,
  UpdateUserBody,
  UserParams,
} from './users.schema';
import * as service from './users.service';

export const list: RequestHandler = async (req, res) => {
  res.json(await service.listUsers(getPrincipal(req), validatedQuery<ListUsersQuery>(req)));
};

export const get: RequestHandler = async (req, res) => {
  res.json(single(await service.getUser(getPrincipal(req), validatedParams<UserParams>(req).userId)));
};

export const create: RequestHandler = async (req, res) => {
  const user = await service.createUser(getPrincipal(req), validatedBody<CreateUserBody>(req));
  res.status(201).json(single(user));
};

export const update: RequestHandler = async (req, res) => {
  const user = await service.updateUser(
    getPrincipal(req),
    validatedParams<UserParams>(req).userId,
    validatedBody<UpdateUserBody>(req),
  );
  res.json(single(user));
};

export const resetPassword: RequestHandler = async (req, res) => {
  await service.resetPassword(
    getPrincipal(req),
    validatedParams<UserParams>(req).userId,
    validatedBody<ResetPasswordBody>(req),
  );
  res.status(204).end();
};

export const resetMfa: RequestHandler = async (req, res) => {
  await service.resetMfa(getPrincipal(req), validatedParams<UserParams>(req).userId);
  res.status(204).end();
};

export const revokeSessions: RequestHandler = async (req, res) => {
  await service.revokeSessions(getPrincipal(req), validatedParams<UserParams>(req).userId);
  res.status(204).end();
};
