import { afterAll, beforeEach } from 'vitest';
import { prisma } from '../../src/common/db/prisma';
import { resetRateLimiters } from '../../src/common/middleware/rate-limit';
import { truncateAllTables } from '../helpers/db';

/**
 * Per-file setup. Integration tests (tests/integration/**) start every test with an empty
 * database and fresh rate-limit counters; unit tests never touch the database.
 */
beforeEach(async (context) => {
  const file = context.task.file.filepath.replace(/\\/g, '/');
  if (!file.includes('/tests/integration/')) return;
  await truncateAllTables();
  await resetRateLimiters();
});

afterAll(async () => {
  await prisma.$disconnect();
});
