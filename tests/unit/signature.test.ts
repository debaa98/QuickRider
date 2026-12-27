import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { checkSignature, signatureHeader } from '../../src/modules/payments/signature.js';

const body = Buffer.from('{"id":"evt_1"}');
const now = 1_800_000_000;
const check = (header: string | undefined, b = body, secret = 'whsec_x') => checkSignature(header, b, secret, 300, now);

describe('webhook signature', () => {
  it('matches the documented format', () => {
    const v1 = createHmac('sha256', 'whsec_x').update(`${now}.{"id":"evt_1"}`).digest('hex');
    expect(signatureHeader('whsec_x', body.toString(), now)).toBe(`t=${now},v1=${v1}`);
    expect(check(`t=${now},v1=${v1}`)).toBeNull();
    expect(check(`v1=${v1}, t=${now}`)).toBeNull();
  });

  it('refuses anything that was not signed with the secret', () => {
    const good = signatureHeader('whsec_x', body.toString(), now);
    expect(check(signatureHeader('other', body.toString(), now))).toBe('MISMATCH');
    expect(check(good, Buffer.from('{"id":"evt_2"}'))).toBe('MISMATCH');
    // Moving the timestamp forward to dodge the age limit breaks the signature.
    expect(check(good.replace(String(now), String(now + 1)))).toBe('MISMATCH');
    expect(check(`t=${now},v1=abc`)).toBe('MISMATCH');
  });

  it('refuses missing, malformed and stale headers', () => {
    expect(check(undefined)).toBe('MISSING');
    for (const h of ['nonsense', `t=${now}`, 'v1=00', `t=-5,v1=${'0'.repeat(64)}`]) expect(check(h)).toBe('MALFORMED');
    expect(check(signatureHeader('whsec_x', body.toString(), now - 301))).toBe('STALE');
    expect(check(signatureHeader('whsec_x', body.toString(), now + 301))).toBe('STALE');
    expect(check(signatureHeader('whsec_x', body.toString(), now - 299))).toBeNull();
  });
});
