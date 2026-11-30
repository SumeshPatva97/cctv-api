/**
 * `npm run openapi:generate` — writes openapi/openapi.yaml from the module registry.
 *
 * Generation never touches the database or the network, so missing environment variables are
 * filled with inert placeholders: the command works on a fresh checkout and in CI without .env.
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const placeholders: Record<string, string> = {
  APP_ORIGIN: 'http://localhost:5173',
  DATABASE_URL: 'postgresql://openapi:openapi@localhost:5432/openapi',
  AUTH_ACCESS_SECRET: randomBytes(32).toString('hex'),
  AUTH_REFRESH_SECRET: randomBytes(32).toString('hex'),
  ENCRYPTION_KEY_V1: randomBytes(32).toString('base64'),
  LOG_LEVEL: 'silent',
};

async function main(): Promise<void> {
  const check = process.argv.includes('--check');
  const dotenv = await import('dotenv');
  dotenv.config({ quiet: true });
  for (const [name, value] of Object.entries(placeholders)) {
    if (!process.env[name]) process.env[name] = value;
  }

  const { OPENAPI_FILE, renderOpenApiYaml } = await import('./document');
  const target = path.resolve(process.cwd(), OPENAPI_FILE);
  const yaml = renderOpenApiYaml();

  if (check) {
    let current = '';
    try {
      current = readFileSync(target, 'utf8').replace(/\r\n/g, '\n');
    } catch {
      current = '';
    }
    if (current !== yaml) {
      console.error(`${OPENAPI_FILE} is stale. Run "npm run openapi:generate" and commit the result.`);
      process.exitCode = 1;
      return;
    }
    console.log(`${OPENAPI_FILE} is up to date.`);
    return;
  }

  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, yaml, 'utf8');
  console.log(`Wrote ${OPENAPI_FILE}`);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
