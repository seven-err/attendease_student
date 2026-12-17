import { useEffect, useState } from 'react';
import { Bell, BellRing } from 'lucide-react';
import { disableAttendancePush, enableAttendancePush, requiresHomeScreen, restoreAttendancePush, supportsAttendancePush } from '../../lib/attendancePush';

export function AttendanceNotifications({ sessionToken }: { sessionToken: string }) {
  const publicKey = import.meta.env.VITE_VAPID_PUBLIC_KEY || '';
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const homeScreen = requiresHomeScreen();
  const supported = supportsAttendancePush();

  useEffect(() => {
    let active = true;
    setEnabled(false);
    if (supported && publicKey && !homeScreen) {
      restoreAttendancePush(sessionToken, publicKey).then((value) => { if (active) setEnabled(value); }).catch(() => {});
    }
    return () => { active = false; };
  }, [sessionToken, publicKey, supported, homeScreen]);

  const toggle = async () => {
    setBusy(true);
    setError(null);
    try {
      if (enabled) await disableAttendancePush(sessionToken);
      else await enableAttendancePush(sessionToken, publicKey);
      setEnabled(!enabled);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not update notifications. Please try again.');
    } finally { setBusy(false); }
  };

  return (
    <section className="attendance-notifications" aria-label="Attendance notifications">
      <span className="notification-icon" aria-hidden="true">{enabled ? <BellRing size={21} /> : <Bell size={21} />}</span>
      <div className="notification-copy">
        <h2>Attendance alerts</h2>
        <p>{homeScreen ? 'On iPhone or iPad, add AttendEase to your Home Screen and open it there to enable alerts.' : !supported ? 'Use a supported browser over HTTPS to receive phone notifications.' : !publicKey ? 'Phone notifications are not available yet.' : enabled ? 'Time-in and time-out confirmations will appear on this device.' : 'Get notified on this device when a checker records your attendance.'}</p>
        {error && <p className="notification-error" role="alert">{error}</p>}
      </div>
      {supported && !homeScreen && publicKey && <button type="button" className="btn notification-toggle" onClick={() => void toggle()} disabled={busy}>{busy ? 'Updating…' : enabled ? 'Turn off' : 'Enable notifications'}</button>}
    </section>
  );
}
