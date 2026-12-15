import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { boundedBody } from '../../../src/aie/api/body.js';
import { AieApi } from '../../../src/aie/api/client.js';
import { serverUrl } from '../../../src/aie/api/server-url.js';
import { AieContractLine, aieProfile, contractLine, supportedVersion } from '../../../src/aie/api/version.js';
import {
  checkReadback,
  preserveReadExtras,
  validateWrite,
  verifyRevision,
  writable,
} from '../../../src/aie/api/write-schema.js';
import {
  compatibleSessionCodecs,
  defaultSessionIdentity,
  SessionCodec,
  sessionFingerprint,
} from '../../../src/aie/auth/session-codec.js';
import { SessionStorage } from '../../../src/aie/auth/session-storage.js';
import { matches } from '../../../src/aie/projects/findings.js';
import { Operations } from '../../../src/aie/runtime/operations.js';
import { Pages } from '../../../src/aie/runtime/pagination.js';
import { result } from '../../../src/mcp/result.js';
import { safeError, ToolError } from '../../../src/shared/errors.js';
import { merge, revision } from '../../../src/shared/json.js';

const temporary: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(temporary.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe('AIE compatibility and safe results', () => {
  it.each(['6.3.0', '6.3.12.1234', '6.4.0', '6.4.1-rc.2+build', '6.5.0', '6.5.1-rc.1+build'])(
    'accepts %s with the same API contract',
    (version) => expect(supportedVersion(version)).toBe(version),
  );
  it.each(['6.30.0', '6.2.9', '6.6.0', '7.3.0'])('rejects unsupported %s', (version) =>
    expect(() => supportedVersion(version)).toThrow(expect.objectContaining({ code: 'AIE_VERSION_UNSUPPORTED' })),
  );
  it.each(['', 'unknown', '6.4', null, {}])('distinguishes unknown version %j', (version) =>
    expect(() => supportedVersion(version)).toThrow(expect.objectContaining({ code: 'AIE_VERSION_UNKNOWN' })),
  );
  it('resolves strict compatibility profiles without silently falling back for unsupported versions', () => {
    expect(aieProfile(undefined)).toMatchObject({
      line: AieContractLine.V63,
      scanScopedIssueDetails: false,
      projectScopedHistory: false,
    });
    expect(contractLine('6.3.1')).toBe(AieContractLine.V63);
    expect(contractLine('6.4.0')).toBe(AieContractLine.V64);
    expect(aieProfile(' 6.5.0 ')).toMatchObject({
      line: AieContractLine.V65,
      scanScopedIssueDetails: true,
      projectScopedHistory: true,
    });
    for (const unsupported of ['6.2.9', '6.6.0', '7.0.0']) {
      expect(() => aieProfile(unsupported)).toThrow(expect.objectContaining({ code: 'AIE_VERSION_UNSUPPORTED' }));
      expect(() => validateWrite('ProjectSettingsUpdateModel', {}, unsupported)).toThrow(
        expect.objectContaining({ code: 'AIE_VERSION_UNSUPPORTED' }),
      );
    }
    for (const malformed of ['', '6.5', 'invalid']) {
      expect(() => aieProfile(malformed)).toThrow(expect.objectContaining({ code: 'AIE_VERSION_UNKNOWN' }));
    }
    const api = new AieApi('https://example.com', 'token', vi.fn());
    api.serverVersion = '6.6.0';
    expect(() => api.issueDetails('p', 's', 'i')).toThrow(expect.objectContaining({ code: 'AIE_VERSION_UNSUPPORTED' }));
    expect(() => api.issueHistory('p', 'b', 'i')).toThrow(expect.objectContaining({ code: 'AIE_VERSION_UNSUPPORTED' }));
    expect(() => api.directoryContent('p', 'b', '', 1)).toThrow(
      expect.objectContaining({ code: 'AIE_VERSION_UNSUPPORTED' }),
    );
  });
  it.each([
    'http://example.com',
    'https://user:password@example.com',
    'https://example.com/a',
    'https://example.com?secret=x',
    'bad',
  ])('rejects unsafe server origin %s', (value) => expect(() => serverUrl(value)).toThrow());
  it('normalizes an origin and preserves normal TLS', () =>
    expect(serverUrl('https://EXAMPLE.com/')).toBe('https://example.com'));
  it('never serializes an unknown exception or its credentials', () =>
    expect(JSON.stringify(safeError(new Error('token=secret'), 'test'))).not.toContain('secret'));
  it('limits the entire duplicated MCP envelope', () => {
    const response = result({ payload: 'x'.repeat(140_000) });
    expect(response.isError).toBe(true);
    expect(response.structuredContent).toMatchObject({ error: { code: 'AIE_RESULT_LIMIT' } });
  });
});

describe('BE4P shared session codec and storage', () => {
  const session = {
    AccessToken: 'synthetic-access',
    RefreshToken: 'synthetic-refresh',
    EnterpriseApiUri: 'https://example.com',
  };
  it('round trips the BE4P format and salts each write', () => {
    const codec = new SessionCodec('dev.user', 'HOST-01');
    expect(codec.decode(codec.encode(session))).toEqual(session);
    expect(codec.encode(session)).not.toBe(codec.encode(session));
    expect(() => new SessionCodec('other', 'HOST-01').decode(codec.encode(session))).toThrow();
    expect(() => codec.encode(session, Buffer.alloc(7))).toThrow();
  });
  it('matches independently generated .NET AES fixtures', async () => {
    const fixtures = JSON.parse(
      await fs.readFile(new URL('../../fixtures/session-codec.json', import.meta.url), 'utf8'),
    ) as Array<{ user: string; machine: string; ciphertext: string }>;
    for (const fixture of fixtures) {
      const codec = new SessionCodec(fixture.user, fixture.machine);
      expect(codec.encode(session, Buffer.from([0, 1, 2, 3, 4, 5, 6, 7]))).toBe(fixture.ciphertext);
      expect(codec.decode(fixture.ciphertext)).toEqual(session);
    }
  });
  it('atomically preserves a newer shared record against a late writer/logout', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ptai-session-'));
    temporary.push(root);
    const store = new SessionStorage(path.join(root, 'shared_variables'), new SessionCodec('dev.user', 'HOST-01'));
    expect(await store.read()).toBeNull();
    await store.write(session, sessionFingerprint(null));
    const old = sessionFingerprint(session);
    await store.write({ ...session, AccessToken: 'new-access' }, old);
    await expect(store.write(session, old)).rejects.toMatchObject({ code: 'AIE_CONTEXT_CHANGED' });
    await expect(store.clear(old)).rejects.toMatchObject({ code: 'AIE_CONTEXT_CHANGED' });
    expect((await store.read())?.AccessToken).toBe('new-access');
    await store.clear();
    expect(await store.read()).toBeNull();
  });
  it('reports unreadable records without replacing them', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ptai-session-'));
    temporary.push(root);
    const file = path.join(root, 'shared_variables');
    await fs.writeFile(file, 'partial');
    await expect(new SessionStorage(file).read()).rejects.toMatchObject({ code: 'AIE_SESSION_UNREADABLE' });
    expect(await fs.readFile(file, 'utf8')).toBe('partial');
  });
  it('aligns default Windows identity with .NET Environment.MachineName and decodes legacy hostname variants', async () => {
    expect(
      defaultSessionIdentity({
        platform: 'win32',
        env: { COMPUTERNAME: 'WS-AZHUKOV-PTDE' },
        username: 'azhukov',
        hostname: 'ws-azhukov-ptdemo.ptdemo.local',
      }),
    ).toEqual({ user: 'azhukov', machine: 'WS-AZHUKOV-PTDE' });
    expect(
      defaultSessionIdentity({
        platform: 'win32',
        env: {},
        username: 'azhukov',
        hostname: 'desktop-long-hostname-123.local',
      }),
    ).toEqual({ user: 'azhukov', machine: 'DESKTOP-LONG-HO' });

    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ptai-compat-'));
    temporary.push(root);
    const file = path.join(root, 'shared_variables');
    const source = {
      platform: 'win32' as const,
      env: { COMPUTERNAME: 'WS-AZHUKOV-PTDE' },
      username: 'azhukov',
      hostname: 'ws-azhukov-ptdemo',
    };
    const primary = defaultSessionIdentity(source);
    const decoders = compatibleSessionCodecs(source);
    const storage = new SessionStorage(file, new SessionCodec(primary.user, primary.machine), decoders);

    await fs.writeFile(file, new SessionCodec('azhukov', 'ws-azhukov-ptdemo').encode(session));
    expect(await storage.read()).toEqual(session);

    await fs.writeFile(file, new SessionCodec('azhukov', 'WS-AZHUKOV-PTDE').encode(session));
    expect(await storage.read()).toEqual(session);
  });
});

