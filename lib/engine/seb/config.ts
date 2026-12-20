import type { SebSettings } from './types';

/**
 * Generating the `.seb` configuration file.
 *
 * A `.seb` file is an Apple property list (XML plist) of SEB settings. A lab
 * machine opens it and SEB reconfigures itself and loads the start URL. This
 * module builds the dictionary and serialises it; distributing the file to the
 * machines is an operations step (BUILD-SPEC §14: "the actual push to lab
 * machines is a deploy/ops step").
 *
 * ## Where the Config Key comes from — read this
 *
 * SEB derives the **Config Key** from the configuration itself, by hashing a
 * canonical JSON form of the settings dictionary with rules that depend on the
 * SEB version. This module does NOT compute it, and deliberately does not
 * pretend to: a Config Key that is subtly wrong would refuse every correctly
 * configured client on exam morning, which is a worse outcome than not having one.
 *
 * So the flow is: generate the `.seb` file here → open it in the SEB Config Tool
 * → copy the Config Key it reports (and the Browser Exam Key for the builds in
 * use) → store them against the exam version. The server then verifies every
 * request against the keys it was given. The verification is ours; the key
 * derivation is SEB's.
 *
 * Nothing here is a secret: the quit password is written as a HASH, and the keys
 * never appear in the generated file at all.
 */

export interface SebConfigInput {
  /** Where SEB should go when it starts — normally the student portal. */
  startUrl: string;
  /** Shown in SEB's own UI so a candidate can see which exam they opened. */
  examTitle: string;
  settings: SebSettings;
  /**
   * SHA-256 of the quit password, as SEB stores it (`hashedQuitPassword`).
   *
   * Hashed by the caller: the engine does not hash, and the plaintext is never
   * stored by this application at all — a staff member types it into SEB when
   * they need to quit.
   */
  hashedQuitPassword?: string | null | undefined;
  /** Additional hosts SEB may load, e.g. the Supabase origin the runner calls. */
  allowedOrigins?: readonly string[] | undefined;
}

export type PlistValue = string | number | boolean | readonly PlistValue[] | PlistDict;
export interface PlistDict {
  readonly [key: string]: PlistValue;
}

/**
 * The settings dictionary for this exam.
 *
 * Keys are SEB's own, spelled exactly as SEB spells them. The lockdown choices
 * are the conservative ones a written examination wants: no URL bar, no new
 * windows, no browsing away from the exam, no printing, no screen capture, and
 * the request hashes this server verifies switched ON — an exam whose client does
 * not send a hash is an exam this server will refuse.
 */
export function buildSebConfig(input: SebConfigInput): PlistDict {
  const allowed = [...new Set(input.allowedOrigins ?? [])].filter(
    (origin) => origin.trim().length > 0,
  );

  const dict: Record<string, PlistValue> = {
    /** 0 = start a new session from this configuration (SEB's "configuring a client"). */
    sebConfigPurpose: 0,
    originatorVersion: 'exam-portal',
    startURL: input.startUrl,
    sebServerURL: '',
    /** The exam this configuration is for, shown in SEB's own interface. */
    browserWindowTitleSuffix: input.examTitle,

    /* --- the hashes this server verifies ---------------------------------- */
    sendBrowserExamKey: true,
    /**
     * `examSessionClearCookiesOnStart` false keeps the candidate's signed-in
     * session, so they are not asked to log in again inside the kiosk. The
     * single-session rule (Pass 5) is what stops that session being shared.
     */
    examSessionClearCookiesOnStart: false,

    /* --- the lockdown ------------------------------------------------------ */
    allowQuit: true,
    allowReconfiguration: false,
    allowSwitchToApplications: false,
    allowVirtualMachine: false,
    enableAppSwitcherCheck: true,
    forceAppFolderInstall: true,
    enableURLFilter: allowed.length > 0,
    enableURLContentFilter: false,
    browserWindowAllowReload: true,
    allowBrowsingBackForward: false,
    newBrowserWindowByLinkPolicy: 0,
    newBrowserWindowByScriptPolicy: 0,
    enablePlugIns: false,
    enableJavaScript: true,
    enableJava: false,
    allowSpellCheck: false,
    allowDictionaryLookup: false,
    allowPDFReaderToolbar: false,
    enablePrintScreen: false,
    allowScreenSharing: false,
    allowWindowCapture: false,
    enableLogging: true,
    showReloadButton: true,
    showTime: true,
    /**
     * The audio and camera permissions Pass 9's proctoring needs. Left ON
     * because an exam with identity capture or live snapshots cannot work
     * without the camera, and SEB blocks it by default.
     */
    browserMediaCaptureCamera: true,
    browserMediaCaptureMicrophone: false,
    browserMediaCaptureScreen: false,
  };

  if (typeof input.hashedQuitPassword === 'string' && input.hashedQuitPassword.length > 0) {
    dict.hashedQuitPassword = input.hashedQuitPassword;
    /** With a quit password set, quitting without it is refused by SEB itself. */
    dict.allowQuit = true;
  }

  if (allowed.length > 0) {
    dict.URLFilterRules = allowed.map((origin) => ({
      action: 1,
      active: true,
      expression: `${origin.replace(/\/+$/, '')}/*`,
      regex: false,
    }));
  }

  return dict;
}

/** XML-escapes a plist string value. */
function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function serialiseValue(value: PlistValue, indent: string): string {
  if (typeof value === 'boolean') return `${indent}<${value ? 'true' : 'false'}/>`;
  if (typeof value === 'number') {
    return Number.isInteger(value)
      ? `${indent}<integer>${value}</integer>`
      : `${indent}<real>${value}</real>`;
  }
  if (typeof value === 'string') return `${indent}<string>${escapeXml(value)}</string>`;

  if (Array.isArray(value)) {
    if (value.length === 0) return `${indent}<array/>`;
    const items = value.map((item) => serialiseValue(item, `${indent}  `)).join('\n');
    return `${indent}<array>\n${items}\n${indent}</array>`;
  }

  return serialiseDict(value as PlistDict, indent);
}

function serialiseDict(dict: PlistDict, indent: string): string {
  const keys = Object.keys(dict).sort();
  if (keys.length === 0) return `${indent}<dict/>`;

  const body = keys
    .map(
      (key) =>
        `${indent}  <key>${escapeXml(key)}</key>\n${serialiseValue(dict[key] as PlistValue, `${indent}  `)}`,
    )
    .join('\n');

  return `${indent}<dict>\n${body}\n${indent}</dict>`;
}

/**
 * The `.seb` file's bytes, as XML.
 *
 * Keys are emitted in sorted order so the same exam always produces byte-identical
 * output. That matters more than it looks: the Config Key is derived from the
 * configuration, so a file that reshuffled itself between downloads would produce
 * a different key each time and quietly invalidate the one stored against the
 * exam.
 *
 * SEB also accepts gzipped and encrypted `.seb` files; this emits the plain XML
 * form, which every SEB version reads.
 */
export function toSebPlistXml(dict: PlistDict): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    serialiseDict(dict, ''),
    '</plist>',
    '',
  ].join('\n');
}

/** Convenience: the whole file for one exam. */
export function sebConfigFile(input: SebConfigInput): string {
  return toSebPlistXml(buildSebConfig(input));
}
