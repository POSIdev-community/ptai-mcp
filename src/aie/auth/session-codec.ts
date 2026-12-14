import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import os from 'node:os';
import { Platform } from '../../utils/platform-constants.js';
import type { SharedSession } from './models.js';

export interface SessionIdentity {
  user: string;
  machine: string;
}

export interface HostIdentitySource {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  username?: string;
  hostname?: string;
}

const windowsNetBiosLimit = 15;

/** Exact BE4P AesCrypt/Crypt format: machine key, user IV, 8-byte salt, AES-CBC/PKCS7. */
export class SessionCodec {

  private readonly iv: Buffer;
  private readonly key: Buffer;

  public constructor(user?: string, machine?: string) {
    const fallback = user === undefined || machine === undefined ? defaultSessionIdentity() : undefined;
    this.iv = material(user ?? fallback!.user, 24, '==');
    this.key = material(machine ?? fallback!.machine, 44, '=');
  }

  public encode(session: SharedSession, salt = randomBytes(8)): string {
    if (salt.length !== 8) {
      throw new Error('Salt must be 8 bytes.');
    }

    const cipher = createCipheriv('aes-256-cbc', this.key, this.iv);

    return Buffer.concat([
      cipher.update(Buffer.concat([salt, Buffer.from(JSON.stringify(session))])),
      cipher.final(),
    ]).toString('base64');
  }

  public decode(encoded: string): SharedSession {
    const cipher = createDecipheriv('aes-256-cbc', this.key, this.iv);
    const text = Buffer.concat([cipher.update(Buffer.from(encoded.trim(), 'base64')), cipher.final()])
      .subarray(8)
      .toString('utf8');

    const value = JSON.parse(text) as Partial<SharedSession>;

    if (
      ![value.AccessToken, value.RefreshToken, value.EnterpriseApiUri].every(
        (v) => typeof v === 'string' && v.length > 0,
      )
    ) {
      throw new Error('Invalid shared session.');
    }

    return value as SharedSession;
  }
}

export function defaultSessionIdentity(source: HostIdentitySource = {}): SessionIdentity {
  const platform = source.platform ?? process.platform;
  const env = source.env ?? process.env;
  const host = nonEmpty(source.hostname) ?? os.hostname();
  const user = nonEmpty(source.username) ?? safeUsername() ?? nonEmpty(env.USERNAME) ?? nonEmpty(env.USER) ?? '';

  if (platform === Platform.Windows) {
    return {
      user,
      machine: nonEmpty(env.COMPUTERNAME) ?? netBiosName(host),
    };
  }

  return { user, machine: host };
}

export function compatibleSessionIdentities(source: HostIdentitySource = {}): SessionIdentity[] {
  const env = source.env ?? process.env;
  const host = nonEmpty(source.hostname) ?? os.hostname();
  const primary = defaultSessionIdentity({ ...source, env, hostname: host });
  const users = unique([primary.user, safeUsername(), env.USERNAME, env.USER]);
  const machines = unique([
    primary.machine,
    host,
    env.COMPUTERNAME,
    env.HOSTNAME,
    netBiosName(host),
    host.split('.')[0],
    host.slice(0, windowsNetBiosLimit),
    host.toUpperCase(),
    host.toLowerCase(),
  ]);

  return users.flatMap((user) => machines.map((machine) => ({ user, machine })));
}

export function compatibleSessionCodecs(source: HostIdentitySource = {}): SessionCodec[] {
  return compatibleSessionIdentities(source).map(({ user, machine }) => new SessionCodec(user, machine));
}

export function sessionFingerprint(value: SharedSession | null) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function safeUsername(): string | undefined {
  try {
    return nonEmpty(os.userInfo().username);
  } catch {
    return undefined;
  }
}

function nonEmpty(value?: string): string | undefined {
  return value && value.trim() ? value : undefined;
}

function netBiosName(host: string): string {
  return host.split('.')[0].slice(0, windowsNetBiosLimit).toUpperCase();
}

function unique(values: Array<string | undefined>): string[] {
  const seen = new Set<string>();

  for (const value of values) {
    const item = nonEmpty(value);

    if (item && !seen.has(item)) {
      seen.add(item);
    }
  }

  return [...seen];
}

function material(value: string, length: number, suffix: string): Buffer {
  let text = value.replace(/[^A-Za-z0-9+/]/g, '') || 'AIEnterprise';
  text += suffix;
  text = text.length < length ? text[0].repeat(length - text.length) + text : text.slice(-length);

  return Buffer.from(text, 'base64');
}
