import dotenv from 'dotenv';
import { ConfigError, loadConfig, type Config } from './env';

// Tests receive their whole environment from vitest.config.mts; never let a developer's
// .env (which points at the dev database) leak into a test run.
if (process.env.NODE_ENV !== 'test') {
  dotenv.config({ quiet: true });
}

function boot(): Config {
  try {
    return loadConfig(process.env);
  } catch (error) {
    if (error instanceof ConfigError) {
      // The logger depends on config, so this is the one place that writes to stderr directly.
      process.stderr.write(`${error.message}\n`);
      // Throwing (rather than process.exit) keeps the failure visible to test runners and tooling.
    }
    throw error;
  }
}

/** Validated, frozen process configuration. Import this — never read `process.env` elsewhere. */
export const config: Config = boot();

export { ConfigError, loadConfig };
export type { Config, IceServer } from './env';
