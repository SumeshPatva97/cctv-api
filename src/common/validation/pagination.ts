import { z } from './zod';

export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 100;

export const pageSchema = z.coerce.number().int().min(1).max(1_000_000).default(1).openapi({ example: 1 });
export const pageSizeSchema = z.coerce
  .number()
  .int()
  .min(1)
  .max(MAX_PAGE_SIZE)
  .default(DEFAULT_PAGE_SIZE)
  .openapi({ example: DEFAULT_PAGE_SIZE });

/** `page` / `pageSize` query parameters shared by every list endpoint. */
export const paginationQuerySchema = z.object({ page: pageSchema, pageSize: pageSizeSchema });
export type PaginationQuery = z.infer<typeof paginationQuerySchema>;

/** Free-text search parameter. */
export const searchQuerySchema = z.string().trim().min(1).max(200).optional();

export type SortDirection = 'asc' | 'desc';
export type Sort<F extends string = string> = { field: F; direction: SortDirection };

/**
 * `sort=field:asc|desc` restricted to a per-endpoint allowlist (direction defaults to asc).
 *
 *   sort: sortSchema(['name', 'createdAt'], 'createdAt:desc')
 */
export function sortSchema<const F extends string>(
  allowedFields: readonly [F, ...F[]],
  defaultSort: `${F}:${SortDirection}`,
) {
  const parse = (value: string): Sort<F> | null => {
    const [field, direction = 'asc', ...rest] = value.split(':');
    if (rest.length > 0) return null;
    if (!allowedFields.includes(field as F)) return null;
    if (direction !== 'asc' && direction !== 'desc') return null;
    return { field: field as F, direction };
  };
  return z
    .string()
    .trim()
    .default(defaultSort)
    .transform((value, ctx) => {
      const sort = parse(value);
      if (!sort) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Invalid sort. Use "<field>:asc|desc" with one of: ${allowedFields.join(', ')}`,
        });
        return z.NEVER;
      }
      return sort;
    })
    .openapi({
      type: 'string',
      enum: allowedFields.flatMap((field) => [`${field}:asc`, `${field}:desc`]),
      default: defaultSort,
      description: `Sort as "field:asc|desc" (a bare field name sorts ascending). Allowed fields: ${allowedFields.join(', ')}`,
    });
}

/** Query-string boolean (`true` / `false`). */
export const booleanQuerySchema = z
  .enum(['true', 'false'])
  .transform((value) => value === 'true')
  .openapi({ type: 'boolean' });

/** Prisma `skip` / `take` for a page. */
export function toSkipTake(pagination: PaginationQuery): { skip: number; take: number } {
  return { skip: (pagination.page - 1) * pagination.pageSize, take: pagination.pageSize };
}

/** Prisma `orderBy` for a parsed sort. */
export function toOrderBy<F extends string>(sort: Sort<F>): Record<F, SortDirection> {
  return { [sort.field]: sort.direction } as Record<F, SortDirection>;
}

export type PaginationMeta = { page: number; pageSize: number; total: number; totalPages: number };
export type PaginatedResponse<T, M extends object = object> = { data: T[]; meta: PaginationMeta & M };

/**
 * Builds the list envelope `{ data, meta: { page, pageSize, total, totalPages } }`.
 * `extraMeta` is merged into `meta` (e.g. report summaries).
 */
export function paginated<T, M extends object = object>(
  items: T[],
  pagination: PaginationQuery & { total: number },
  extraMeta?: M,
): PaginatedResponse<T, M> {
  const { page, pageSize, total } = pagination;
  return {
    data: items,
    meta: {
      page,
      pageSize,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / pageSize),
      ...(extraMeta ?? ({} as M)),
    },
  };
}

/** Single-resource envelope `{ data }`. */
export function single<T>(data: T): { data: T } {
  return { data };
}
