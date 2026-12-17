import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';

const subject = process.argv[2];
if (!subject || !/^(mailto:[^\s@]+@[^\s@]+|https:\/\/[^\s]+)$/.test(subject)) {
  throw new Error('Pass a real operator contact: node scripts/create-push-secrets.mjs mailto:you@your-school.edu');
}
const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const publicJwk = publicKey.export({ format: 'jwk' });
const privateJwk = privateKey.export({ format: 'jwk' });
const publicValue = Buffer.concat([Buffer.from([4]), Buffer.from(publicJwk.x, 'base64url'), Buffer.from(publicJwk.y, 'base64url')]).toString('base64url');
const webhookSecret = randomBytes(32).toString('base64url');
// Refuse to overwrite existing keys: rotating VAPID keys invalidates existing device subscriptions.
mkdirSync('.push-secrets', { mode: 0o700 });
writeFileSync('.push-secrets/edge.env', [
  `VAPID_PUBLIC_KEY=${publicValue}`, `VAPID_PRIVATE_KEY=${privateJwk.d}`,
  `VAPID_SUBJECT=${subject}`, `ATTENDANCE_PUSH_WEBHOOK_SECRET=${webhookSecret}`, '',
].join('\n'), { mode: 0o600, flag: 'wx' });
writeFileSync('.push-secrets/public.env', `VITE_VAPID_PUBLIC_KEY=${publicValue}\n`, { mode: 0o600, flag: 'wx' });
writeFileSync('.push-secrets/vault.sql', `
do $$
begin
  if exists(select 1 from vault.decrypted_secrets where name in ('attendance_push_url', 'attendance_push_webhook_secret')) then
    raise exception 'Attendance push Vault secrets already exist; update them deliberately instead of rotating keys.';
  end if;
  perform vault.create_secret('https://epojiwsdieficbyhqoqp.supabase.co/functions/v1/attendance-push', 'attendance_push_url');
  perform vault.create_secret('${webhookSecret}', 'attendance_push_webhook_secret');
end;
$$;
`, { mode: 0o600, flag: 'wx' });
console.log('Created .push-secrets/edge.env, public.env, and vault.sql. Private values were not printed. Keep this ignored directory private.');
