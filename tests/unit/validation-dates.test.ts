import { describe, expect, it } from 'vitest';
import {
  MAX_SUPPORTED_YEAR,
  MIN_SUPPORTED_YEAR,
  dateOrDateTimeSchema,
  instantSchema,
  isoDateSchema,
  isoDateTimeSchema,
} from '../../src/common/validation';

const accepts = (schema: { safeParse: (value: unknown) => { success: boolean } }, value: unknown) =>
  schema.safeParse(value).success;

describe('supported years for dates and timestamps', () => {
  it('is 1900 to 2999', () => {
    expect([MIN_SUPPORTED_YEAR, MAX_SUPPORTED_YEAR]).toEqual([1900, 2999]);
  });

  it('calendar dates outside the supported years are refused', () => {
    for (const value of ['1900-01-01', '2026-12-22', '2024-02-29', '2999-12-31']) {
      expect(accepts(isoDateSchema, value), value).toBe(true);
    }
    for (const value of ['0000-01-01', '0001-01-01', '1899-12-31', '3000-01-01', '9999-12-31']) {
      expect(accepts(isoDateSchema, value), value).toBe(false);
    }
    // Still a calendar-date check first.
    for (const value of ['2026-02-30', '2026-13-01', '26-12-22', '2026-12-22T00:00:00Z', '']) {
      expect(accepts(isoDateSchema, value), value).toBe(false);
    }
  });

  it('timestamps outside the supported years are refused', () => {
    for (const schema of [isoDateTimeSchema, instantSchema]) {
      for (const value of ['1900-01-01T00:00:00Z', '2026-12-22T09:00:00+05:30', '2999-12-31T23:59:59.999Z']) {
        expect(accepts(schema, value), value).toBe(true);
      }
      for (const value of [
        '0000-01-01T03:00:00Z',
        '0001-06-01T00:00:00+05:30',
        '1899-12-31T23:59:59Z',
        '3000-01-01T00:00:00Z',
      ]) {
        expect(accepts(schema, value), value).toBe(false);
      }
      // A timestamp needs an offset.
      expect(accepts(schema, '2026-12-22T09:00:00')).toBe(false);
    }
    expect(instantSchema.parse('2026-12-22T09:00:00+05:30')).toBe('2026-12-22T03:30:00.000Z');
    expect(isoDateTimeSchema.parse('2026-12-22T09:00:00+05:30')).toEqual(
      new Date('2026-12-22T03:30:00.000Z'),
    );
  });

  it('from/to filters take a date or a timestamp, inside the supported years', () => {
    for (const value of [
      '2026-12-01',
      ' 2026-12-01 ',
      '2026-12-01T00:00:00+05:30',
      '1900-01-01',
      '2999-12-31',
    ]) {
      expect(accepts(dateOrDateTimeSchema, value), value).toBe(true);
    }
    for (const value of [
      '0000-01-01',
      '0001-01-01',
      '0000-01-01T03:00:00Z',
      '3000-01-01',
      '2026-02-31',
      '2026-12-01T00:00:00',
      'yesterday',
      '',
    ]) {
      expect(accepts(dateOrDateTimeSchema, value), value).toBe(false);
    }
    expect(dateOrDateTimeSchema.parse(' 2026-12-01 ')).toBe('2026-12-01');
  });
});
