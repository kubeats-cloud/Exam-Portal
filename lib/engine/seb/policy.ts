import { fail, issue, ok, type EngineIssue, type Result } from '../result';
import {
  DEFAULT_SEB_SETTINGS,
  MAX_DOWNLOAD_NOTE_LENGTH,
  type SebKeyKind,
  type SebSettings,
} from './types';

/**
 * Reading and validating `exam_versions.settings_jsonb.seb`.
 *
 * The same two-speed shape as the Pass 5 integrity policy, the Pass 9 proctoring
 * policy and the Pass 10 exam mode, for the same reason: a PUBLISHED version is
 * frozen, so every version published in Passes 2-10 carries no `seb` block at
 * all and must keep delivering.
 *
 *   resolve...   forgiving. Used when READING a frozen version. Absence and
 *                nonsense both become "SEB is not required", which is what every
 *                exam published before this pass actually ran as.
 *   validate...  strict. Used at PUBLISH, where an author typing nonsense should
 *                be told before the version is frozen around it.
 */

const KEY_KINDS: readonly SebKeyKind[] = ['config_key', 'browser_exam_key'];

function pick(source: Record<string, unknown>, snake: string, camel: string): unknown {
  return source[snake] !== undefined ? source[snake] : source[camel];
}

function readBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function readKeyKinds(value: unknown): SebKeyKind[] {
  if (!Array.isArray(value)) return [...DEFAULT_SEB_SETTINGS.accept_keys];
  const kinds = value.filter((kind): kind is SebKeyKind =>
    KEY_KINDS.includes(kind as SebKeyKind),
  );
  return [...new Set(kinds)];
}

export function resolveSebSettings(raw: unknown): SebSettings {
  if (typeof raw !== 'object' || raw === null) return { ...DEFAULT_SEB_SETTINGS };

  const source = raw as Record<string, unknown>;
  const note = pick(source, 'download_note', 'downloadNote');

  return {
    require_seb: readBoolean(
      pick(source, 'require_seb', 'requireSeb'),
      DEFAULT_SEB_SETTINGS.require_seb,
    ),
    accept_keys: readKeyKinds(pick(source, 'accept_keys', 'acceptKeys')),
    allow_js_api: readBoolean(
      pick(source, 'allow_js_api', 'allowJsApi'),
      DEFAULT_SEB_SETTINGS.allow_js_api,
    ),
    download_note:
      typeof note === 'string' ? note.trim().slice(0, MAX_DOWNLOAD_NOTE_LENGTH) : '',
    quit_password_set: readBoolean(
      pick(source, 'quit_password_set', 'quitPasswordSet'),
      DEFAULT_SEB_SETTINGS.quit_password_set,
    ),
  };
}

/** Reads the exam's settings blob and answers the one question the gate asks. */
export function isSebRequired(settings: unknown): boolean {
  return resolveSebSettings(
    typeof settings === 'object' && settings !== null
      ? (settings as Record<string, unknown>).seb
      : null,
  ).require_seb;
}

/** Does this exam accept a hash of this kind? Empty `accept_keys` means any. */
export function acceptsKeyKind(settings: SebSettings, kind: SebKeyKind): boolean {
  return settings.accept_keys.length === 0 || settings.accept_keys.includes(kind);
}

