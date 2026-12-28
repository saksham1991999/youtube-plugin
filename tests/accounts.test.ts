import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  getDefaultAccount,
  listAccountAliases,
  readAccountTokens,
  removeAccount,
  resolveAccount,
  setDefaultAccount,
  writeAccountTokens,
} from '../src/accounts.js';
import { forgetAuthClient, getAuthClient, MEMBERSHIPS_SCOPE, requireCurrentScope } from '../src/auth.js';

const temporaryDirectories: string[] = [];

function useTemporaryConfig() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'youtube-plugin-test-'));
  temporaryDirectories.push(directory);
  process.env.YOUTUBE_PLUGIN_CONFIG_DIR = directory;
  delete process.env.YOUTUBE_PLUGIN_ACCOUNT;
  return directory;
}

afterEach(() => {
  vi.unstubAllEnvs();
  delete process.env.YOUTUBE_PLUGIN_CONFIG_DIR;
  delete process.env.YOUTUBE_PLUGIN_ACCOUNT;
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe('named account storage', () => {
  it('writes tokens with restricted permissions and resolves a sole account', () => {
    const directory = useTemporaryConfig();
    writeAccountTokens('brand_a', { access_token: 'test-token', refresh_token: 'refresh' });

    expect(listAccountAliases()).toEqual(['brand_a']);
    expect(resolveAccount()).toBe('brand_a');
    expect(readAccountTokens('brand_a')?.refresh_token).toBe('refresh');
    if (process.platform !== 'win32') {
      expect(fs.statSync(path.join(directory, 'accounts')).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(directory, 'accounts', 'brand_a.json')).mode & 0o777).toBe(0o600);
    }
  });

  it('preserves the refresh token and granted scopes during an OAuth refresh', async () => {
    useTemporaryConfig();
    vi.stubEnv('GOOGLE_CLIENT_ID', 'test-id');
    vi.stubEnv('GOOGLE_CLIENT_SECRET', 'test-secret');
    writeAccountTokens('main', { access_token: 'first', refresh_token: 'keep-me', scope: MEMBERSHIPS_SCOPE });
    const auth = await getAuthClient('main');
    const request = vi.spyOn(auth.transporter, 'request').mockResolvedValue({
      data: { access_token: 'refreshed', expires_in: 3600 },
    } as never);
    try {
      auth.credentials.expiry_date = 1;
      await getAuthClient('main');
      expect(request).toHaveBeenCalledOnce();
      expect(readAccountTokens('main')).toMatchObject({
        access_token: 'refreshed', refresh_token: 'keep-me', scope: MEMBERSHIPS_SCOPE,
      });
      expect(() => requireCurrentScope(MEMBERSHIPS_SCOPE, 'Memberships')).not.toThrow();
    } finally {
      request.mockRestore();
      forgetAuthClient('main');
    }
  });

  it('replaces scopes and refresh tokens when an account is reauthorized', () => {
    useTemporaryConfig();
    writeAccountTokens('main', { access_token: 'first', refresh_token: 'previous', scope: MEMBERSHIPS_SCOPE });
    writeAccountTokens('main', { access_token: 'new' });
    expect(readAccountTokens('main')).toEqual({ access_token: 'new' });
  });

  it('rejects case variants before resolving cached credentials or changing storage', async () => {
    useTemporaryConfig();
    vi.stubEnv('GOOGLE_CLIENT_ID', 'test-id');
    vi.stubEnv('GOOGLE_CLIENT_SECRET', 'test-secret');
    writeAccountTokens('Brand-A', { access_token: 'first-channel' });
    try {
      const original = await getAuthClient('Brand-A');
      expect(() => writeAccountTokens('brand-a', { access_token: 'other-channel' })).toThrow(/differs only by case/);
      expect(() => removeAccount('brand-a')).toThrow(/differs only by case/);
      await expect(getAuthClient('brand-a')).rejects.toThrow(/differs only by case/);
      expect(await getAuthClient('Brand-A')).toBe(original);
      expect(readAccountTokens('Brand-A')?.access_token).toBe('first-channel');
      writeAccountTokens('Brand-A', { access_token: 'reauthorized' });
      expect((await getAuthClient('Brand-A')).credentials.access_token).toBe('reauthorized');
    } finally {
      forgetAuthClient('Brand-A');
    }
  });

  it('requires an explicit selection when multiple accounts exist', () => {
    useTemporaryConfig();
    writeAccountTokens('brand_a', { access_token: 'a' });
    writeAccountTokens('brand_b', { access_token: 'b' });
    expect(() => resolveAccount()).toThrow(/Multiple YouTube accounts/);
    setDefaultAccount('brand_b');
    expect(getDefaultAccount()).toBe('brand_b');
    expect(resolveAccount()).toBe('brand_b');
  });

  it('rejects path traversal and removes the selected account', () => {
    useTemporaryConfig();
    expect(() => writeAccountTokens('../outside', { access_token: 'bad' })).toThrow(/alias/);
    writeAccountTokens('brand_a', { access_token: 'a' });
    removeAccount('brand_a');
    expect(listAccountAliases()).toEqual([]);
  });
});
