import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';

const require = createRequire(import.meta.url);
const compiled = await build({
  entryPoints: ['src/hooks/useStudentSession.ts'], bundle: true, write: false, platform: 'node', format: 'esm',
  plugins: [{ name: 'session-test-api', setup(builder) {
    builder.onResolve({ filter: /^react$/ }, () => ({ path: pathToFileURL(require.resolve('react')).href, external: true }));
    builder.onLoad({ filter: /\/lib\/api\.ts$/ }, () => ({ contents: `
      export const createStudentSession = (...args) => globalThis.sessionTestLogin(...args);
      export const destroyStudentSession = (...args) => globalThis.sessionTestLogout(...args);
      export const normalizeScannedQr = (value) => value.trim();
    `, loader: 'js' }));
  } }],
});
const directory = await mkdtemp(join(tmpdir(), 'persistent-session-test-'));
const bundlePath = join(directory, 'session.mjs');
await writeFile(bundlePath, compiled.outputFiles[0].text);
const { useStudentSession } = await import(pathToFileURL(bundlePath).href).finally(() => rm(directory, { recursive: true }));
const token = 'a'.repeat(64);
const student = { full_name: 'Test Student', student_number: 'TEST-001', department: 'CCS', course: 'BSIT', year_level: '4th Year', academic_year: '2026–2027', role: 'student' };
let loginCalls = 0;
let logoutCalls = 0;
let rejectLogout = false;
let pendingLogout;
let loginResponse = { status: 'ok', session_token: token, student };
globalThis.sessionTestLogin = async () => { loginCalls++; return loginResponse; };
globalThis.sessionTestLogout = async () => { logoutCalls++; if (rejectLogout) throw new Error('Offline'); if (pendingLogout) return new Promise((resolve) => { pendingLogout.resolve = resolve; }); return { status: 'ok' }; };
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let current;
let dom;
let root;
function SessionHarness() { current = useStudentSession(); return React.createElement('div', null, current.isAuthenticated ? 'Signed in' : 'Signed out'); }
async function openBrowser(saved = []) {
  dom = new JSDOM('<div id="root"></div>', { url: 'https://attendease.test' });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.localStorage = dom.window.localStorage;
  globalThis.sessionStorage = dom.window.sessionStorage;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
  for (const [key, value] of saved) localStorage.setItem(key, value);
  root = createRoot(document.getElementById('root'));
  await act(async () => root.render(React.createElement(SessionHarness)));
}
async function closeBrowser() {
  const saved = Object.entries(localStorage);
  await act(async () => root.unmount());
  dom.window.close();
  root = null;
  return saved;
}

try {
  await openBrowser();
  assert.equal(current.isAuthenticated, false);
  await act(async () => current.login('TEST-001'));
  assert.equal(current.isAuthenticated, true);
  assert.equal(localStorage.getItem('attendease_student_token'), token);
  assert.equal(current.qrToken, 'TEST-001');
  await act(async () => {
    window.dispatchEvent(new window.Event('pagehide'));
    window.dispatchEvent(new window.Event('beforeunload'));
    window.dispatchEvent(new window.Event('blur'));
    document.dispatchEvent(new window.Event('visibilitychange'));
  });
  assert.equal(current.isAuthenticated, true, 'Hiding or closing the page does not sign out');
  assert.equal(logoutCalls, 0);

  const old = Date.now() - 10 * 365.25 * 24 * 60 * 60 * 1000;
  localStorage.setItem('attendease_session_created_at', String(old));
  localStorage.setItem('attendease_session_last_active', String(old));
  sessionStorage.setItem('temporary-attendance-cache', 'cleared on close');
  const saved = await closeBrowser();
  await openBrowser(saved);
  assert.equal(current.isAuthenticated, true, 'A new browser instance restores persistent sign-in');
  assert.equal(current.token, token);
  assert.equal(current.profile.full_name, student.full_name);
  assert.equal(current.qrToken, 'TEST-001');
  assert.equal(loginCalls, 1, 'Restoring does not rescan the QR or create a new server session');
  assert.equal(sessionStorage.getItem('temporary-attendance-cache'), null);
  await act(async () => window.dispatchEvent(new window.Event('focus')));
  assert.equal(current.isAuthenticated, true, 'Legacy age/activity markers do not force an automatic logout');

  Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
  loginResponse = { status: 'server_error', message: 'Offline' };
  await act(async () => current.login('TEST-001'));
  assert.equal(current.isAuthenticated, true, 'A network failure does not discard an existing sign-in');
  loginResponse = { status: 'ok', session_token: token, student };

  localStorage.clear();
  await act(async () => window.dispatchEvent(new window.StorageEvent('storage', { key: 'attendease_student_token', storageArea: localStorage })));
  assert.equal(current.isAuthenticated, false, 'Signing out in another tab updates this tab');
  assert.equal(current.isSessionExpired, false);
  await act(async () => current.login('TEST-001'));
  pendingLogout = {};
  let signingOut;
  await act(async () => { signingOut = current.logout(); });
  assert.equal(current.isAuthenticated, false, 'Manual sign-out clears the UI while remote revocation is pending');
  assert.equal(localStorage.getItem('attendease_student_token'), null);
  const duringRevoke = await closeBrowser();
  await openBrowser(duringRevoke);
  assert.equal(current.isAuthenticated, false, 'Closing immediately after tapping Sign Out does not restore the old sign-in');
  await act(async () => { pendingLogout.resolve({ status: 'ok' }); await signingOut; });
  pendingLogout = null;
  await act(async () => current.login('TEST-001'));
  rejectLogout = true;
  await act(async () => current.logout());
  assert.equal(current.isAuthenticated, false);
  assert.equal(localStorage.getItem('attendease_student_token'), null);
  assert.equal(logoutCalls, 2, 'Explicit sign-out attempts to revoke the server session');
  const afterLogout = await closeBrowser();
  await openBrowser(afterLogout);
  assert.equal(current.isAuthenticated, false, 'An explicit sign-out survives reopening, even after an offline revoke attempt');

  await act(async () => current.login('TEST-001'));
  await act(async () => current.forceExpire('Revoked by server'));
  assert.equal(current.isAuthenticated, false);
  assert.equal(current.isSessionExpired, true);
  const afterRevocation = await closeBrowser();
  const beforeRestore = loginCalls;
  await openBrowser(afterRevocation);
  assert.equal(current.isAuthenticated, false, 'Server revocation remains enforced after reopening');
  assert.equal(loginCalls, beforeRestore, 'A revoked session is never silently recreated from a saved QR credential');
  console.log('PASS: Persistent sign-in across browser restarts, no inactivity logout, offline retention, cross-tab sign-out, explicit logout, and server revocation.');
} finally {
  if (root) await act(async () => root.unmount());
  dom?.window.close();
}
