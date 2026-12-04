// What the scheduled Render Cron Job runs (command: node cron-ping.js).
//
// It doesn't touch the database (Render Cron Jobs can't reach the web
// service's persistent disk). It asks the running web service to do the
// daily send instead, then exits non-zero on any failure so a bad run shows
// as failed in Render's dashboard rather than passing silently.
//
// Required environment variables on the Cron Job:
//   APP_BASE_URL          e.g. https://mfh-avva.onrender.com
//   INTERNAL_CRON_SECRET  the same value set on the web service

require('dotenv').config();

async function main() {
  const base = (process.env.APP_BASE_URL || '').trim().replace(/\/+$/, '');
  // Trimmed so a trailing newline or space pasted into Render doesn't break the header.
  const secret = (process.env.INTERNAL_CRON_SECRET || '').trim();
  const missing = [!base && 'APP_BASE_URL', !secret && 'INTERNAL_CRON_SECRET'].filter(Boolean);
  if (missing.length) {
    console.error(`cron-ping: missing environment variable(s): ${missing.join(', ')}`);
    process.exit(1);
  }

  const res = await fetch(`${base}/internal/send-daily-messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${secret}` },
  });
  const body = await res.text();
  if (!res.ok) {
    console.error(`cron-ping: send failed with HTTP ${res.status}: ${body}`);
    process.exit(1);
  }
  console.log(`cron-ping: ${body}`);
}

main().catch((err) => {
  console.error('cron-ping failed:', err.message);
  process.exit(1);
});
