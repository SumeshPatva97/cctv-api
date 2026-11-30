import { execSync } from 'node:child_process';
import path from 'node:path';

/**
 * Runs once before the whole test run: brings the test database to the latest migration with
 * `prisma migrate deploy` (the same command production uses).
 *
 * Database: TEST_DATABASE_URL, default postgresql://app:app@localhost:5433/cctv_crm_test.
 */
const DEFAULT_TEST_DATABASE_URL = 'postgresql://app:app@localhost:5433/cctv_crm_test';

export default function globalSetup(): void {
  const databaseUrl = process.env.TEST_DATABASE_URL ?? DEFAULT_TEST_DATABASE_URL;

  // Tests TRUNCATE every table between cases — never let that happen to a non-test database.
  const databaseName = new URL(databaseUrl).pathname.replace(/^\//, '');
  if (!/test/i.test(databaseName)) {
    throw new Error(
      `Refusing to run tests against database "${databaseName}": the name must contain "test". ` +
        'Set TEST_DATABASE_URL to a dedicated test database.',
    );
  }

  const root = path.resolve(__dirname, '..', '..');
  try {
    execSync('npx prisma migrate deploy', {
      cwd: root,
      env: { ...process.env, DATABASE_URL: databaseUrl },
      stdio: 'pipe',
    });
  } catch (error) {
    const output = error as { stdout?: Buffer; stderr?: Buffer };
    console.error(output.stdout?.toString() ?? '', output.stderr?.toString() ?? '');
    throw new Error(`prisma migrate deploy failed for the test database "${databaseName}"`);
  }
}
