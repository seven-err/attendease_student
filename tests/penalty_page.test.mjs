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
  stdin: { contents: 'export { PenaltyPage, derivePenaltyFromRecord } from "./src/components/penalty/PenaltyPage"; export { App } from "./src/App";', resolveDir: process.cwd(), loader: 'ts' },
  bundle: true, write: false, platform: 'node', format: 'esm', jsx: 'automatic',
  define: { 'import.meta.env.VITE_VAPID_PUBLIC_KEY': '""' },
  plugins: [{
    name: 'penalty-test-api',
    setup(builder) {
      builder.onResolve({ filter: /^(react(?:\/jsx-runtime)?|react-dom|react-qr-code|lucide-react)$/ }, ({ path }) => ({ path: pathToFileURL(require.resolve(path)).href, external: true }));
      builder.onLoad({ filter: /\/hooks\/useStudentSession\.ts$/ }, () => ({ contents: `
        const session = {token: 'test-session', qrToken: null, profile: null,
          isAuthenticated: true, isLoading: false, isSessionExpired: false,
          login: async () => ({}), logout: async () => {}, forceExpire: () => {}, clearExpiredFlag: () => {}};
        export const useStudentSession = () => session;
      `, loader: 'js' }));
      builder.onLoad({ filter: /\/hooks\/useNetworkState\.ts$/ }, () => ({ contents: 'export const useNetworkState = () => ({isOnline: true, isOffline: false, isReconnecting: false});', loader: 'js' }));
      builder.onLoad({ filter: /\/components\/(auth|issues|install)\/.+\.tsx$/ }, ({ path }) => ({ contents: `export const ${path.split('/').at(-1).replace('.tsx', '')} = () => null;`, loader: 'js' }));
      builder.onLoad({ filter: /\/lib\/api\.ts$/ }, () => ({ contents: `
        export const getAttendanceHistory = (...args) => globalThis.penaltyTestRequest('history', ...args);
        export const getSemesterPenaltySummary = (...args) => globalThis.penaltyTestRequest('summary', ...args);
        export const getTodayAttendance = async () => ({status: 'ok', records: []});
      `, loader: 'js' }));
    },
  }],
});
const directory = await mkdtemp(join(tmpdir(), 'penalty-page-test-'));
const bundlePath = join(directory, 'component.mjs');
await writeFile(bundlePath, compiled.outputFiles[0].text);
const { PenaltyPage, derivePenaltyFromRecord, App } = await import(pathToFileURL(bundlePath).href).finally(() => rm(directory, { recursive: true }));
const dom = new JSDOM('<div id="root"></div>', { url: 'http://penalties.test' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.sessionStorage = dom.window.sessionStorage;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const requests = [];
globalThis.penaltyTestRequest = (kind, ...args) => new Promise((resolve) => requests.push({ kind, args, resolve }));
const root = createRoot(document.getElementById('root'));
const summary = {
  total_penalty_php: 70, absent_count: 1, late_count: 1, recorded_sessions_count: 10,
  total_sessions_count: 12, semester_label: '1st Semester', academic_year: '2026–2027',
  period_start: '2026-08-01', period_end: '2026-12-31',
};
const absence = { session_id: 'absence', session_title: 'Department assembly', date: '2026-12-10', session_status: 'Closed', portal_status: 'Absent', raw_status: 'Absent', penalty_php: 70 };
const waivedLate = { session_id: 'waived', session_title: 'Waived late charge', date: '2026-12-11', session_status: 'Closed', raw_status: 'Late', time_in: '2026-12-11T08:05:00+08:00', time_out: '2026-12-11T12:00:00+08:00', penalty_php: 0 };
const excused = { ...waivedLate, session_id: 'excused', session_title: 'Excused attendance', raw_status: 'Late (Excused)' };
const missingOut = { session_id: 'missing', session_title: 'Missing time out', date: '2026-12-12', session_status: 'Closed', time_in: '2026-12-12T08:00:00+08:00', penalty_php: 0 };
const records = [absence, waivedLate, excused, missingOut, { ...absence, session_id: 'older', session_title: 'Previous semester event', date: '2026-07-01' }];
const render = async (props = {}) => act(async () => root.render(React.createElement(PenaltyPage, { sessionToken: 'test-session', onSessionExpired: () => {}, ...props })));
const reopen = async (props = {}) => { await act(async () => root.render(null)); await render(props); };
const respond = async (value) => act(async () => requests.at(-1).resolve(value));
const money = () => document.querySelector('.penalty-total-value')?.textContent;
const rows = () => [...document.querySelectorAll('.penalty-details-list .penalty-detail-item')];

try {
  assert.equal(derivePenaltyFromRecord(waivedLate).penalty_php, 0, 'An explicit zero charge stays zero');
  assert.equal(derivePenaltyFromRecord(excused), null, 'Excused lates are excluded');
  assert.equal(derivePenaltyFromRecord({ session_id: 'open', session_title: 'Open event', session_status: 'Open' }), null, 'An open session with no scan is not labeled absent');
  assert.equal(derivePenaltyFromRecord(missingOut).reason, 'No Time Out');
  assert.equal(derivePenaltyFromRecord(absence).penalty_php, 70, 'A custom backend amount is preserved');

  await render();
  assert.ok(document.querySelector('[aria-label="Loading your penalty summary"]'));
  assert.equal(requests.at(-1).kind, 'summary');
  await respond({ status: 'ok', summary });
  assert.equal(requests.at(-1).kind, 'history');
  await respond({ status: 'ok', records, total_count: records.length });
  assert.equal(money(), '₱70');
  assert.equal(rows().length, 3, 'Details exclude excused entries and other semesters');
  assert.ok(!document.body.textContent.includes('Previous semester event'));
  assert.ok(!document.body.textContent.includes('Excused attendance'));
  assert.equal(rows().find((row) => row.textContent.includes('Waived late charge')).querySelector('.penalty-detail-amount').textContent, '₱0');
  const count = requests.length;
  await render();
  assert.equal(requests.length, count, 'Parent callback changes do not reload the page');

  await reopen({ isOffline: true });
  assert.equal(requests.length, count, 'Cached penalties are available offline without requests');
  assert.equal(money(), '₱70');
  assert.equal(rows().length, 3);
  sessionStorage.clear();
  await reopen({ isOffline: true });
  assert.ok(document.body.textContent.includes('Penalty records unavailable offline'));
  assert.equal(money(), undefined, 'An unavailable offline summary does not display a false zero');

  await reopen();
  await respond({ status: 'server_error' });
  await respond({ status: 'server_error' });
  assert.ok(document.querySelector('[role="alert"]'));
  assert.equal(money(), undefined, 'A failed load does not display a false all-clear balance');

  await reopen();
  await respond({ status: 'ok', summary });
  await respond({ status: 'server_error' });
  assert.equal(money(), '₱70');
  assert.ok(document.body.textContent.includes('itemized breakdown couldn\'t be loaded'));
  assert.ok(!document.body.textContent.includes('No penalties recorded'));

  sessionStorage.clear();
  await reopen();
  await respond({ status: 'ok', summary: { ...summary, total_penalty_php: 0 } });
  await respond({ status: 'ok', records: [], total_count: 0 });
  assert.equal(money(), '₱0');
  assert.ok(document.body.textContent.includes('No penalties recorded'));

  sessionStorage.clear();
  await reopen();
  await respond({ status: 'server_error' });
  await respond({ status: 'ok', records: [absence], total_count: 1 });
  assert.equal(money(), '₱70');
  assert.ok(document.body.textContent.includes('Loaded attendance records'), 'Fallback totals are labeled as loaded records');

  sessionStorage.clear();
  await reopen();
  await respond({ status: 'ok', summary: { ...summary, total_penalty_php: 3500 } });
  await respond({ status: 'ok', records: Array.from({ length: 50 }, (_, index) => ({ ...absence, session_id: `partial-${index}` })), total_count: 100 });
  await respond({ status: 'server_error' });
  assert.equal(rows().length, 50);
  assert.ok(document.querySelector('.penalty-partial-notice'), 'A partial history load is disclosed');
  assert.equal(sessionStorage.getItem('attendease_offline_penalty_details'), null, 'A partial load is not cached as a complete breakdown');

  sessionStorage.clear();
  await reopen();
  const abandoned = requests.at(-1);
  await render({ sessionToken: 'another-session' });
  const current = requests.at(-1);
  const beforeOldResponse = requests.length;
  await act(async () => abandoned.resolve({ status: 'ok', summary }));
  assert.equal(requests.length, beforeOldResponse, 'An earlier account response does not start a history request');
  assert.equal(money(), undefined);
  await act(async () => current.resolve({ status: 'ok', summary }));
  await respond({ status: 'ok', records: [absence], total_count: 1 });
  assert.equal(money(), '₱70');

  sessionStorage.clear();
  await act(async () => root.render(React.createElement(App)));
  assert.equal(document.getElementById('nav-tab-penalties'), null, 'The Penalties tab is removed');
  assert.equal(document.querySelector('.penalty-page-container'), null, 'The dashboard does not mount a Penalties page');

  console.log('PASS: Penalties page removal, totals, zero charges, excused lates, semester filtering, offline cache, loading/error states, and fallback.');
} finally {
  await act(async () => root.unmount());
  dom.window.close();
}
