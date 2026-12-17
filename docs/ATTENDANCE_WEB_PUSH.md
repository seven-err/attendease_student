# Attendance phone notifications

The app uses Web Push, rather than page polling, so a successful checker scan can notify a subscribed phone while the website is closed. Android needs a supported browser; iPhone/iPad needs iOS/iPadOS 16.4+ and the site opened from its Home Screen icon. Both require HTTPS and notification permission. See [Apple's requirements](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/).

## Deploy

This workspace has not yet authenticated to the AttendEase Supabase project. Do not deploy to the unrelated CitiSense projects available in the current CLI account.

1. Sign into the Supabase account with access to project `epojiwsdieficbyhqoqp`, then link the CLI:

   ```sh
   supabase link --project-ref epojiwsdieficbyhqoqp
   ```

2. Generate keys once, using a real operator contact. Private files stay in the ignored `.push-secrets/` directory with restricted permissions:

   ```sh
   node scripts/create-push-secrets.mjs mailto:YOUR_OPERATOR_EMAIL
   ```

   Keep these keys between deployments. Do not commit them or put private values in any `VITE_` environment variable.

3. Review and apply only the new push migration, then install the sender secrets:

   ```sh
   supabase db query --linked --file supabase/migrations/20261217020000_attendance_web_push.sql
   supabase secrets set --project-ref epojiwsdieficbyhqoqp --env-file .push-secrets/edge.env
   supabase functions deploy attendance-push --project-ref epojiwsdieficbyhqoqp
   supabase db query --linked --file .push-secrets/vault.sql
   ```

   Supabase Vault and `pg_net` must be available. The Edge Function disables the gateway JWT check because the database authenticates requests using a dedicated 256-bit webhook secret. The function itself requires that secret, then reads the saved attendance row and resolves recipients on the server.

4. Copy **only** the `VITE_VAPID_PUBLIC_KEY` line from `.push-secrets/public.env` to the frontend hosting environment and local `.env.local`. Build/deploy the frontend over HTTPS. `npm run dev` has service workers disabled; use the production build for push testing.

   ```sh
   npm run build
   npm run preview -- --host 127.0.0.1
   ```

## Phone check

Sign in on the phone and tap **Enable notifications** under Attendance alerts. On iPhone, first use Share → Add to Home Screen, then reopen the app from that icon. Allow notifications. Lock the phone or close the page, then scan that person's QR with the checker. Verify “Time in recorded successfully”; scan out and verify the time-out notification. Tapping it opens attendance. Signing out unsubscribes this browser, and the sender excludes revoked/expired sessions and inactive accounts.

The trigger only queues notifications when a scan timestamp first becomes non-null. Editing an existing timestamp does not announce a new scan. Expired push endpoints are deleted after a 404/410 response. Repeated deliveries use the same notification tag. Web Push delivery still depends on the phone's connectivity and notification/Focus settings; this does not send SMS.

## Delivery diagnostics

Inspect Edge Function logs and `net._http_response` for delivery failures. Database HTTP requests are asynchronous, and a notification failure cannot roll back a successful attendance scan. Failed webhook requests are not automatically retried by this implementation; an operator can replay the same `log_id`, `kind`, and `occurred_at` after resolving delivery failures. Never share subscription keys or webhook secrets in logs or screenshots.

The creator-details migration discussed earlier is separate from Web Push and remains pending deployment.
