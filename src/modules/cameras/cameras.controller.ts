import type { RequestHandler } from 'express';
import { getPrincipal } from '../../common/auth/middleware';
import { single, validatedBody, validatedParams, validatedQuery } from '../../common/validation';
import { issueStreamSession } from '../streaming/stream-sessions.service';
import type {
  CameraParams,
  CreateCameraBody,
  ListCamerasQuery,
  ReplaceAssignmentsBody,
  UpdateCameraBody,
} from './cameras.schema';
import * as service from './cameras.service';

const cameraId = (req: Parameters<RequestHandler>[0]) => validatedParams<CameraParams>(req).cameraId;

export const list: RequestHandler = async (req, res) => {
  res.json(await service.listCameras(getPrincipal(req), validatedQuery<ListCamerasQuery>(req)));
};

export const create: RequestHandler = async (req, res) => {
  const camera = await service.createCamera(getPrincipal(req), validatedBody<CreateCameraBody>(req));
  res.status(201).json(single(camera));
};

export const get: RequestHandler = async (req, res) => {
  res.json(single(await service.getCamera(getPrincipal(req), cameraId(req))));
};

export const update: RequestHandler = async (req, res) => {
  const camera = await service.updateCamera(
    getPrincipal(req),
    cameraId(req),
    validatedBody<UpdateCameraBody>(req),
  );
  res.json(single(camera));
};

export const remove: RequestHandler = async (req, res) => {
  await service.deleteCamera(getPrincipal(req), cameraId(req));
  res.status(204).end();
};

export const testConnection: RequestHandler = async (req, res) => {
  res.json(single(await service.testConnection(getPrincipal(req), cameraId(req))));
};

export const health: RequestHandler = async (req, res) => {
  res.json(single(await service.getCameraHealth(getPrincipal(req), cameraId(req))));
};

export const listAssignments: RequestHandler = async (req, res) => {
  res.json(single(await service.listAssignments(getPrincipal(req), cameraId(req))));
};

export const replaceAssignments: RequestHandler = async (req, res) => {
  const assignments = await service.replaceAssignments(
    getPrincipal(req),
    cameraId(req),
    validatedBody<ReplaceAssignmentsBody>(req),
  );
  res.json(single(assignments));
};

export const startStreamSession: RequestHandler = async (req, res) => {
  res.status(201).json(single(await issueStreamSession(getPrincipal(req), cameraId(req))));
};
