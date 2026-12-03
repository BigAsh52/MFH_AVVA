const express = require('express');
const { nanoid } = require('nanoid');
const db = require('../db');
const { DIRECT_CONSUMER_EMPLOYER_ID } = require('../db');
const { sendWelcomeLink } = require('../lib/welcome');
const { verifySignature, mapCheckoutCompleted } = require('../lib/remedora');

const router = express.Router();

// Employer attribution for a Remedora checkout. A code that matches a real
// employer's signup code is a confident, direct attribution. Anything else
// (no code, an unrecognized code, or only a name guess from an intake answer
// or the funnel name) parks the member in Direct Consumers, so their access
// isn't blocked, and queues an employer_requests row for staff to review in
// the admin Requests tab. Nothing here ever creates an employer group.
function resolveEmployerAttribution(mapped) {
  if (mapped.employerCode) {
    const employer = db
      .prepare('SELECT id, name FROM employers WHERE signup_code = ? AND is_direct_consumer = 0')
      .get(mapped.employerCode);
    if (employer) {
      return { employer_id: employer.id, method: 'employer_code', matched: true, employer_name: employer.name };
    }
    return { employer_id: DIRECT_CONSUMER_EMPLOYER_ID, method: 'employer_code', matched: false, code: mapped.employerCode };
  }
  if (mapped.employerSignal?.name) {
    return {
      employer_id: DIRECT_CONSUMER_EMPLOYER_ID,
      method: mapped.employerSignal.source === 'funnel_fallback' ? 'funnel_name_guess' : 'intake_answer_guess',
      matched: false,
      guess: mapped.employerSignal.name,
    };
  }
  return { employer_id: DIRECT_CONSUMER_EMPLOYER_ID, method: 'none', matched: false };
}

// What to log to the staff review queue, if anything.
function requestedNameFor(attribution) {
  if (attribution.matched) return null;
  if (attribution.method === 'employer_code') {
    const guess = attribution.guess ? ` (intake/funnel hint: ${attribution.guess})` : '';
    return `Employer code "${attribution.code}" entered at checkout was not recognized${guess}`;
  }
  if (attribution.method === 'intake_answer_guess') return `${attribution.guess} (from checkout intake answer — no employer code)`;
  if (attribution.method === 'funnel_name_guess') return `${attribution.guess} (Remedora funnel name only — no employer code)`;
  return null; // No code and no hint: treat as a direct consumer, nothing to review.
}

// Remedora's real checkout_completed webhook. See lib/remedora.js for the
// payload notes and how employer attribution works.
//
// POST /api/checkout/webhook
// Headers: X-Remedora-Event, X-Remedora-Delivery, X-Remedora-Timestamp, X-Remedora-Signature
router.post('/webhook', async (req, res) => {
  const event = req.headers['x-remedora-event'];
  const deliveryId = req.headers['x-remedora-delivery'];
  const timestamp = req.headers['x-remedora-timestamp'];
  const signature = req.headers['x-remedora-signature'];

  const sig = verifySignature({
    rawBody: req.rawBody,
    timestamp,
    signatureHeader: signature,
    signingSecret: process.env.REMEDORA_SIGNING_SECRET,
  });
  if (!sig.ok) {
    if (process.env.REMEDORA_SIGNING_SECRET) {
      // A real secret is configured and the signature didn't check out — reject.
      return res.status(401).json({ error: 'invalid signature' });
    }
    // No secret configured yet (dev/demo mode) — proceed, but say so.
    console.warn('REMEDORA_SIGNING_SECRET not set — accepting webhook without verification (dev mode only).');
  }

  const body = req.body || {};
  if (body.event && body.event !== event) {
    console.warn(`X-Remedora-Event header (${event}) does not match body.event (${body.event})`);
  }

  if (body.is_test) {
    return res.json({ ok: true, test: true, note: 'Test delivery acknowledged, no member created.' });
  }

  if (deliveryId) {
    const dedupeKey = `remedora:${deliveryId}`;
    const already = db.prepare('SELECT id FROM webhook_deliveries WHERE id = ?').get(dedupeKey);
    if (already) {
      return res.json({ ok: true, duplicate: true });
    }
    db.prepare('INSERT INTO webhook_deliveries (id, source, delivery_id, event) VALUES (?, ?, ?, ?)').run(
      dedupeKey,
      'remedora',
      deliveryId,
      body.event || event
    );
  }

  if (body.event !== 'checkout_completed') {
    // We only act on checkout_completed today; anything else this endpoint
    // is subscribed to is acknowledged and ignored.
    return res.json({ ok: true, ignored: body.event || event });
  }

  if (!body.meta?.includes_medical_data) {
    // Without data.patient (email/phone/name) we have no way to create an
    // account or send a welcome message. This endpoint needs "medical data"
    // enabled in Remedora's webhook settings for this to work.
    return res.status(422).json({
      error: 'This webhook delivery has meta.includes_medical_data=false, so it has no patient contact info to act on. Enable medical data for this endpoint in Remedora.',
    });
  }

  const mapped = mapCheckoutCompleted(body.data || {});
  if (!mapped.name || (!mapped.email && !mapped.phone)) {
    return res.status(422).json({ error: 'Payload is missing patient name and email/phone.' });
  }

  const attribution = resolveEmployerAttribution(mapped);
  if (!attribution.matched && attribution.method === 'employer_code' && mapped.employerSignal?.name) {
    attribution.guess = mapped.employerSignal.name;
  }
  const employer_id = attribution.employer_id;

  const id = nanoid();
  const signup_token = nanoid(24);
  const program_start_date = new Date().toISOString().slice(0, 10);

  db.prepare(
    `INSERT INTO members (id, employer_id, name, email, phone, program_start_date, status, signup_token)
     VALUES (@id, @employer_id, @name, @email, @phone, @program_start_date, 'active', @signup_token)`
  ).run({
    id,
    employer_id,
    name: mapped.name,
    email: mapped.email,
    phone: mapped.phone,
    program_start_date,
    signup_token,
  });

  const requestedName = requestedNameFor(attribution);
  if (requestedName) {
    db.prepare('INSERT INTO employer_requests (id, member_id, requested_name) VALUES (?, ?, ?)').run(nanoid(), id, requestedName);
  }

  const { link, results } = await sendWelcomeLink({
    req,
    name: mapped.name,
    email: mapped.email,
    phone: mapped.phone,
    signupToken: signup_token,
  });

  db.prepare(`INSERT INTO engagements (id, member_id, type, summary) VALUES (?, ?, 'signup', ?)`).run(
    nanoid(),
    id,
    `Checkout completed via Remedora (funnel: ${mapped.funnel?.name || 'unknown'}), welcome message dispatched. ` +
      (attribution.matched
        ? `Employer: ${attribution.employer_name} (matched employer code).`
        : requestedName
          ? 'Employer not confirmed — queued for staff review.'
          : 'No employer code — treated as a direct consumer.')
  );

  res.json({ member_id: id, employer_id, link, notifications: results, attribution });
});

module.exports = router;
