export interface AttendancePushEvent { log_id: string; kind: 'time_in' | 'time_out'; occurred_at: string }

export function parseAttendancePush(value: unknown): AttendancePushEvent | null {
  if (!value || typeof value !== 'object') return null;
  const event = value as Record<string, unknown>;
  if (typeof event.log_id !== 'string' || !/^[A-Za-z0-9-]{1,128}$/.test(event.log_id)
    || (event.kind !== 'time_in' && event.kind !== 'time_out')
    || typeof event.occurred_at !== 'string' || !Number.isFinite(Date.parse(event.occurred_at))) return null;
  return { log_id: event.log_id, kind: event.kind, occurred_at: event.occurred_at };
}

export function isBrowserPushEndpoint(endpoint: unknown): endpoint is string {
  if (typeof endpoint !== 'string' || endpoint.length > 2048) return false;
  try {
    const url = new URL(endpoint);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port && url.pathname.length > 1
      && /^(fcm\.googleapis\.com|([a-z0-9-]+\.)*push\.services\.mozilla\.com|([a-z0-9-]+\.)*notify\.windows\.com|([a-z0-9-]+\.)*push\.apple\.com)$/.test(url.hostname);
  } catch { return false; }
}

export function matchesRecordedAttendance(event: AttendancePushEvent, record: { scanned_at: string | null; time_out_at: string | null }): boolean {
  const recorded = event.kind === 'time_in' ? record.scanned_at : record.time_out_at;
  return Boolean(recorded && Date.parse(recorded) === Date.parse(event.occurred_at));
}
