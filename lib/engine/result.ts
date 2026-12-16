/**
 * The engine never throws for expected failures and never logs: it returns a
 * Result. Handlers in lib/question-types and the state machine both use this.
 */

export type Result<T, E = EngineIssue[]> =
  | { ok: true; value: T }
  | { ok: false; errors: E };

export interface EngineIssue {
  /** Dotted path into the value being validated, e.g. `options.2.text`. */
  path: string;
  code: EngineIssueCode;
  message: string;
}

export type EngineIssueCode =
  | 'required'
  | 'invalid_type'
  | 'out_of_range'
  | 'duplicate'
  | 'not_allowed'
  | 'inconsistent';

export function ok<T>(value: T): Result<T> {
  return { ok: true, value };
}

export function fail<T = never>(...errors: EngineIssue[]): Result<T> {
  return { ok: false, errors };
}

export function issue(path: string, code: EngineIssueCode, message: string): EngineIssue {
  return { path, code, message };
}

export function isOk<T, E>(result: Result<T, E>): result is { ok: true; value: T } {
  return result.ok;
}