describe('bounded snapshot pages and operation lifecycle', () => {
  it('binds immutable cursors to identity, tool, target and page size', async () => {
    const pages = new Pages();
    const load = vi.fn(async () => [1, 2, 3]);
    const first = await pages.list('user', 'tool', { project: 'a' }, { page_size: 1 }, load);
    const request = { page_size: 1, cursor: first.next_cursor! };
    const next = await pages.list('user', 'tool', { project: 'a' }, request, load);
    expect(next.items).toEqual([2]);
    expect((await pages.list('user', 'tool', { project: 'a' }, request, load)).items).toEqual([2]);
    expect(load).toHaveBeenCalledTimes(1);
    await expect(pages.list('other', 'tool', { project: 'a' }, request, load)).rejects.toMatchObject({
      code: 'AIE_CURSOR_INVALID',
    });
    await expect(pages.list('user', 'tool', { project: 'b' }, request, load)).rejects.toMatchObject({
      code: 'AIE_CURSOR_INVALID',
    });
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 600_001);
    await expect(pages.list('user', 'tool', { project: 'a' }, request, load)).rejects.toMatchObject({
      code: 'AIE_CURSOR_INVALID',
    });
    await expect(pages.list('user', 'tool', {}, { page_size: 101 }, load)).rejects.toThrow();
  });
  it('retains terminal results and emits one completion independently of polling', async () => {
    const completed = vi.fn();
    const operations = new Operations(completed);
    const job = operations.start('identity', 'create', 'target', async (context) => {
      context.stage('creating');
      context.applied('created', { project_id: 'id' });
      return { saved: true };
    });
    await vi.waitFor(() => expect(operations.get('identity', job.operation_id).state).toBe('succeeded'));
    expect(operations.get('identity', job.operation_id).result).toEqual({ saved: true });
    expect(operations.get('identity', job.operation_id).known_ids).toEqual({ project_id: 'id' });
    expect(completed).toHaveBeenCalledTimes(1);
    expect(() => operations.get('other', job.operation_id)).toThrow(
      expect.objectContaining({ code: 'AIE_CONTEXT_CHANGED' }),
    );
    expect(() => operations.get('identity', 'lost')).toThrow(
      expect.objectContaining({ code: 'AIE_OPERATION_NOT_FOUND' }),
    );
    await operations.close();
  });
  it('reports cancellation with already applied stages and rejects incompatible writes', async () => {
    const operations = new Operations();
    let resume!: () => void;
    const waiting = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const job = operations.start('identity', 'upload', 'target', async (context) => {
      context.applied('uploaded');
      await waiting;
      context.check();
      return {};
    });
    await Promise.resolve();
    expect(() => operations.start('identity', 'other', 'target', async () => ({}))).toThrow(
      expect.objectContaining({ code: 'AIE_TARGET_BUSY' }),
    );
    expect(operations.cancel('identity', job.operation_id).state).toBe('cancelling');
    resume();
    await vi.waitFor(() => expect(operations.get('identity', job.operation_id).state).toBe('cancelled'));
    expect(operations.get('identity', job.operation_id).effects).toBe('partial');
    await operations.close();
  });
});

