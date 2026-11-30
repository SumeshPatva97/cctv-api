/**
 * `prisma db seed` / `npm run db:seed` entry point. The logic lives in src/seed/ so that it is
 * type-checked and compiled with the application (the production image runs
 * `node dist/seed/run.js`).
 */
import { runFromCommandLine } from '../src/seed/run';

export * from '../src/seed/seed';

if (require.main === module) runFromCommandLine();
