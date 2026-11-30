import { Prisma } from '@prisma/client';
import type { ErrorRequestHandler, RequestHandler, Response } from 'express';
import { ZodError } from 'zod';
import {
  AppError,
  ConflictError,
  InternalError,
  NotFoundError,
  ValidationError,
  type ErrorEnvelope,
} from '../errors';
import { logger } from '../logger';
import { zodIssuesToDetails } from '../validation/validate';

/** snake_case column → camelCase API field (best effort, for CONFLICT details). */
function toFieldName(column: string): string {
  return column.replace(/_([a-z0-9])/g, (_match, char: string) => char.toUpperCase());
}

/** Maps anything thrown to an AppError. Unknown errors become an opaque INTERNAL_ERROR. */
export function toAppError(error: unknown): AppError {
  if (error instanceof AppError) return error;

  if (error instanceof ZodError) return new ValidationError(zodIssuesToDetails(error));

  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2002') {
      const target = error.meta?.target;
      const columns = Array.isArray(target) ? target.map(String) : typeof target === 'string' ? [target] : [];
      // The tenant column is part of most unique keys but is never the field the caller got wrong.
      const fields = columns.map(toFieldName).filter((field) => field !== 'organizationId');
      return new ConflictError(
        'A record with the same value already exists',
        fields.map((field) => ({ path: field, message: 'Must be unique' })),
      );
    }
    if (error.code === 'P2025') return new NotFoundError();
    if (error.code === 'P2003')
      return new ConflictError('The record is referenced by, or references, other records');
  }

  // body-parser / http-errors style errors
  const candidate = error as { type?: unknown; status?: unknown; statusCode?: unknown } | null;
  if (candidate && typeof candidate === 'object') {
    if (candidate.type === 'entity.parse.failed') {
      return new ValidationError([{ path: '', message: 'Request body is not valid JSON' }]);
    }
    if (candidate.type === 'entity.too.large') {
      return new ValidationError([{ path: '', message: 'Request body is too large' }]);
    }
    if (candidate.type === 'charset.unsupported' || candidate.type === 'encoding.unsupported') {
      return new ValidationError([{ path: '', message: 'Unsupported request encoding' }]);
    }
    if (candidate.status === 400 || candidate.statusCode === 400) {
      return new ValidationError([{ path: '', message: 'Malformed request' }]);
    }
  }

  return new InternalError('An unexpected error occurred', error);
}

export function sendError(res: Response, requestId: string, error: AppError): void {
  const body: ErrorEnvelope = {
    error: { code: error.code, message: error.message, requestId, details: error.details },
  };
  for (const [name, value] of Object.entries(error.headers)) res.setHeader(name, value);
  res.status(error.status).json(body);
}

/** Fallback for unmatched routes → `404 NOT_FOUND` envelope. */
export const notFoundHandler: RequestHandler = (_req, _res, next) => {
  next(new NotFoundError('Route not found'));
};

/**
 * The single place that turns errors into responses. Never leaks stack traces, SQL or
 * internal messages: anything that is not an AppError is logged and replaced by a generic 500.
 */
export const errorHandler: ErrorRequestHandler = (error, req, res, next) => {
  if (res.headersSent) {
    next(error);
    return;
  }
  const appError = toAppError(error);
  const log = (req as { log?: typeof logger }).log ?? logger;
  if (appError.status >= 500) {
    log.error(
      { err: appError.cause ?? appError, requestId: req.requestId, code: appError.code },
      'request failed',
    );
  } else {
    log.debug({ requestId: req.requestId, code: appError.code, status: appError.status }, appError.message);
  }
  sendError(res, req.requestId, appError);
};
