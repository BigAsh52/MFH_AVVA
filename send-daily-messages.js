// Manual run of today's Reset check-in send. The real logic lives in
// lib/dailyMessagesJob.js, shared with POST /internal/send-daily-messages
// (routes/internal.js), which the scheduled Render Cron Job calls through
// cron-ping.js. Use this for local dev, or over Render's Shell on the web
// service (where the database disk is mounted).
//
// Idempotent: safe to re-run; each member gets at most one send per day.

require('dotenv').config();
const { runDailyMessages } = require('./lib/dailyMessagesJob');

runDailyMessages().catch((err) => {
  console.error('send-daily-messages failed:', err);
  process.exit(1);
});
