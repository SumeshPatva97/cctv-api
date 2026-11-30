import type { RequestHandler } from 'express';
import { getPrincipal } from '../../common/auth/middleware';
import { single, validatedBody, validatedParams, validatedQuery } from '../../common/validation';
import type { CreateSiteBody, ListSitesQuery, SiteParams, UpdateSiteBody } from './sites.schema';
import * as service from './sites.service';

export const list: RequestHandler = async (req, res) => {
  res.json(await service.listSites(getPrincipal(req), validatedQuery<ListSitesQuery>(req)));
};

export const get: RequestHandler = async (req, res) => {
  res.json(single(await service.getSite(getPrincipal(req), validatedParams<SiteParams>(req).siteId)));
};

export const create: RequestHandler = async (req, res) => {
  const site = await service.createSite(getPrincipal(req), validatedBody<CreateSiteBody>(req));
  res.status(201).json(single(site));
};

export const update: RequestHandler = async (req, res) => {
  const site = await service.updateSite(
    getPrincipal(req),
    validatedParams<SiteParams>(req).siteId,
    validatedBody<UpdateSiteBody>(req),
  );
  res.json(single(site));
};
