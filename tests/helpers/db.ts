import { prisma } from '../../src/common/db/prisma';

export { prisma };

let tableList: string | null = null;

/**
 * Empties every application table (everything except Prisma's migration history).
 * TRUNCATE bypasses the append-only row triggers on audit_logs / attendance_events.
 */
export async function truncateAllTables(): Promise<void> {
  if (tableList === null) {
    const tables = await prisma.$queryRaw<Array<{ tablename: string }>>`
      SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
    tableList = tables.map((table) => `"${table.tablename}"`).join(', ');
  }
  if (tableList.length === 0) return;
  // A write that the previous test left running in the background (a session touch, an audit row)
  // can deadlock with TRUNCATE's table locks. PostgreSQL then aborts one of the two; when it picks
  // the TRUNCATE, run it again — the other statement has finished by then.
  for (let attempt = 1; ; attempt += 1) {
    try {
      await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${tableList} RESTART IDENTITY CASCADE`);
      return;
    } catch (error) {
      const deadlock = error instanceof Error && error.message.includes('40P01');
      if (!deadlock || attempt >= 5) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
    }
  }
}

/** Audit rows of an organization, oldest first. */
export function auditRows(organizationId: string, action?: string) {
  return prisma.auditLog.findMany({
    where: { organizationId, ...(action ? { action } : {}) },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
}