export function validateSebSettings(
  raw: unknown,
  path = 'settings.seb',
): Result<SebSettings> {
  if (raw === undefined || raw === null) return ok({ ...DEFAULT_SEB_SETTINGS });

  if (typeof raw !== 'object') {
    return fail(issue(path, 'invalid_type', 'SEB settings must be an object'));
  }

  const issues: EngineIssue[] = [];
  const source = raw as Record<string, unknown>;

  for (const [snake, camel] of [
    ['require_seb', 'requireSeb'],
    ['allow_js_api', 'allowJsApi'],
    ['quit_password_set', 'quitPasswordSet'],
  ] as const) {
    const value = pick(source, snake, camel);
    if (value !== undefined && typeof value !== 'boolean') {
      issues.push(issue(`${path}.${snake}`, 'invalid_type', 'must be true or false'));
    }
  }

  const acceptKeys = pick(source, 'accept_keys', 'acceptKeys');
  if (acceptKeys !== undefined) {
    if (!Array.isArray(acceptKeys)) {
      issues.push(
        issue(`${path}.accept_keys`, 'invalid_type', 'must be a list of key kinds'),
      );
    } else {
      for (const kind of acceptKeys) {
        if (!KEY_KINDS.includes(kind as SebKeyKind)) {
          issues.push(
            issue(
              `${path}.accept_keys`,
              'not_allowed',
              `unknown key kind "${String(kind)}"; expected ${KEY_KINDS.join(' or ')}`,
            ),
          );
        }
      }
    }
  }

  const note = pick(source, 'download_note', 'downloadNote');
  if (note !== undefined && typeof note !== 'string') {
    issues.push(issue(`${path}.download_note`, 'invalid_type', 'must be text'));
  } else if (typeof note === 'string' && note.length > MAX_DOWNLOAD_NOTE_LENGTH) {
    issues.push(
      issue(
        `${path}.download_note`,
        'out_of_range',
        `must be at most ${MAX_DOWNLOAD_NOTE_LENGTH} characters`,
      ),
    );
  }

  if (issues.length > 0) return fail(...issues);
  return ok(resolveSebSettings(raw));
}

/**
 * May this exam version be published?
 *
 * The rule that cannot be checked from the settings alone: an exam that REQUIRES
 * SEB and holds no key would refuse every request from every candidate,
 * including a correctly configured SEB client, because there is nothing to
 * verify a hash against. `no_keys_configured` is the right refusal at a request
 * and the wrong thing to discover on exam morning.
 *
 * The key COUNT is supplied by the service, because the keys live in a table the
 * engine never sees. The engine still owns the rule.
 */
export function sebPublishReadiness(input: {
  settings: SebSettings;
  /** How many usable keys the exam version holds (Config Key + Browser Exam Keys). */
  keyCount: number;
  path?: string;
}): Result<SebSettings> {
  const path = input.path ?? 'settings.seb';

  if (input.settings.require_seb && input.keyCount < 1) {
    return fail(
      issue(
        `${path}.require_seb`,
        'inconsistent',
        'this exam requires Safe Exam Browser but has no Config Key or Browser Exam Key, so ' +
          'every request would be refused. Add a key, or turn the requirement off.',
      ),
    );
  }

  return ok(input.settings);
}

/**
 * What a staff member is told before switching SEB on.
 *
 * Here rather than in the console for the Pass 5 reason: the limits of a control
 * are part of the control, and "SEB makes this exam secure" is a belief somebody
 * will act on. A Config Key is reproducible from the `.seb` file it came from, so
 * this says so, in the place the decision is made.
 */
export function describeSebAssurance(): string[] {
  return [
    'Safe Exam Browser locks the machine down to this exam and sends a key with every request, ' +
      'which this server verifies by recomputing the hash. A request without a valid hash is ' +
      'refused.',
    'The key is only as strong as the client holding it: a Config Key can be reproduced by ' +
      'anyone who obtains the .seb configuration file, so a leaked file lets a determined ' +
      'candidate produce valid hashes from an ordinary browser.',
    'For high-stakes exams, pair Safe Exam Browser with supervised invigilation in the room — ' +
      'the integrity signals, the live board, and identity capture — rather than relying on it ' +
      'alone.',
    'Browser Exam Keys change when Safe Exam Browser itself is upgraded. Add the new key before ' +
      'the lab is upgraded, not after: an exam with only the old key will refuse every candidate.',
  ];
}

/** What a candidate sees when they arrive in an ordinary browser. */
export function describeSebRequirement(settings: SebSettings): string[] {
  const lines = [
    'This exam can only be sat in Safe Exam Browser. Open the exam configuration your ' +
      'institution provided, and Safe Exam Browser will load the paper for you.',
  ];

  if (settings.quit_password_set) {
    lines.push('Leaving Safe Exam Browser needs the quit password held by your invigilator.');
  }

  if (settings.download_note.trim().length > 0) {
    lines.push(settings.download_note.trim());
  }

  return lines;
}