describe('write contract, merge and finding filters', () => {
  it('preserves newer nested server fields while rejecting unknown caller changes', () => {
    const current = {
      sourceType: 'Local',
      whiteBoxSettings: { patternMatchingEnabled: true, asintEnabled: true, searchForRaceConditionsEnabled: true },
    };
    const patch = { whiteBoxSettings: { patternMatchingEnabled: false } };
    const updated = merge(writable('ProjectSettingsUpdateModel', current), patch) as Record<string, unknown>;
    validateWrite('ProjectSettingsUpdateModel', updated);
    expect(preserveReadExtras('ProjectSettingsUpdateModel', current, updated, patch)).toEqual({
      whiteBoxSettings: { patternMatchingEnabled: false, asintEnabled: true, searchForRaceConditionsEnabled: true },
    });
    expect(() =>
      validateWrite('ProjectSettingsUpdateModel', merge(updated, { whiteBoxSettings: { arbitraryNewField: true } })),
    ).toThrow();
  });
  it('deep merges objects and replaces arrays without mutating the original', () => {
    const base = { nested: { a: 1, b: 2 }, list: [1, 2] };
    expect(merge(base, { nested: { a: 3 }, list: [4] })).toEqual({ nested: { a: 3, b: 2 }, list: [4] });
    expect(base.nested.a).toBe(1);
    expect(() => merge({}, JSON.parse('{"__proto__":{"polluted":true}}'))).toThrow();
  });
  it('validates real Swagger write models, unknown fields, null and revisions', () => {
    validateWrite('PreferredAgentsSettingsModel', { preferredAgents: [], preferredAgentsOnly: false });
    expect(() => validateWrite('PreferredAgentsSettingsModel', { preferredAgentsOnly: null })).toThrow();
    expect(() => validateWrite('PreferredAgentsSettingsModel', { unexpected: true })).toThrow();
    expect(() => validateWrite('PMGroupUpsertModel', { name: 'group' })).toThrow();
    expect(revision({ b: 2, a: 1 })).toBe(revision({ a: 1, b: 2 }));
    expect(() => verifyRevision({ value: 2 }, revision({ value: 1 }))).toThrow(
      expect.objectContaining({ code: 'AIE_REVISION_CONFLICT' }),
    );
    expect(() => checkReadback({ value: 2 }, { value: 1 })).toThrow(
      expect.objectContaining({ details: { effects: 'applied', next_action: expect.any(String) } }),
    );
  });
  it('uses finding category, server isNew and UI counter as distinct filters', () => {
    const issue = {
      level: 'High' as const,
      issueType: 'Vulnerability' as never,
      type: 'SQL injection',
      isNew: false,
      counter: 42,
      sourceFile: 'src\\main.cs',
      approvalState: 'None' as const,
    };
    expect(matches(issue, { severity: ['High', 'Medium'], is_new: false, counter: 42, path: 'src/main' })).toBe(true);
    expect(matches(issue, { issue_type: ['SQL injection'] })).toBe(false);
    expect(matches(issue, { is_new: true })).toBe(false);
  });
});

