import { PrismaClient } from '@prisma/client';
import dotenv from 'dotenv';
import { runSeed } from './seed';

/**
 * CLI entry of the seed. Development: `npm run db:seed` (tsx). Production image, where no
 * TypeScript tooling exists: `node dist/seed/run.js` (see README → "Production bootstrap").
 * Needs only DATABASE_URL (plus the BOOTSTRAP_* variables in production).
 */
export async function main(): Promise<void> {
  dotenv.config({ quiet: true });
  const prisma = new PrismaClient();
  try {
    await runSeed(prisma, process.env, (message) => console.log(`[seed] ${message}`));
    console.log('[seed] done');
  } finally {
    await prisma.$disconnect();
  }
}

export function runFromCommandLine(): void {
  main().catch((error: unknown) => {
    console.error(`[seed] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}

if (require.main === module) runFromCommandLine();
