import { createClient } from 'npm:@supabase/supabase-js@2.112.3';
import webpush from 'npm:web-push@3.6.7';
import { timingSafeEqual } from 'node:crypto';
import { isBrowserPushEndpoint, matchesRecordedAttendance, parseAttendancePush } from './validation.ts';

Deno.serve(async (request: Request) => {
  if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
  const secret = Deno.env.get('ATTENDANCE_PUSH_WEBHOOK_SECRET');
  const url = Deno.env.get('SUPABASE_URL');
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  const publicKey = Deno.env.get('VAPID_PUBLIC_KEY');
  const privateKey = Deno.env.get('VAPID_PRIVATE_KEY');
  const subject = Deno.env.get('VAPID_SUBJECT');
  if (!secret || secret.length < 32 || !url || !serviceKey || !publicKey || !privateKey || !subject) return new Response('Notifications not configured', { status: 503 });
  const provided = new TextEncoder().encode(request.headers.get('x-attendease-push-secret') || '');
  const expected = new TextEncoder().encode(secret);
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return new Response('Unauthorized', { status: 401 });

  try {
    const text = await request.text();
    if (text.length > 4096) return new Response('Invalid request', { status: 400 });
    const event = parseAttendancePush(JSON.parse(text));
    if (!event) return new Response('Invalid attendance event', { status: 400 });
    const client = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
    // Resolve recipients from the saved row, never from a caller-supplied person ID.
    const { data: record, error: recordError } = await client.from('attendance_logs')
      .select('person_id,student_id,session_id,scanned_at,time_out_at').eq('id', event.log_id).maybeSingle();
    if (recordError) return new Response('Could not load attendance', { status: 500 });
    if (!record || !matchesRecordedAttendance(event, record)) return Response.json({ sent: 0 });
    const personId = record.person_id || record.student_id;
    if (!personId) return Response.json({ sent: 0 });
    const { data: recipients, error } = await client.rpc('internal_attendance_push_recipients', { p_person_id: personId });
    if (error) return new Response('Could not load notification recipients', { status: 500 });
    const { data: session } = await client.from('attendance_sessions').select('title').eq('id', record.session_id).maybeSingle();
    webpush.setVapidDetails(subject, publicKey, privateKey);
    let sent = 0;
    let failed = 0;
    await Promise.all((recipients || []).map(async (recipient: { subscription_id: string; subscription: { endpoint: string; keys: { auth: string; p256dh: string } } }) => {
      const subscription = recipient.subscription;
      if (!isBrowserPushEndpoint(subscription?.endpoint)) { failed++; return; }
      try {
        await webpush.sendNotification(subscription, JSON.stringify({
          kind: event.kind, event_title: session?.title || 'Your attendance has been recorded.',
          tag: `attendease-${event.kind}-${event.log_id}`,
        }), { TTL: 3600, urgency: 'high', timeout: 10000 });
        sent++;
      } catch (failure) {
        const status = (failure as { statusCode?: number }).statusCode;
        if (status === 404 || status === 410) {
          await client.from('student_portal_push_subscriptions').delete().eq('id', recipient.subscription_id);
        } else { failed++; }
      }
    }));
    return Response.json({ sent, failed }, { status: failed ? 502 : 200 });
  } catch {
    // Do not expose subscription keys, authorization secrets, or database errors.
    return new Response('Could not deliver attendance notification', { status: 500 });
  }
});
