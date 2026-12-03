// Internal endpoints called by MedFit's own scheduled jobs, not by members,
// staff browsers or third parties.
//
// POST /internal/send-daily-messages
//   Header: Authorization: Bearer <INTERNAL_CRON_SECRET>
//   Runs today's Reset check-in send (lib/dailyMessagesJob.js) inside the web
//   service, where the database disk is mounted. Called once a day by the
//   Render Cron Job running cron-ping.js.
//
// Fails closed: if INTERNAL_CRON_SECRET isn't set on this service, every
// request is refused. This endpoint can message every active member, so
// there is deliberately no "unverified dev mode" like the Remedora webhook has.

const crypto = require('crypto');
const express = require('express');
const { runDailyMessages } = require('../lib/dailyMessagesJob');

const router = express.Router();

function authorized(req) {
  const secret = process.env.INTERNAL_CRON_SECRET;
  if (!secret) return false;
  const header = req.headers.authorization || '';
  const match = header.match(/^Bearer (.+)$/);
  if (!match) return false;
  // Compare fixed-length digests so the comparison is constant-time and
  // doesn't leak the secret's length.
  const a = crypto.createHash('sha256').update(match[1]).digest();
  const b = crypto.createHash('sha256').update(secret).digest();
  return crypto.timingSafeEqual(a, b);
}

let running = false;

router.post('/send-daily-messages', async (req, res) => {
  if (!authorized(req)) return res.status(401).json({ error: 'unauthorized' });
  if (running) return res.status(409).json({ error: 'a send is already in progress' });
  running = true;
  try {
    const result = await runDailyMessages();
    res.json({ ok: true, ...result });
  } catch (err) {
    console.error('daily message send failed:', err);
    res.status(500).json({ error: 'send failed' });
  } finally {
    running = false;
  }
});

module.exports = router;
