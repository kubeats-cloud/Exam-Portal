import { describe, expect, it } from 'vitest';
import {
  acceptsKeyKind,
  describeSebAssurance,
  describeSebRequirement,
  isSebRequired,
  resolveSebSettings,
  sebPublishReadiness,
  validateSebSettings,
} from '../policy';
import { DEFAULT_SEB_SETTINGS } from '../types';
import { buildSebConfig, sebConfigFile, toSebPlistXml } from '../config';

describe('resolveSebSettings', () => {
  it('reads absence as "SEB is not required"', () => {
    // Every exam version published in Passes 2-10 carries no `seb` block at all,
    // and must keep delivering exactly as it did.
    expect(resolveSebSettings(undefined)).toEqual(DEFAULT_SEB_SETTINGS);
    expect(resolveSebSettings(null)).toEqual(DEFAULT_SEB_SETTINGS);
    expect(resolveSebSettings({})).toEqual(DEFAULT_SEB_SETTINGS);
    expect(resolveSebSettings('on')).toEqual(DEFAULT_SEB_SETTINGS);
  });

  it('reads a stored block in snake_case and camelCase alike', () => {
    expect(
      resolveSebSettings({
        require_seb: true,
        accept_keys: ['config_key'],
        allow_js_api: false,
        download_note: '  Open the file on the desk  ',
        quit_password_set: true,
      }),
    ).toEqual({
      require_seb: true,
      accept_keys: ['config_key'],
      allow_js_api: false,
      download_note: 'Open the file on the desk',
      quit_password_set: true,
    });

    expect(resolveSebSettings({ requireSeb: true, allowJsApi: false }).require_seb).toBe(true);
    expect(resolveSebSettings({ requireSeb: true, allowJsApi: false }).allow_js_api).toBe(false);
  });

  it('drops unknown key kinds and de-duplicates the rest', () => {
    expect(
      resolveSebSettings({ accept_keys: ['config_key', 'config_key', 'nonsense'] }).accept_keys,
    ).toEqual(['config_key']);
  });

  it('defaults the JS API ON, so a Mac lab is not locked out by silence', () => {
    expect(resolveSebSettings({ require_seb: true }).allow_js_api).toBe(true);
  });
});

describe('isSebRequired', () => {
  it('reads the whole settings blob, not just the seb block', () => {
    expect(isSebRequired({ seb: { require_seb: true } })).toBe(true);
    expect(isSebRequired({ seb: {} })).toBe(false);
    expect(isSebRequired({})).toBe(false);
    expect(isSebRequired(null)).toBe(false);
  });
});

describe('acceptsKeyKind', () => {
  it('treats an empty list as "any key this exam holds"', () => {
    expect(acceptsKeyKind(DEFAULT_SEB_SETTINGS, 'config_key')).toBe(true);
    expect(acceptsKeyKind(DEFAULT_SEB_SETTINGS, 'browser_exam_key')).toBe(true);
  });

  it('restricts to the listed kinds when a list is given', () => {
    const settings = { ...DEFAULT_SEB_SETTINGS, accept_keys: ['browser_exam_key' as const] };
    expect(acceptsKeyKind(settings, 'browser_exam_key')).toBe(true);
    expect(acceptsKeyKind(settings, 'config_key')).toBe(false);
  });
});

describe('validateSebSettings', () => {
  it('accepts absence and a well-formed block', () => {
    expect(validateSebSettings(undefined).ok).toBe(true);
    expect(validateSebSettings({ require_seb: true, accept_keys: ['config_key'] }).ok).toBe(true);
  });

  it('refuses the wrong types', () => {
    expect(validateSebSettings({ require_seb: 'yes' }).ok).toBe(false);
    expect(validateSebSettings({ accept_keys: 'config_key' }).ok).toBe(false);
    expect(validateSebSettings({ download_note: 42 }).ok).toBe(false);
    expect(validateSebSettings('nonsense').ok).toBe(false);
  });

  it('refuses an unknown key kind by name', () => {
    const result = validateSebSettings({ accept_keys: ['screen_key'] });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]?.message).toMatch(/screen_key/);
  });

  it('refuses a note longer than the column allows', () => {
    expect(validateSebSettings({ download_note: 'x'.repeat(1001) }).ok).toBe(false);
  });
});

describe('sebPublishReadiness', () => {
  it('refuses an exam that requires SEB with no key at all', () => {
    const result = sebPublishReadiness({
      settings: { ...DEFAULT_SEB_SETTINGS, require_seb: true },
      keyCount: 0,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[0]?.message).toMatch(/every request would be refused/i);
    }
  });

  it('accepts one with a key, and any exam that does not require SEB', () => {
    expect(
      sebPublishReadiness({
        settings: { ...DEFAULT_SEB_SETTINGS, require_seb: true },
        keyCount: 1,
      }).ok,
    ).toBe(true);
    expect(sebPublishReadiness({ settings: DEFAULT_SEB_SETTINGS, keyCount: 0 }).ok).toBe(true);
  });
});

describe('describeSebAssurance', () => {
  it('states the limit of the control, in the place the decision is made', () => {
    const lines = describeSebAssurance().join(' ');
    expect(lines).toMatch(/reproduced by anyone who obtains the .seb/i);
    expect(lines).toMatch(/supervised invigilation/i);
    expect(lines).toMatch(/rather than relying on it alone/i);
    // The operational trap that bites a second year of exams.
    expect(lines).toMatch(/Browser Exam Keys change when Safe Exam Browser itself is upgraded/i);
  });
});

