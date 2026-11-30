import { Prisma, PrismaClient } from '@prisma/client';
import { config } from '../../config';

/** Single PrismaClient for the process. Queries must always be scoped by organizationId. */
export const prisma = new PrismaClient({
  datasourceUrl: config.DATABASE_URL,
  errorFormat: 'minimal',
});

/** Either the root client or the client handed to `prisma.$transaction(async (tx) => …)`. */
export type DbClient = PrismaClient | Prisma.TransactionClient;

export { Prisma };

/** True for a unique-constraint violation (P2002). */
export function isUniqueViolation(error: unknown): error is Prisma.PrismaClientKnownRequestError {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

/** Column/field names reported by a P2002 error (best effort). */
export function uniqueViolationFields(error: Prisma.PrismaClientKnownRequestError): string[] {
  const target = error.meta?.target;
  if (Array.isArray(target)) return target.map(String);
  if (typeof target === 'string') return [target];
  return [];
}
