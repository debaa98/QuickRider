import { createHmac, timingSafeEqual } from 'node:crypto';

export type SignatureProblem = 'MISSING' | 'MALFORMED' | 'STALE' | 'MISMATCH';

export const hmac = (secret: string, timestamp: number | string, rawBody: Buffer | string) =>
  createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest();

/** Builds `t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. */
export function signatureHeader(secret: string, rawBody: string, timestamp = Math.floor(Date.now() / 1000)): string {
  return `t=${timestamp},v1=${hmac(secret, timestamp, rawBody).toString('hex')}`;
}

/**
 * Checks the header against the exact bytes received. The timestamp is inside the signed text,
 * so an old request cannot be given a new one; the age limit then bounds replays.
 */
export function checkSignature(
  header: string | undefined,
  rawBody: Buffer,
  secret: string,
  toleranceS: number,
  nowS = Date.now() / 1000,
): SignatureProblem | null {
  if (!header) return 'MISSING';
  let timestamp: string | undefined;
  const candidates: string[] = [];
  for (const part of header.split(',')) {
    const [key, value] = part.trim().split('=', 2);
    if (key === 't') timestamp = value;
    // Several v1 values are allowed, so the secret can be rotated without downtime.
    if (key === 'v1' && value) candidates.push(value);
  }
  if (!timestamp || !/^\d{1,12}$/.test(timestamp) || candidates.length === 0) return 'MALFORMED';

  const expected = hmac(secret, timestamp, rawBody);
  const genuine = candidates.some((hex) => {
    if (!/^[0-9a-f]{64}$/i.test(hex)) return false;
    return timingSafeEqual(Buffer.from(hex, 'hex'), expected);
  });
  if (!genuine) return 'MISMATCH';
  return Math.abs(nowS - Number(timestamp)) > toleranceS ? 'STALE' : null;
}