describe('describeSebRequirement', () => {
  it('tells the candidate what to open', () => {
    expect(describeSebRequirement(DEFAULT_SEB_SETTINGS)[0]).toMatch(/Safe Exam Browser/);
  });

  it('mentions the quit password only when one is set', () => {
    expect(describeSebRequirement(DEFAULT_SEB_SETTINGS).join(' ')).not.toMatch(/quit password/i);
    expect(
      describeSebRequirement({ ...DEFAULT_SEB_SETTINGS, quit_password_set: true }).join(' '),
    ).toMatch(/quit password/i);
  });

  it("includes the exam's own note when there is one", () => {
    expect(
      describeSebRequirement({ ...DEFAULT_SEB_SETTINGS, download_note: 'Ask at the desk.' }),
    ).toContain('Ask at the desk.');
  });
});

describe('buildSebConfig', () => {
  const input = {
    startUrl: 'https://exams.university.test/student',
    examTitle: 'Physics I',
    settings: { ...DEFAULT_SEB_SETTINGS, require_seb: true },
  };

  it('switches the request hash ON — the whole mechanism depends on it', () => {
    expect(buildSebConfig(input).sendBrowserExamKey).toBe(true);
  });

  it('locks the browser down to the exam', () => {
    const config = buildSebConfig(input);
    expect(config).toMatchObject({
      allowReconfiguration: false,
      allowSwitchToApplications: false,
      allowBrowsingBackForward: false,
      enablePrintScreen: false,
      allowScreenSharing: false,
      enablePlugIns: false,
      startURL: input.startUrl,
    });
  });

  it('leaves the CAMERA on, because Pass 9 proctoring cannot work without it', () => {
    expect(buildSebConfig(input).browserMediaCaptureCamera).toBe(true);
    expect(buildSebConfig(input).browserMediaCaptureMicrophone).toBe(false);
  });

  it('stores a quit password only as a hash, never in plaintext', () => {
    const config = buildSebConfig({ ...input, hashedQuitPassword: 'd'.repeat(64) });
    expect(config.hashedQuitPassword).toBe('d'.repeat(64));
    expect(JSON.stringify(config)).not.toMatch(/password":"(?!d{64})/);
  });

  it('adds URL filter rules only when origins are supplied', () => {
    expect(buildSebConfig(input).enableURLFilter).toBe(false);
    const filtered = buildSebConfig({
      ...input,
      allowedOrigins: ['https://db.supabase.test/', 'https://db.supabase.test/'],
    });
    expect(filtered.enableURLFilter).toBe(true);
    expect(filtered.URLFilterRules).toEqual([
      { action: 1, active: true, expression: 'https://db.supabase.test/*', regex: false },
    ]);
  });

  it('never contains a Config Key or Browser Exam Key', () => {
    // The keys identify the configuration; putting one INSIDE the configuration
    // would hand every lab machine the secret it is meant to prove it holds.
    const serialised = JSON.stringify(buildSebConfig(input));
    expect(serialised).not.toMatch(/configKey/i);
    expect(serialised).not.toMatch(/browserExamKey"/);
  });
});

describe('toSebPlistXml', () => {
  it('emits a valid plist header and a sorted dictionary', () => {
    const xml = toSebPlistXml({ zebra: true, alpha: 'x', middle: 7 });
    expect(xml).toMatch(/^<\?xml version="1\.0" encoding="UTF-8"\?>/);
    expect(xml).toContain('<!DOCTYPE plist PUBLIC');
    expect(xml.indexOf('<key>alpha</key>')).toBeLessThan(xml.indexOf('<key>middle</key>'));
    expect(xml.indexOf('<key>middle</key>')).toBeLessThan(xml.indexOf('<key>zebra</key>'));
    expect(xml).toContain('<string>x</string>');
    expect(xml).toContain('<integer>7</integer>');
    expect(xml).toContain('<true/>');
  });

  it('is byte-stable for the same input', () => {
    // The Config Key is derived from the configuration, so a file that
    // reshuffled itself between downloads would invalidate the stored key.
    const dict = buildSebConfig({
      startUrl: 'https://x.test/student',
      examTitle: 'A',
      settings: DEFAULT_SEB_SETTINGS,
    });
    expect(toSebPlistXml(dict)).toBe(toSebPlistXml(dict));
    expect(toSebPlistXml({ a: 1, b: 2 })).toBe(toSebPlistXml({ b: 2, a: 1 }));
  });

  it('escapes XML in values a staff member typed', () => {
    const xml = toSebPlistXml({ title: 'Maths & "Physics" <2026>' });
    expect(xml).toContain('<string>Maths &amp; &quot;Physics&quot; &lt;2026&gt;</string>');
    expect(xml).not.toContain('<2026>');
  });

  it('renders nested arrays and dictionaries', () => {
    const xml = toSebPlistXml({ rules: [{ active: true, expression: 'https://x.test/*' }] });
    expect(xml).toContain('<array>');
    expect(xml).toContain('<key>expression</key>');
  });

  it('renders an empty array and dictionary without a body', () => {
    expect(toSebPlistXml({ none: [] })).toContain('<array/>');
    expect(toSebPlistXml({ none: {} })).toContain('<dict/>');
  });
});

describe('sebConfigFile', () => {
  it('produces a complete .seb document', () => {
    const file = sebConfigFile({
      startUrl: 'https://exams.university.test/student',
      examTitle: 'Physics I',
      settings: { ...DEFAULT_SEB_SETTINGS, require_seb: true },
    });
    expect(file).toContain('<key>startURL</key>');
    expect(file).toContain('<string>https://exams.university.test/student</string>');
    expect(file.trimEnd().endsWith('</plist>')).toBe(true);
  });
});
