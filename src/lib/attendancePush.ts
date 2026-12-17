import { supabase } from './supabase';
import { getSessionToken } from './storage';

export function requiresHomeScreen(): boolean {
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  return isIOS && !(navigator as Navigator & { standalone?: boolean }).standalone && !window.matchMedia?.('(display-mode: standalone)').matches;
}

export function supportsAttendancePush(): boolean {
  return window.isSecureContext && 'Notification' in window && 'serviceWorker' in navigator && 'PushManager' in window;
}

export function decodePushKey(value: string): Uint8Array<ArrayBuffer> {
  const raw = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = Uint8Array.from(raw, (character) => character.charCodeAt(0));
  if (bytes.length !== 65 || bytes[0] !== 4) throw new Error('Notifications are not configured correctly.');
  return bytes;
}

async function workerRegistration(): Promise<ServiceWorkerRegistration> {
  await navigator.serviceWorker.register('/sw.js');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      navigator.serviceWorker.ready,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Notifications could not start. Please reload and try again.')), 15000); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function saveSubscription(token: string, subscription: PushSubscription): Promise<void> {
  if (getSessionToken() !== token) throw new Error('Sign in again to enable notifications.');
  const { data, error } = await supabase.rpc('student_portal_subscribe_push', {
    p_session_token: token, p_subscription: subscription.toJSON(),
  });
  if (getSessionToken() !== token) {
    await subscription.unsubscribe();
    throw new Error('Sign in again to enable notifications.');
  }
  if (error || data?.status !== 'ok') throw new Error(data?.status === 'session_expired' ? 'Sign in again to enable notifications.' : 'Could not connect notifications. Please try again later.');
}

function matchesKey(subscription: PushSubscription, key: Uint8Array): boolean {
  const current = subscription.options.applicationServerKey;
  return Boolean(current && new Uint8Array(current).length === key.length && new Uint8Array(current).every((byte, index) => byte === key[index]));
}

export async function restoreAttendancePush(token: string, publicKey: string): Promise<boolean> {
  if (!supportsAttendancePush() || Notification.permission !== 'granted') return false;
  const registration = await navigator.serviceWorker.getRegistration('/');
  const subscription = await registration?.pushManager.getSubscription();
  if (!subscription || !matchesKey(subscription, decodePushKey(publicKey))) return false;
  await saveSubscription(token, subscription);
  return true;
}

export async function enableAttendancePush(token: string, publicKey: string): Promise<void> {
  const key = decodePushKey(publicKey);
  // Request permission directly from the button gesture, before asynchronous setup.
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') throw new Error('Allow notifications in your browser settings to receive attendance confirmations.');
  const registration = await workerRegistration();
  let subscription = await registration.pushManager.getSubscription();
  if (subscription && !matchesKey(subscription, key)) {
    await subscription.unsubscribe();
    subscription = null;
  }
  const existing = subscription;
  subscription ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  try {
    await saveSubscription(token, subscription);
  } catch (error) {
    if (!existing) await subscription.unsubscribe().catch(() => false);
    throw error;
  }
}

export async function disableAttendancePush(token: string): Promise<void> {
  const registration = await navigator.serviceWorker.getRegistration('/');
  const subscription = await registration?.pushManager.getSubscription();
  if (!subscription) return;
  if (!await subscription.unsubscribe()) throw new Error('Could not turn off notifications. Please try again.');
  // Unsubscribing locally stops delivery even if this cleanup request is offline.
  try { await supabase.rpc('student_portal_unsubscribe_push', { p_session_token: token, p_endpoint: subscription.endpoint }); } catch { /* The browser subscription is already disabled. */ }
}
