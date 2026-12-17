import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { createECDH } from 'node:crypto';
import { mkdtemp, writeFile, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import vm from 'node:vm';

const directory = await mkdtemp(join(tmpdir(), 'attendease-push-test-'));
const encoder = createECDH('prime256v1');
const publicKey = encoder.generateKeys().toString('base64url');
const keyBuffer = Buffer.from(publicKey, 'base64url');
const endpoint = 'https://fcm.googleapis.com/fcm/send/test-device';
const env = { ATTENDANCE_PUSH_WEBHOOK_SECRET: 'test-secret-'.repeat(5), SUPABASE_URL: 'https://project.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'test-service-key', VAPID_PUBLIC_KEY: publicKey, VAPID_PRIVATE_KEY: 'test-private-key', VAPID_SUBJECT: 'mailto:ops@school.invalid' };
let handler;
globalThis.Deno = { env: { get: (name) => env[name] }, serve: (callback) => { handler = callback; } };
const compiled = await build({
  stdin: { contents: 'export * from "./src/lib/attendancePush"; export * from "./supabase/functions/attendance-push/validation"; import "./supabase/functions/attendance-push/index";', resolveDir: process.cwd(), loader: 'ts' },
  bundle: true, write: false, platform: 'node', format: 'esm',
  plugins: [{ name: 'push-test-boundaries', setup(builder) {
    builder.onLoad({ filter: /\/lib\/supabase\.ts$/ }, () => ({ contents: 'export const supabase = {rpc: (...args) => globalThis.pushRpc(...args)};', loader: 'js' }));
    builder.onLoad({ filter: /\/lib\/storage\.ts$/ }, () => ({ contents: 'export const getSessionToken = () => globalThis.currentPushSession;', loader: 'js' }));
    builder.onResolve({ filter: /^npm:/ }, ({ path }) => ({ path, namespace: 'mock-npm' }));
    builder.onLoad({ filter: /.*/, namespace: 'mock-npm' }, ({ path }) => ({ contents: path.includes('web-push')
      ? 'export default {setVapidDetails() {}, sendNotification: (...args) => globalThis.pushSend(...args)};'
      : 'export const createClient = () => globalThis.pushDatabase;', loader: 'js' }));
  } }],
});
const bundlePath = join(directory, 'push.mjs');
await writeFile(bundlePath, compiled.outputFiles[0].text);
const push = await import(pathToFileURL(bundlePath).href);

try {
  for (const url of [endpoint, 'https://updates.push.services.mozilla.com/wpush/v2/id', 'https://web.push.apple.com/id', 'https://wns2.notify.windows.com/id']) assert.ok(push.isBrowserPushEndpoint(url));
  for (const url of ['http://fcm.googleapis.com/id', 'https://evil.test/id', 'https://fcm.googleapis.com.evil.test/id', 'https://fcm.googleapis.com@evil.test/id', 'https://127.0.0.1/private', 'https://fcm.googleapis.com:444/id']) assert.ok(!push.isBrowserPushEndpoint(url), `Reject unsafe endpoint ${url}`);
  assert.equal(push.parseAttendancePush({ log_id: 'id', kind: 'unknown', occurred_at: '2026-12-17' }), null);
  assert.equal(push.parseAttendancePush({ log_id: "id';drop table", kind: 'time_in', occurred_at: '2026-12-17' }), null);

  let subscription = null;
  let permission = 'granted';
  let permissionRequests = 0;
  let unsubscribed = 0;
  let rpcFailure = false;
  const rpcCalls = [];
  const makeSubscription = () => ({ endpoint, options: { applicationServerKey: keyBuffer },
    toJSON: () => ({ endpoint, keys: { p256dh: publicKey, auth: 'A'.repeat(22) } }),
    unsubscribe: async () => { unsubscribed++; subscription = null; return true; },
  });
  const registration = { pushManager: { getSubscription: async () => subscription, subscribe: async () => (subscription = makeSubscription()) } };
  const notification = { permission: 'default', requestPermission: async () => { permissionRequests++; return permission; } };
  globalThis.Notification = notification;
  globalThis.window = { isSecureContext: true, Notification: notification, PushManager: function () {}, matchMedia: () => ({ matches: false }) };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
    userAgent: 'Android Chrome', platform: 'Linux', maxTouchPoints: 1,
    serviceWorker: { register: async () => registration, ready: Promise.resolve(registration), getRegistration: async () => registration },
  } });
  globalThis.pushRpc = async (...args) => {
    rpcCalls.push(args);
    if (rpcFailure) throw new Error('Offline');
    return { data: { status: 'ok' }, error: null };
  };
  assert.ok(push.supportsAttendancePush());
  assert.equal(await push.restoreAttendancePush('session-a', publicKey), false);
  assert.equal(permissionRequests, 0, 'Mounting does not ask for permission');
  globalThis.currentPushSession = 'session-a';
  const enabling = push.enableAttendancePush('session-a', publicKey);
  assert.equal(permissionRequests, 1, 'Permission is requested immediately from the user gesture');
  await enabling;
  assert.equal(rpcCalls.at(-1)[1].p_session_token, 'session-a');
  notification.permission = 'granted';
  globalThis.currentPushSession = 'session-b';
  assert.equal(await push.restoreAttendancePush('session-b', publicKey), true);
  assert.equal(rpcCalls.at(-1)[1].p_session_token, 'session-b', 'The browser rebinds to the currently signed-in session');
  rpcFailure = true;
  await push.disableAttendancePush('session-b');
  assert.equal(subscription, null, 'Turning off notifications still works when server cleanup is offline');
  const beforeRollback = unsubscribed;
  globalThis.currentPushSession = 'session-a';
  await assert.rejects(push.enableAttendancePush('session-a', publicKey));
  assert.equal(unsubscribed, beforeRollback + 1, 'A failed new registration rolls back the browser subscription');
  rpcFailure = false;
  permission = 'denied';
  await assert.rejects(push.enableAttendancePush('session-a', publicKey), /Allow notifications/);
  assert.equal(subscription, null);
  navigator.userAgent = 'iPhone';
  assert.equal(push.requiresHomeScreen(), true);
  navigator.standalone = true;
  assert.equal(push.requiresHomeScreen(), false);
  assert.throws(() => push.decodePushKey('invalid'));

  let record = { person_id: 'student-a', student_id: 'student-a', session_id: 'event-a', scanned_at: '2026-12-17T00:00:00Z', time_out_at: null };
  let recipients = [{ subscription_id: 'device-a', subscription: { endpoint, keys: { p256dh: publicKey, auth: 'A'.repeat(22) } } }];
  let sent = [];
  let sendFailure = null;
  let lookedUpPerson;
  const deleted = [];
  globalThis.pushDatabase = {
    from: (table) => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: table === 'attendance_logs' ? record : { title: 'Department assembly' }, error: null }) }) }),
      delete: () => ({ eq: async (_, id) => { deleted.push(id); return { error: null }; } }),
    }),
    rpc: async (_, args) => { lookedUpPerson = args.p_person_id; return { data: recipients, error: null }; },
  };
  globalThis.pushSend = async (target, payload) => { if (sendFailure) throw sendFailure; sent.push({ target, payload: JSON.parse(payload) }); };
  const event = { log_id: 'log-1', kind: 'time_in', occurred_at: '2026-12-17T08:00:00+08:00', person_id: 'attacker-supplied-person' };
  const send = (body = event, secret = env.ATTENDANCE_PUSH_WEBHOOK_SECRET) => handler(new Request('https://function.test', { method: 'POST', headers: { 'x-attendease-push-secret': secret }, body: JSON.stringify(body) }));
  assert.equal((await send(event, 'wrong')).status, 401);
  assert.equal(sent.length, 0);
  assert.equal((await send({ ...event, kind: 'unknown' })).status, 400);
  assert.equal((await send()).status, 200);
  assert.equal(lookedUpPerson, 'student-a', 'Recipients come from the saved attendance, never caller input');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].payload.kind, 'time_in');
  assert.equal(sent[0].payload.event_title, 'Department assembly');
  sent = [];
  assert.equal((await send({ ...event, occurred_at: '2026-12-18T08:00:00+08:00' })).status, 200);
  assert.equal(sent.length, 0, 'Outdated or fabricated scan timestamps do not send confirmations');
  recipients = [{ subscription_id: 'bad-device', subscription: { endpoint: 'https://evil.test/ssrf' } }];
  assert.equal((await send()).status, 502);
  assert.equal(sent.length, 0);
  recipients = [{ subscription_id: 'expired-device', subscription: { endpoint, keys: {} } }];
  sendFailure = { statusCode: 410 };
  assert.equal((await send()).status, 200);
  assert.deepEqual(deleted, ['expired-device']);
  sendFailure = null;
  recipients = [];
  assert.equal((await send()).status, 200);
  assert.equal(sent.length, 0, 'No live subscriptions means no push is sent');

  const listeners = new Map();
  const shown = [];
  const opened = [];
  const messages = [];
  const clients = [];
  const worker = { location: { origin: 'https://attendease.test' }, addEventListener: (kind, callback) => listeners.set(kind, callback),
    registration: { showNotification: async (...args) => shown.push(args) },
    clients: { matchAll: async () => clients, openWindow: async (url) => opened.push(url) },
  };
  vm.runInNewContext(await readFile('public/attendance-push.js', 'utf8'), { self: worker, URL });
  const dispatch = async (kind, value) => {
    let pending;
    listeners.get(kind)({ ...value, waitUntil: (promise) => { pending = promise; } });
    await pending;
  };
  await dispatch('push', { data: { json: () => ({ kind: 'time_in', event_title: 'Department assembly', tag: 'test-tag' }) } });
  assert.equal(shown.at(-1)[0], 'Time in recorded successfully', 'A closed site receives a visible service-worker notification');
  await dispatch('push', { data: { json: () => ({ kind: 'time_out' }) } });
  assert.equal(shown.at(-1)[0], 'Time out recorded successfully');
  await dispatch('push', { data: { json: () => { throw new Error('Invalid JSON'); } } });
  assert.equal(shown.at(-1)[0], 'Attendance updated');
  await dispatch('notificationclick', { notification: { close() {}, data: { url: 'https://evil.test' } } });
  assert.equal(opened.at(-1), '/', 'Notification links stay inside AttendEase');
  clients.push({ url: 'https://attendease.test/', postMessage: (message) => messages.push(message), focus: async () => {} });
  await dispatch('push', { data: { json: () => ({ kind: 'time_in' }) } });
  assert.equal(messages.at(-1).type, 'ATTENDANCE_RECORDED', 'Open pages are told to refresh after a push');

  const script = resolve('scripts/create-push-secrets.mjs');
  const output = execFileSync(process.execPath, [script, 'mailto:ops@school.invalid'], { cwd: directory, encoding: 'utf8' });
  const privateEnv = await readFile(join(directory, '.push-secrets/edge.env'), 'utf8');
  const secretLine = privateEnv.split('\n').find((line) => line.startsWith('VAPID_PRIVATE_KEY='));
  assert.ok(secretLine);
  assert.ok(!output.includes(secretLine.split('=')[1]), 'Private keys are never printed');
  assert.equal((await stat(join(directory, '.push-secrets/edge.env'))).mode & 0o777, 0o600);
  assert.throws(() => execFileSync(process.execPath, [script, 'mailto:ops@school.invalid'], { cwd: directory, stdio: 'pipe' }), 'Existing keys cannot be overwritten accidentally');
  console.log('PASS: Push permission, subscription ownership/rollback, provider validation, sender authentication, saved-row recipients, expired-device cleanup, service-worker delivery/clicks, and private-key handling.');
} finally {
  await rm(directory, { recursive: true, force: true });
}
