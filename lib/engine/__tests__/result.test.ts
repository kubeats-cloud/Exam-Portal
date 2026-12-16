import { describe, expect, it } from 'vitest';
import { ENGINE_VERSION, fail, isOk, issue, ok } from '../index';

describe('engine result helpers', () => {
  it('exposes a version', () => {
    expect(ENGINE_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('wraps a success', () => {
    const result = ok(42);
    expect(result).toEqual({ ok: true, value: 42 });
    expect(isOk(result)).toBe(true);
    if (isOk(result)) expect(result.value).toBe(42);
  });

  it('wraps failures with issues', () => {
    const result = fail(issue('options.0', 'required', 'Option text is required'));
    expect(isOk(result)).toBe(false);
    if (!result.ok) {
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toEqual({
        path: 'options.0',
        code: 'required',
        message: 'Option text is required',
      });
    }
  });

  it('accepts several issues at once', () => {
    const result = fail(
      issue('a', 'required', 'missing'),
      issue('b', 'out_of_range', 'too large'),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.map((e) => e.code)).toEqual(['required', 'out_of_range']);
  });
});
