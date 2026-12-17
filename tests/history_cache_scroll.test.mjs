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

// Exercise the real component and cache with only the attendance API replaced.
const require = createRequire(import.meta.url);
const compiled = await build({
  entryPoints: ['src/components/attendance/AttendanceHistory.tsx'],
  bundle: true, write: false, platform: 'node', format: 'esm',
  plugins: [{
    name: 'history-test-boundaries',
    setup(builder) {
      builder.onResolve({ filter: /^(react|lucide-react)$/ }, ({ path }) => ({ path: pathToFileURL(require.resolve(path)).href, external: true }));
      builder.onLoad({ filter: /\/lib\/api\.ts$/ }, () => ({ contents: `
        export const getAttendanceHistory = (...args) => globalThis.historyTestRequest(...args);
        export const getSemesterPenaltySummary = async () => ({status: 'ok'});
      `, loader: 'js' }));
    },
  }],
});
const testDirectory = await mkdtemp(join(tmpdir(), 'history-cache-test-'));
const bundlePath = join(testDirectory, 'component.mjs');
await writeFile(bundlePath, compiled.outputFiles[0].text);
const { AttendanceHistory } = await import(pathToFileURL(bundlePath).href).finally(() => rm(testDirectory, { recursive: true }));
const dom = new JSDOM('<div id="root" class="app-main"></div>', { url: 'http://history.test' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.sessionStorage = dom.window.sessionStorage;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
// jsdom has no native dialog lifecycle; browser checks cover focus and Escape.
window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
window.HTMLDialogElement.prototype.close = function () {
  this.open = false;
  this.dispatchEvent(new window.Event('close'));
};

const observers = new Set();
globalThis.IntersectionObserver = class {
  constructor(callback) { this.callback = callback; }
  observe() { observers.add(this); }
  disconnect() { observers.delete(this); }
};
const requests = [];
globalThis.historyTestRequest = (token, limit, offset) => new Promise((resolve, reject) => {
  requests.push({ token, limit, offset, resolve, reject });
});
const root = createRoot(document.getElementById('root'));
const articles = () => [...document.querySelectorAll('.history-item-card')];
const skeletons = () => document.querySelectorAll('.skeleton-card').length;
const sample = (offset, count) => Array.from({ length: count }, (_, index) => ({
  session_id: `session-${offset + index}`, session_title: `Session ${offset + index}`,
  date: '2026-12-17', portal_status: 'Complete', time_in: '2026-12-17T08:00:00+08:00',
  time_out: '2026-12-17T12:00:00+08:00', main_session_name: 'Campus events',
  department: 'College of Computer Studies',
  created_by_name: index === 0 ? 'CCS Checker' : null,
  created_by_department: index === 0 ? 'CCS' : null,
  session_description: 'Event briefing.\nPlease bring your student ID.',
  start_time: '08:00:00', end_time: '12:00:00', session_status: 'Completed',
}));
const render = async (props = {}) => act(async () => {
  root.render(React.createElement(AttendanceHistory, { sessionToken: 'test-session', onSessionExpired: () => {}, ...props }));
});
const reopen = async (props = {}) => {
  await act(async () => root.render(null));
  await render(props);
};
const respond = async (records, total = 12) => act(async () => {
  requests.at(-1).resolve({ status: 'ok', records, total_count: total });
});
const scrollToEnd = async () => act(async () => {
  const observer = [...observers].at(-1);
  assert.ok(observer, 'A load-more observer is attached');
  // Repeated notifications must not issue overlapping requests.
  observer.callback([{ isIntersecting: true }]);
  observer.callback([{ isIntersecting: true }]);
});

try {
  await render();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].limit, 5, 'Five records is the default batch size');
  assert.equal(skeletons(), 5, 'An uncached first visit shows five skeleton cards');
  await respond(sample(0, 5));
  assert.equal(articles().length, 5);
  await act(async () => articles()[0].querySelector('.history-card-open').click());
  let dialog = document.querySelector('dialog');
  assert.ok(dialog.open, 'A card opens an event-details dialog');
  assert.equal(dialog.querySelector('h2').textContent, 'Session 0');
  for (const text of ['Created by', 'CCS Checker', 'Organizer department', 'Campus events', 'Please bring your student ID.', 'Scheduled start', 'Scheduled end', 'Completed', 'Time in', 'Time out']) {
    assert.ok(dialog.textContent.includes(text), `Event details include ${text}`);
  }
  assert.equal(requests.length, 1, 'Opening details uses the loaded record without another request');
  await act(async () => dialog.querySelector('[aria-label="Close event details"]').click());
  assert.equal(document.querySelector('dialog'), null);
  await act(async () => articles()[1].querySelector('.history-card-open').click());
  dialog = document.querySelector('dialog');
  assert.ok(!dialog.textContent.includes('CCS Checker'), 'A department does not invent a creator account');
  assert.equal([...dialog.querySelectorAll('dt')].find((label) => label.textContent === 'Created by').nextElementSibling.textContent, 'Not provided');
  await act(async () => dialog.querySelector('[aria-label="Close event details"]').click());

  await scrollToEnd();
  assert.equal(requests.length, 2, 'Duplicate intersections issue one request');
  assert.equal(requests[1].offset, 5);
  assert.equal(skeletons(), 5, 'Loading the next batch shows skeletons');
  assert.equal(articles().length, 5, 'Earlier records remain available while loading');
  await respond(sample(5, 5));
  assert.equal(articles().length, 10);

  await scrollToEnd();
  await act(async () => requests.at(-1).resolve({ status: 'server_error' }));
  assert.equal(articles().length, 10, 'A failed later batch does not erase loaded records');
  assert.ok(document.querySelector('.history-load-error'));
  assert.equal(observers.size, 0, 'Errors do not trigger an automatic retry loop');
  await act(async () => document.querySelector('.history-load-more').click());
  await respond(sample(10, 2));
  assert.equal(articles().length, 12);
  assert.equal(document.querySelector('.history-load-more'), null, 'Loading stops after the last record');

  const requestCount = requests.length;
  await render();
  assert.equal(requests.length, requestCount, 'A new parent callback does not reset or refetch history');
  assert.equal(articles().length, 12);
  await reopen();
  assert.equal(skeletons(), 0, 'Returning to cached History has no loading flash');
  assert.equal(articles().length, 5);
  assert.equal(requests.length, requestCount);
  assert.ok(!document.body.textContent.includes('Showing saved records'), 'The saved-records notice is removed');
  await act(async () => articles()[0].querySelector('.history-card-open').click());
  dialog = document.querySelector('dialog');
  assert.ok(dialog.textContent.includes('Please bring your student ID.'), 'Details survive cache serialization');
  assert.ok(dialog.textContent.includes('CCS Checker'), 'The creator account name survives cache serialization');
  assert.ok(dialog.textContent.includes('Organizer department'), 'The creator department survives cache serialization');
  await act(async () => dialog.click());
  assert.equal(document.querySelector('dialog'), null, 'Clicking the dialog backdrop closes the details');
  await scrollToEnd();
  await scrollToEnd();
  assert.equal(articles().length, 12, 'Cached batches restore all earlier records');
  assert.equal(requests.length, requestCount, 'Revisiting fresh batches makes no network requests');
  assert.equal(articles()[0].querySelector('h3').textContent, 'Session 0');

  sessionStorage.setItem('attendease_offline_today', 'keep-today-cache');
  await act(async () => document.querySelector('[aria-label="Refresh history"]').click());
  assert.equal(articles().length, 12, 'Refreshing keeps existing records on screen');
  await respond(sample(20, 5), 13);
  assert.equal(articles().length, 5);
  assert.equal(sessionStorage.getItem('attendease_offline_history_p_2_5'), null, 'A fresh first page invalidates shifted later batches');
  assert.equal(sessionStorage.getItem('attendease_offline_today'), 'keep-today-cache');

  const key = 'attendease_offline_history_p_1_5';
  const cached = JSON.parse(sessionStorage.getItem(key));
  cached.fetchedAt = Date.now() - 6 * 60 * 1000;
  sessionStorage.setItem(key, JSON.stringify(cached));
  await reopen();
  assert.equal(articles().length, 5, 'Stale cached records display during revalidation');
  assert.equal(skeletons(), 0);
  await act(async () => requests.at(-1).resolve({ status: 'server_error' }));
  assert.equal(articles().length, 5, 'Stale records survive an unsuccessful revalidation');

  const beforeOffline = requests.length;
  await reopen({ isOffline: true });
  assert.equal(articles().length, 5);
  await scrollToEnd();
  assert.equal(requests.length, beforeOffline, 'Offline visits make no API requests');
  assert.equal(articles().length, 5, 'An uncached offline batch preserves earlier records');
  assert.ok(document.querySelector('.history-load-more').disabled);
  assert.ok(document.body.textContent.includes('Connect to the internet to load more records.'));

  sessionStorage.clear();
  await reopen();
  const abandoned = requests.at(-1);
  await render({ sessionToken: 'new-session' });
  const current = requests.at(-1);
  await act(async () => abandoned.resolve({ status: 'ok', records: sample(50, 5), total_count: 5 }));
  assert.equal(articles().length, 0, 'Late responses from an earlier session are discarded');
  assert.equal(skeletons(), 5, 'The current session retains its own loading state');
  await act(async () => current.resolve({ status: 'ok', records: sample(100, 5), total_count: 5 }));
  assert.equal(articles()[0].querySelector('h3').textContent, 'Session 100');

  assert.equal(document.querySelector('select'), null, 'The batch-size selector is removed');
  sessionStorage.clear();
  await reopen({ sessionToken: 'new-session' });
  assert.equal(requests.at(-1).limit, 5, 'Reopening uses the five-record default');
  await respond([], 0);
  const beforeEmptyReopen = requests.length;
  await reopen({ sessionToken: 'new-session' });
  assert.equal(requests.length, beforeEmptyReopen, 'Empty results are also cached');
  assert.ok(document.body.textContent.includes('No past sessions yet'));
  assert.equal(skeletons(), 0);

  sessionStorage.clear();
  await reopen();
  await act(async () => requests.at(-1).reject(new Error('Connection lost')));
  assert.equal(skeletons(), 0, 'A rejected request clears the loading state');
  assert.ok(document.querySelector('.attendance-error-card'));

  console.log('PASS: History event details, cache, five-record batches, skeletons, scrolling, retries, offline use, refresh invalidation, and stale-response isolation.');
} finally {
  await act(async () => root.unmount());
  dom.window.close();
}
