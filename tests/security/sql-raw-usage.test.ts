import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Security review (fork B) — SQL injection guard for every raw query in the API.
 *
 * Static test, no database. Prisma offers two families of raw-SQL APIs:
 *   safe    `$queryRaw` / `$executeRaw` used as a tagged template, or called with a `Prisma.sql`
 *           template — every `${value}` becomes a bound parameter, nested `Prisma.sql` fragments
 *           are composed without string concatenation;
 *   unsafe  `$queryRawUnsafe` / `$executeRawUnsafe` / `Prisma.raw` — plain strings.
 *
 * The application source (`src/`, `prisma/*.ts`) must only ever use the safe family. The test
 * harness itself (`tests/helpers/db.ts`) is deliberately out of scope: it TRUNCATEs with a table
 * list read from pg_tables.
 */

const ROOT = path.resolve(__dirname, '..', '..');
const SCAN_DIRS = ['src', 'prisma'];

function typescriptFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') found.push(...typescriptFiles(full));
    } else if (/\.(ts|mts|cts)$/.test(entry.name)) {
      found.push(full);
    }
  }
  return found;
}

type RawUse = {
  file: string;
  line: number;
  api: string;
  form: 'tagged-template' | 'prisma-sql' | 'UNSAFE';
};

const skipWhitespace = (source: string, index: number): number => {
  let cursor = index;
  while (cursor < source.length && /\s/.test(source.charAt(cursor))) cursor += 1;
  return cursor;
};

/** Skips a `<…>` type-argument list (balanced; `=>` inside a type does not close it). */
function skipTypeArguments(source: string, index: number): number {
  if (source.charAt(index) !== '<') return index;
  let depth = 0;
  for (let cursor = index; cursor < source.length; cursor += 1) {
    const char = source.charAt(cursor);
    if (char === '<') depth += 1;
    else if (char === '>' && source.charAt(cursor - 1) !== '=') {
      depth -= 1;
      if (depth === 0) return cursor + 1;
    }
  }
  return source.length;
}

/** Every use of a Prisma raw-SQL API in a source text, classified by how the SQL is built. */
function rawSqlUses(file: string, source: string): RawUse[] {
  const uses: RawUse[] = [];
  const pattern = /\$(queryRaw|executeRaw)(Unsafe)?\b|\bPrisma\.raw\b/g;
  for (let match = pattern.exec(source); match !== null; match = pattern.exec(source)) {
    const api = match[0];
    const line = source.slice(0, match.index).split('\n').length;
    let form: RawUse['form'] = 'UNSAFE';
    if (!api.endsWith('Unsafe') && api !== 'Prisma.raw') {
      let cursor = skipWhitespace(source, match.index + api.length);
      cursor = skipWhitespace(source, skipTypeArguments(source, cursor));
      if (source.charAt(cursor) === '`') form = 'tagged-template';
      else if (source.charAt(cursor) === '(') {
        cursor = skipWhitespace(source, cursor + 1);
        if (source.startsWith('Prisma.sql`', cursor)) form = 'prisma-sql';
      }
    }
    uses.push({ file, line, api, form });
  }
  return uses;
}

function scanApplicationSource(): RawUse[] {
  return SCAN_DIRS.flatMap((dir) => typescriptFiles(path.join(ROOT, dir))).flatMap((file) =>
    rawSqlUses(path.relative(ROOT, file).replace(/\\/g, '/'), readFileSync(file, 'utf8')),
  );
}

describe('raw SQL in application source is always parameterized', () => {
  it('the scanner itself recognises safe and unsafe forms', () => {
    const forms = (source: string) => rawSqlUses('sample.ts', source).map((use) => use.form);
    expect(forms('await tx.$queryRaw`SELECT ${id}::uuid`')).toEqual(['tagged-template']);
    expect(forms('db.$queryRaw<Array<{ total: number }>>(Prisma.sql`SELECT ${limit}`)')).toEqual([
      'prisma-sql',
    ]);
    expect(forms('db.$queryRaw<\n  Row[]\n>(Prisma.sql`SELECT 1`)')).toEqual(['prisma-sql']);
    expect(forms('db.$executeRaw`DELETE FROM t WHERE id = ${id}`')).toEqual(['tagged-template']);
    // Unsafe: plain strings, concatenation, untagged templates, the *Unsafe APIs and Prisma.raw.
    expect(forms('db.$queryRawUnsafe(`SELECT * FROM t ORDER BY ${column}`)')).toEqual(['UNSAFE']);
    expect(forms('db.$executeRawUnsafe("TRUNCATE " + table)')).toEqual(['UNSAFE']);
    expect(forms('db.$queryRaw(`SELECT ${id}`)')).toEqual(['UNSAFE']);
    expect(forms('db.$queryRaw("SELECT " + id)')).toEqual(['UNSAFE']);
    expect(forms('db.$queryRaw(query)')).toEqual(['UNSAFE']);
    expect(forms('Prisma.sql`ORDER BY ${Prisma.raw(column)}`')).toEqual(['UNSAFE']);
  });

  it('finds the raw queries of the application (the scan is not vacuous)', () => {
    const uses = scanApplicationSource();
    expect(uses.length).toBeGreaterThan(0);
    expect(uses.some((use) => use.file === 'src/modules/reports/reports.sql.ts')).toBe(true);
  });

  it('never uses $queryRawUnsafe / $executeRawUnsafe / Prisma.raw or a string-built raw query', () => {
    const unsafe = scanApplicationSource()
      .filter((use) => use.form === 'UNSAFE')
      .map((use) => `${use.file}:${use.line} ${use.api}`);
    expect(unsafe).toEqual([]);
  });

  it('composes the report SQL only from Prisma.sql fragments (no other Prisma SQL helper)', () => {
    // reports.sql.ts composes fragments (CTEs, the status condition). The only members of the
    // Prisma namespace it may touch are the `sql` tag and the `Sql` type: every dynamic part is
    // either a bound value or a fragment chosen by a `switch` over a validated enum.
    const source = readFileSync(path.join(ROOT, 'src/modules/reports/reports.sql.ts'), 'utf8');
    const helpers = [...source.matchAll(/\bPrisma\.(\w+)\b/g)].map((match) => match[1]);
    expect(new Set(helpers)).toEqual(new Set(['sql', 'Sql']));
  });
});