it('retains one bounded snapshot across pages, inherits page size and reuses continuation tokens on retries', async () => {
  const pages = new Pages();
  const items = Array.from({ length: 200 }, (_, id) => ({ id, value: 'x'.repeat(100_000) }));
  const load = vi.fn(async () => items);
  const first = await pages.list('identity', 'list', {}, { page_size: 1 }, load);
  const second = await pages.list('identity', 'list', {}, { cursor: first.next_cursor! }, load);
  const repeated = await pages.list('identity', 'list', {}, { cursor: first.next_cursor! }, load);
  expect(second.items).toEqual([items[1]]);
  expect(repeated.next_cursor).toBe(second.next_cursor);
  const third = await pages.list('identity', 'list', {}, { cursor: second.next_cursor! }, load);
  expect(third.items).toEqual([items[2]]);
  expect(load).toHaveBeenCalledOnce();
});

describe('generated API transport safety', () => {
  it('recovers the shared session but never replays a GET code exchange after rejection', async () => {
    const request = vi.fn<typeof fetch>(async () => new Response('{}', { status: 401 }));
    const api = new AieApi('https://example.com', 'original', request);
    api.beforeRequest = vi.fn(async () => 'current');
    api.recoverUnauthorized = vi.fn(async () => 'recovered');
    await expect(
      api.json(api.external.apiAuthExternalSigninCompleteGetRaw({ code: 'synthetic-code' })),
    ).rejects.toMatchObject({
      code: 'AIE_LOGIN_REQUIRED',
      details: { effects: 'not_applied', retryable: false },
    });
    expect(request).toHaveBeenCalledOnce();
    expect(api.recoverUnauthorized).toHaveBeenCalledOnce();
    expect(request.mock.calls[0][1]?.method).toBe('GET');
    expect(new Headers(request.mock.calls[0][1]?.headers).get('Authorization')).toBe('Bearer current');
  });
  it.each([200, 204])('rejects an empty successful mutation body (%s) without replaying it', async (status) => {
    const request = vi.fn(async () => new Response(null, { status }));
    const api = new AieApi('https://example.com', 'token', request);
    await expect(
      api.json(api.groups.apiConfigsPmGroupsPostRaw({ pMGroupUpsertModel: { name: 'fixture', rules: [] } })),
    ).rejects.toMatchObject({
      code: 'AIE_INVALID_RESPONSE',
      details: { effects: 'unknown', retryable: false },
    });
    expect(request).toHaveBeenCalledOnce();
  });
  it('rejects an empty read response while accepting successful void endpoints', async () => {
    const request = vi.fn(async () => new Response(null, { status: 204 }));
    const api = new AieApi('https://example.com', 'token', request);
    await expect(api.json(api.projects.apiProjectsGetRaw({}))).rejects.toMatchObject({ code: 'AIE_INVALID_RESPONSE' });
    await expect(api.empty(api.queue.stopScanRaw({ scanResultId: 'id' }))).resolves.toBeUndefined();
    expect(request).toHaveBeenCalledTimes(2);
  });
  it('refreshes a rejected read once but never automatically replays a mutation', async () => {
    const request = vi.fn<typeof fetch>(async () => new Response('[]', { status: 200 }));
    const api = new AieApi('https://example.com', 'old', request);
    api.beforeRequest = vi.fn(async () => 'current');
    api.recoverUnauthorized = vi.fn(async () => 'refreshed');
    request.mockResolvedValueOnce(new Response('{}', { status: 401 }));
    await api.json(api.projects.apiProjectsGetRaw({}));
    expect(request).toHaveBeenCalledTimes(2);
    expect(new Headers(request.mock.calls[1][1]?.headers).get('Authorization')).toBe('Bearer refreshed');
    request.mockClear();
    request.mockResolvedValueOnce(new Response('{}', { status: 401 }));
    await expect(api.empty(api.queue.stopScanRaw({ scanResultId: 'id' }))).rejects.toMatchObject({
      code: 'AIE_LOGIN_REQUIRED',
    });
    expect(request).toHaveBeenCalledTimes(1);
    expect(api.recoverUnauthorized).toHaveBeenCalledTimes(2);
  });
  it('checks the current context before sending any request', async () => {
    const request = vi.fn(async () => new Response('{}'));
    const api = new AieApi('https://example.com', 'old', request);
    api.beforeRequest = async () => {
      throw new ToolError('AIE_CONTEXT_CHANGED', 'Session changed.');
    };
    await expect(api.empty(api.queue.stopScanRaw({ scanResultId: 'id' }))).rejects.toMatchObject({
      code: 'AIE_CONTEXT_CHANGED',
    });
    expect(request).not.toHaveBeenCalled();
  });
  it('reports an unknown mutation outcome when a successful HTTP response loses its body', async () => {
    const request = vi.fn(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new DOMException('private message', 'AbortError'));
            },
          }),
        ),
    );
    const api = new AieApi('https://example.com', 'token', request);
    await expect(
      api.json(api.groups.apiConfigsPmGroupsPostRaw({ pMGroupUpsertModel: { name: 'fixture', rules: [] } })),
    ).rejects.toMatchObject({ code: 'AIE_CANCELLED', details: { effects: 'unknown', retryable: false } });
    expect(request).toHaveBeenCalledOnce();
  });
  it('accepts the real AIE scalar text/plain version response', async () => {
    const api = new AieApi(
      'https://example.com',
      'token',
      async () => new Response('6.3.0', { headers: { 'Content-Type': 'text/plain; charset=utf-8' } }),
    );
    expect(await api.json(api.version.apiVersionsPackageCurrentGetRaw())).toBe('6.3.0');
  });
  it('uses the generated endpoint and bearer header with ordinary TLS and no redirects', async () => {
    const request = vi.fn(
      async () => new Response(JSON.stringify('6.4.0'), { headers: { 'Content-Type': 'application/json' } }),
    );
    const api = new AieApi('https://example.com', 'synthetic-token', request);
    expect(await api.json(api.version.apiVersionsPackageCurrentGetRaw())).toBe('6.4.0');
    expect(request).toHaveBeenCalledWith(
      'https://example.com/api/versions/package/current',
      expect.objectContaining({ redirect: 'error', headers: { Authorization: 'Bearer synthetic-token' } }),
    );
  });
  it('separates license failures from permissions without returning raw server messages', async () => {
    const api = new AieApi(
      'https://example.com',
      'token',
      async () =>
        new Response(JSON.stringify({ errorCode: 'LicenseExpired', details: 'password=secret' }), { status: 403 }),
    );
    await expect(api.json(api.projects.apiProjectsGetRaw({}))).rejects.toMatchObject({ code: 'AIE_LICENSE_ERROR' });
  });
  it('does not replay a mutating request after a lost response', async () => {
    const request = vi.fn(async () => {
      throw new TypeError('lost token=secret');
    });
    const api = new AieApi('https://example.com', 'token', request);
    await expect(api.empty(api.queue.stopScanRaw({ scanResultId: 'id' }))).rejects.toMatchObject({
      code: 'AIE_NETWORK_ERROR',
      details: expect.objectContaining({ effects: 'unknown', retryable: false }),
    });
    expect(request).toHaveBeenCalledTimes(1);
  });
  it('limits actual streamed JSON bytes even without Content-Length', async () => {
    await expect(boundedBody(new Response('123456'), 5)).rejects.toMatchObject({ code: 'AIE_UPSTREAM_LIMIT' });
  });
  it('classifies corporate CA trust failures as TLS errors', async () => {
    const request = vi.fn(async () => {
      throw new TypeError('fetch failed', { cause: { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' } });
    });
    const api = new AieApi('https://example.com', 'token', request);
    await expect(api.json(api.version.apiVersionsPackageCurrentGetRaw())).rejects.toMatchObject({
      code: 'AIE_TLS_ERROR',
    });
  });
});
