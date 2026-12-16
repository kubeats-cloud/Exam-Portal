import { describe, expect, it } from 'vitest';
import { normaliseInet } from '@/lib/services/http';

/**
 * `x-forwarded-for` is attacker-controlled on any deployment, and both
 * `audit_log.ip` and `integrity_events.ip` are `inet` columns. An unvalidated
 * header of `not-an-ip` makes PostgREST's cast fail and the whole insert 400 —
 * which for an integrity report would be a way for a candidate to stop their
 * own warnings being recorded, by sending a junk header.
 *
 * So: an address, or null. Never anything in between.
 */
describe('normaliseInet', () => {
  it('accepts an IPv4 address', () => {
    expect(normaliseInet('203.0.113.9')).toBe('203.0.113.9');
    expect(normaliseInet('127.0.0.1')).toBe('127.0.0.1');
    expect(normaliseInet('  198.51.100.42  ')).toBe('198.51.100.42');
  });

  it('accepts an IPv6 address, in its usual spellings', () => {
    expect(normaliseInet('::1')).toBe('::1');
    expect(normaliseInet('2001:db8::1')).toBe('2001:db8::1');
    expect(normaliseInet('fe80::1ff:fe23:4567:890a')).toBe('fe80::1ff:fe23:4567:890a');
    expect(normaliseInet('::ffff:127.0.0.1')).toBe('::ffff:127.0.0.1');
  });

  it('strips the bracket, port and zone forms a proxy may send', () => {
    expect(normaliseInet('[2001:db8::1]')).toBe('2001:db8::1');
    expect(normaliseInet('203.0.113.9:54321')).toBe('203.0.113.9');
    expect(normaliseInet('fe80::1%eth0')).toBe('fe80::1');
  });

  it('REFUSES anything that is not an address', () => {
    for (const junk of [
      null,
      undefined,
      '',
      '   ',
      'unknown',
      'not-an-ip',
      "203.0.113.9'; drop table audit_log; --",
      '999.1.1.1',
      '203.0.113',
      '203.0.113.9.9',
      '01.2.3.4',
      '2001:db8::1::2',
      'gggg::1',
      'a'.repeat(60),
    ]) {
      expect(normaliseInet(junk), String(junk)).toBeNull();
    }
  });

  it('refuses a bare hostname — an inet column is not a name column', () => {
    expect(normaliseInet('localhost')).toBeNull();
    expect(normaliseInet('exam.example.ac.in')).toBeNull();
  });
});
