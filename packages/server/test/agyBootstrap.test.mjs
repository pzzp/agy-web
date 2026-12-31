import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import {
  extractOAuthUrlFromOutput,
  getAgyPlatformKey,
  getDefaultAgyInstallPath,
  parseAgyLoginStatusOutput,
} from '../dist/agyBootstrap.js';
import { findInstalledAgyBinary } from '../dist/agyWebConfig.js';

test('getAgyPlatformKey maps supported OS and architectures', () => {
  assert.equal(getAgyPlatformKey('linux', 'x64'), 'linux_amd64');
  assert.equal(getAgyPlatformKey('linux', 'arm64'), 'linux_arm64');
  assert.equal(getAgyPlatformKey('win32', 'x64'), 'windows_amd64');
  assert.equal(getAgyPlatformKey('win32', 'arm64'), 'windows_arm64');
  assert.equal(getAgyPlatformKey('darwin', 'arm64'), 'darwin_arm64');
  assert.equal(getAgyPlatformKey('freebsd', 'x64'), null);
  assert.equal(getAgyPlatformKey('linux', 'ia32'), null);
});

test('getDefaultAgyInstallPath returns platform-appropriate install target', () => {
  const winPath = getDefaultAgyInstallPath('win32', {
    LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local',
  });
  assert.equal(winPath, join('C:\\Users\\Alice\\AppData\\Local', 'agy', 'bin', 'agy.exe'));

  const linuxPath = getDefaultAgyInstallPath('linux', {});
  assert.ok(linuxPath.endsWith(join('.local', 'bin', 'agy')));
});

test('parseAgyLoginStatusOutput parses signed-in and signed-out states', () => {
  const signedIn = parseAgyLoginStatusOutput('Signed in as alice@example.com (Google OAuth).\n');
  assert.deepEqual(signedIn, {
    authenticated: true,
    account: 'alice@example.com',
    method: 'Google OAuth',
    raw: 'Signed in as alice@example.com (Google OAuth).',
  });

  const signedOut = parseAgyLoginStatusOutput('', 'Not signed in. Run "agy login" to sign in.\n');
  assert.equal(signedOut.authenticated, false);
  assert.equal(signedOut.account, undefined);
});

test('extractOAuthUrlFromOutput extracts Google OAuth authorization URL cleanly', () => {
  const sample = [
    'Open this URL in your browser to sign in:',
    '',
    'https://accounts.google.com/o/oauth2/auth?client_id=123&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=abc.',
    '',
    'Paste the authorization code or callback URL here:',
  ].join('\n');
  assert.equal(
    extractOAuthUrlFromOutput(sample),
    'https://accounts.google.com/o/oauth2/auth?client_id=123&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=abc',
  );
  assert.equal(extractOAuthUrlFromOutput('no url here'), null);
});

test('findInstalledAgyBinary returns null for explicit non-existent binary path', () => {
  assert.equal(findInstalledAgyBinary('/nonexistent/path/to/agy-missing-bin'), null);
});
