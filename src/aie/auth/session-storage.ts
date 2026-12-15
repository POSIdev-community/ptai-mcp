import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ErrorCode } from '../../shared/error-codes.js';
import { ToolError } from '../../shared/errors.js';
import { NodeErrorCode } from '../../shared/io-constants.js';
import { type SharedSession } from './models.js';
import { compatibleSessionCodecs, SessionCodec, sessionFingerprint } from './session-codec.js';
import { withSessionLock } from './session-lock.js';

const unreadablePrefix = 'unreadable:';

export class SessionStorage {

  private readonly codec: SessionCodec;
  private readonly decoders: readonly SessionCodec[];

  public constructor(
    public readonly file: string,
    codec?: SessionCodec,
    decoders?: readonly SessionCodec[],
  ) {
    this.codec = codec ?? new SessionCodec();
    this.decoders = decoders ?? (codec ? [codec] : compatibleSessionCodecs());
  }

  public async read(): Promise<SharedSession | null> {
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        return this.decode(await fs.readFile(this.file, 'utf8'));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === NodeErrorCode.NotFound) {
          return null;
        }

        // BE4P writes in place. A partial write is not a logout event.
        if (attempt === 9) {
          throw sessionUnreadableError();
        }

        await delay(50);
      }
    }

    return null;
  }

  public async readForWrite(allowUnreadable = false): Promise<{ session: SharedSession | null; fingerprint: string }> {
    try {
      const session = await this.read();

      return { session, fingerprint: sessionFingerprint(session) };
    } catch (error) {
      if (!allowUnreadable || !(error instanceof ToolError) || error.code !== ErrorCode.SessionUnreadable) {
        throw error;
      }

      return { session: null, fingerprint: await this.unreadableFingerprint() };
    }
  }

  public async write(value: SharedSession, expected?: string, beforeCommit?: () => void) {
    await this.withLock(() => this.replace(value, expected, beforeCommit));
  }

  public async refresh(
    expected: string,
    update: (current: SharedSession) => Promise<SharedSession>,
  ): Promise<SharedSession> {
    return this.withLock(async () => {
      const current = await this.read();

      if (!current) {
        throw new ToolError(ErrorCode.LoginRequired, 'Shared session was removed.');
      }

      if (sessionFingerprint(current) !== expected) {
        return current;
      }

      const updated = await update(current);
      await this.replace(updated, expected);

      return updated;
    });
  }

  public async clear(expected?: string) {
    await this.withLock(async () => {
      await this.verify(expected);
      await fs.rm(this.file, { force: true });
    });
  }

  private async replace(value: SharedSession, expected?: string, beforeCommit?: () => void) {
    const encoded = this.codec.encode(value);
    await this.verify(expected);
    beforeCommit?.();
    // Match legacy BE4P File.WriteAllText: its watcher handles Changed only.
    // Atomic rename can be invisible to that watcher or look like a logout.
    // Node readers retry incomplete records; Node writers coordinate via lock.
    // A legacy BE4P does not honor this lock, so cross-runtime refresh remains
    // best-effort until the optional BE4P coordination fix is adopted.
    await fs.writeFile(this.file, encoded, { mode: 0o600 });
  }

  private async verify(expected?: string) {
    if (expected === undefined) {
      return;
    }

    const current = await this.readForWrite(expected.startsWith(unreadablePrefix));

    if (current.fingerprint !== expected) {
      throw new ToolError(
        ErrorCode.ContextChanged,
        'Shared session changed during the operation. The newer record has been preserved.',
      );
    }
  }

  private async unreadableFingerprint(): Promise<string> {
    try {
      const raw = await fs.readFile(this.file);

      return `${unreadablePrefix}${createHash('sha256').update(raw).digest('hex')}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === NodeErrorCode.NotFound) {
        return sessionFingerprint(null);
      }

      throw sessionUnreadableError();
    }
  }

  private decode(encoded: string): SharedSession {
    let lastError: unknown;

    for (const candidate of this.decoders) {
      try {
        return candidate.decode(encoded);
      } catch (error) {
        lastError = error;
      }
    }

    throw lastError;
  }

  private async withLock<T>(action: () => Promise<T>): Promise<T> {
    try {
      await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    } catch {
      throw new ToolError(ErrorCode.SessionUnwritable, 'Could not create the AIE session directory.', {
        next_action: 'Check write access to the session directory for the OS user running MCP.',
      });
    }

    return withSessionLock(this.file, action);
  }
}

function sessionUnreadableError(): ToolError {
  return new ToolError(ErrorCode.SessionUnreadable, 'The shared session cannot be read. It has not been overwritten.', {
    next_action: 'Check the session file permissions and OS identity; sign in again with force_login=true if needed.',
  });
}
