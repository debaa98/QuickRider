import { randomBytes, scrypt as scryptCb, timingSafeEqual, webcrypto } from 'node:crypto';
import { promisify } from 'node:util';
import type { FastifyRequest } from 'fastify';
import { jwtVerify, SignJWT } from 'jose';
import { forbidden, unauthorized } from './errors.js';

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';
export interface Actor {
  id: string;
  role: Role;
  /** Created by the eval hook; gets roomier rate limits so load tests can run. */
  eval?: boolean;
}

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${(await scrypt(password, salt, 32)).toString('hex')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [salt, hash] = stored.split(':');
  if (!salt || !hash) return false;
  return timingSafeEqual(await scrypt(password, Buffer.from(salt, 'hex'), 32), Buffer.from(hash, 'hex'));
}

export class Tokens {
  /** Imported once: given raw bytes, jose would import the key again on every request. */
  private readonly key: Promise<webcrypto.CryptoKey>;

  constructor(
    secret: string,
    private readonly ttl: string,
  ) {
    this.key = webcrypto.subtle.importKey(
      'raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'],
    );
  }

  async sign(actor: Actor): Promise<string> {
    return new SignJWT({ role: actor.role, ...(actor.eval ? { eval: true } : {}) })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(actor.id)
      .setIssuer('tomato-live')
      .setIssuedAt()
      .setExpirationTime(this.ttl)
      .sign(await this.key);
  }

  async verify(token: string): Promise<Actor> {
    try {
      const { payload } = await jwtVerify(token, await this.key, { algorithms: ['HS256'], issuer: 'tomato-live' });
      return { id: payload.sub!, role: payload.role as Role, eval: payload.eval === true };
    } catch {
      throw unauthorized();
    }
  }
}

export function bearerToken(req: FastifyRequest): string | undefined {
  const match = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '');
  return match?.[1];
}

/** The caller, on routes that declared `config.auth`. */
export function actorOf(req: FastifyRequest): Actor {
  if (!req.actor) throw unauthorized();
  return req.actor;
}

/** Riders act on their own path only; admins may act for anyone. */
export function requireSelfOrAdmin(req: FastifyRequest, id: string): Actor {
  const actor = actorOf(req);
  if (actor.role !== 'admin' && actor.id !== id) throw forbidden('This belongs to another account');
  return actor;
}
