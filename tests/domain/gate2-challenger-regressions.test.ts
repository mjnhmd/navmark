import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readInstallation } from '../../src/domain/installation.js';

describe('Gate 2 Challenger Regressions: installation.ts symlink rebasing', () => {
  let rootTmp = '';
  let prevNavHome: string | undefined;

  beforeEach(() => {
    prevNavHome = process.env.NAVMARK_HOME;
    rootTmp = mkdtempSync(join(tmpdir(), 'navmark-g2-install-'));
  });

  afterEach(() => {
    if (prevNavHome === undefined) delete process.env.NAVMARK_HOME;
    else process.env.NAVMARK_HOME = prevNavHome;
    if (rootTmp) rmSync(rootTmp, { recursive: true, force: true });
  });

  it('rebases realpath-canonicalized ~/.navmark paths onto NAVMARK_HOME when userHome traverses a symlink', () => {
    const realUserHome = join(rootTmp, 'real-user-home');
    const symUserHome = join(rootTmp, 'sym-user-home');
    const isoNavHome = join(rootTmp, 'iso-nav-home');
    mkdirSync(realUserHome, { recursive: true });
    mkdirSync(isoNavHome, { recursive: true });
    symlinkSync(realUserHome, symUserHome);

    const realDefaultNav = join(realpathSync(symUserHome), '.navmark');
    process.env.NAVMARK_HOME = isoNavHome;

    writeFileSync(
      join(isoNavHome, 'config.json'),
      JSON.stringify({
        version: 1,
        dataDir: join(realDefaultNav, 'data'),
        dbPath: join(realDefaultNav, 'data', 'navmark.db'),
        historyDbPath: join(realDefaultNav, 'data', 'history.db'),
        exportDir: join(realDefaultNav, 'exports'),
        server: {
          host: '127.0.0.1',
          port: 4790,
          authTokenFile: join(realDefaultNav, 'auth.token'),
        },
      }),
      'utf8',
    );

    const view = readInstallation(symUserHome);
    expect(view.initialized).toBe(true);
    expect(view.config?.dataDir).toBe(join(resolve(isoNavHome), 'data'));
    expect(view.config?.dbPath).toBe(join(resolve(isoNavHome), 'data', 'navmark.db'));
    expect(view.config?.historyDbPath).toBe(join(resolve(isoNavHome), 'data', 'history.db'));
    expect(view.config?.exportDir).toBe(join(resolve(isoNavHome), 'exports'));
    expect(view.config?.server.authTokenFile).toBe(join(resolve(isoNavHome), 'auth.token'));
  });
});
