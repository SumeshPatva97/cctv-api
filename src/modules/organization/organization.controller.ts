import type { RequestHandler } from 'express';
import { getPrincipal } from '../../common/auth/middleware';
import { single, validatedBody } from '../../common/validation';
import type { UpdateOrganizationBody } from './organization.schema';
import * as service from './organization.service';

export const get: RequestHandler = async (req, res) => {
  res.json(single(await service.getOrganization(getPrincipal(req))));
};

export const update: RequestHandler = async (req, res) => {
  const organization = await service.updateOrganization(
    getPrincipal(req),
    validatedBody<UpdateOrganizationBody>(req),
  );
  res.json(single(organization));
};
