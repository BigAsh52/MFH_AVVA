// The daily Reset check-in send, shared by:
//   - send-daily-messages.js (a manual run: local dev, or Render's Shell,
//     which runs inside the web service where the database disk is mounted)
//   - routes/internal.js (POST /internal/send-daily-messages), which is what
//     the scheduled Render Cron Job calls via cron-ping.js.
//
// Why the Cron Job doesn't run this directly: Render Cron Jobs can't attach
// or share a persistent disk, and the real SQLite database lives on the web
// service's disk (DATA_DIR). A separate Cron Job running this file would open
// an empty throwaway database and silently send nothing. So the Cron Job only
// pings the web service, and the send runs where the real data is.
//
// Idempotent: each member gets at most one send per program day, tracked in
// daily_message_log, so a double-fired cron or a manual re-run is harmless.
//
// Nothing is written to `engagements` — a message MedFit sent isn't a member
// action, and logging it would distort engagement scores (lib/engagement.js).

const db = require('../db');
const { sendEmail, sendSms } = require('./notify');
const { getDailyMessage, dayNumberFor } = require('./dailyMessages');

async function runDailyMessages({ log = console.log } = {}) {
  const members = db.prepare("SELECT * FROM members WHERE status = 'active'").all();
  let sent = 0;
  let skipped = 0;
  let failed = 0;

  for (const member of members) {
    const day = dayNumberFor(member.program_start_date);
    if (day == null || day < 1 || day > 30) {
      skipped++;
      continue;
    }
    const entry = getDailyMessage(day);
    if (!entry) {
      skipped++;
      continue;
    }

    const dedupeKey = `${member.id}:${day}`;
    if (db.prepare('SELECT id FROM daily_message_log WHERE id = ?').get(dedupeKey)) {
      skipped++;
      continue;
    }

    const results = {};
    if (member.email) {
      results.email = await sendEmail({
        to: member.email,
        subject: `Day ${day} of your Reset`,
        text: entry.message,
        html: `<p>${entry.message}</p>`,
      });
    }
    if (member.phone) {
      results.sms = await sendSms({ to: member.phone, body: entry.message });
    }

    // Only mark the day as done if at least one channel actually went out
    // (or was simulated in dev). If every channel failed — e.g. SendGrid
    // rejected the key — leave it unmarked so a re-run today can retry it.
    const delivered = Object.values(results).some((r) => r && (r.sent || r.simulated));
    if (!delivered) {
      failed++;
      log(`Day ${day} message FAILED for member ${member.id}`, results);
      continue;
    }
    db.prepare('INSERT INTO daily_message_log (id, member_id, day) VALUES (?, ?, ?)').run(dedupeKey, member.id, day);
    log(`Day ${day} message sent to member ${member.id}`, results);
    sent++;
  }

  log(`Done. Sent to ${sent} member(s), skipped ${skipped} (outside the 30-day window or already sent today), failed ${failed}.`);
  return { sent, skipped, failed };
}

module.exports = { runDailyMessages };
