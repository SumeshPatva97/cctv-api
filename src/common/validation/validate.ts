import type { Request, RequestHandler } from 'express';
import type { ZodError, ZodTypeAny } from 'zod';
import { ValidationError, type ErrorDetail } from '../errors';

export type ValidationSchemas = {
  body?: ZodTypeAny;
  query?: ZodTypeAny;
  params?: ZodTypeAny;
};

export type ValidatedRequest = { body?: unknown; query?: unknown; params?: unknown };

/** Converts Zod issues into the contract's `details: [{ path, message }]`. */
export function zodIssuesToDetails(error: ZodError): ErrorDetail[] {
  return error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message }));
}

/**
 * Validates and replaces the request parts with their parsed (coerced, defaulted, stripped)
 * values. Fails with `400 VALIDATION_ERROR` listing every issue of every part.
 *
 *   router.post('/', requireAuth, validate({ body: createSiteSchema }), controller.create);
 *   // in the controller:
 *   const body = validatedBody<CreateSiteBody>(req);
 */
export function validate(schemas: ValidationSchemas): RequestHandler {
  return (req, _res, next) => {
    const details: ErrorDetail[] = [];
    const validated: ValidatedRequest = {};

    for (const part of ['params', 'query', 'body'] as const) {
      const schema = schemas[part];
      if (!schema) continue;
      const result = schema.safeParse(part === 'body' ? (req.body ?? {}) : req[part]);
      if (result.success) validated[part] = result.data;
      else details.push(...zodIssuesToDetails(result.error));
    }

    if (details.length > 0) {
      next(new ValidationError(details));
      return;
    }

    req.validated = { ...req.validated, ...validated };
    if ('body' in validated) req.body = validated.body;
    if ('params' in validated) req.params = validated.params as Request['params'];
    if ('query' in validated) {
      // Express 5 exposes req.query through a getter; shadow it with the parsed value.
      Object.defineProperty(req, 'query', {
        value: validated.query,
        writable: true,
        configurable: true,
        enumerable: true,
      });
    }
    next();
  };
}

function read<T>(req: Request, part: keyof ValidatedRequest): T {
  if (!req.validated || !(part in req.validated)) {
    throw new Error(`validate({ ${part} }) was not applied to ${req.method} ${req.originalUrl}`);
  }
  return req.validated[part] as T;
}

/** Typed accessors for the values produced by {@link validate}. */
export const validatedBody = <T>(req: Request): T => read<T>(req, 'body');
export const validatedQuery = <T>(req: Request): T => read<T>(req, 'query');
export const validatedParams = <T>(req: Request): T => read<T>(req, 'params');
