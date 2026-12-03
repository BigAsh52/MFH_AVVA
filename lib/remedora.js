// Integration helpers for Remedora's checkout webhook, per
// "Remedora WebHook Documentation.docx" (reviewed 2026-09-10).
//
// Delivery basics (from the docs):
// - POST, application/json. Respond 2xx to acknowledge.
// - Headers: X-Remedora-Event, X-Remedora-Delivery, X-Remedora-Timestamp,
//   X-Remedora-Signature ("sha256=<hex digest>").
// - Signature: HMAC_SHA256(signing_secret, `${timestamp}.${rawBody}`),
//   constant-time compare.
// - Retries up to 4x (60s/300s/900s backoff) on non-2xx; meta.delivery_id
//   is stable across retries, so de-dupe on it.
//
// Employer attribution (resolved design): Remedora's payload has no
// employer/sponsor field — "organization" is Remedora's term for the account
// that owns the funnel (MedFit itself). So MedFit adds an optional
// "Employer code" intake question to each GLP-1 employer's checkout funnel,
// and the member enters the same signup code staff generate for that
// employer in the admin Groups tab (employers.signup_code). extractEmployerCode()
// reads that answer; routes/checkout.js matches it to a real employer.
// resolveEmployerSignal() is only a best-effort hint for staff review when
// there's no valid code — it never creates or assigns an employer by itself.

const crypto = require('crypto');

function verifySignature({ rawBody, timestamp, signatureHeader, signingSecret }) {
  if (!signingSecret) return { ok: false, reason: 'no REMEDORA_SIGNING_SECRET configured' };
  if (!signatureHeader || !timestamp || !rawBody) return { ok: false, reason: 'missing signature, timestamp, or body' };

  const expected =
    'sha256=' +
    crypto
      .createHmac('sha256', signingSecret)
      .update(`${timestamp}.${rawBody}`)
      .digest('hex');

  const a = Buffer.from(expected);
  const b = Buffer.from(signatureHeader);
  if (a.length !== b.length) return { ok: false, reason: 'signature length mismatch' };
  return { ok: crypto.timingSafeEqual(a, b), reason: null };
}

// Best-effort employer resolution. Checks intake answers for a
// question that looks like it's asking about an employer/sponsor, then
// falls back to the funnel name, then null (an unattributed / direct
// signup, e.g. someone who paid for MedFit's program on their own).
const CODE_QUESTION = /\bcode\b/i;

function questionText(q) {
  return `${q.question || ''} ${q.step_key || ''}`;
}

// The member's answer to an "Employer code" / "Company access code" style
// intake question, normalized the way signup codes are stored (trimmed,
// uppercase, inner spaces removed). Null if there's no such answer.
function extractEmployerCode(data) {
  const intake = data.intake || [];
  const q = intake.find(
    (item) => CODE_QUESTION.test(questionText(item)) && /employ|sponsor|company|benefit|access|signup|sign-up|group/i.test(questionText(item))
  );
  const raw = q?.answer == null ? '' : String(q.answer);
  const code = raw.replace(/\s+/g, '').toUpperCase();
  return code || null;
}

function resolveEmployerSignal(data) {
  const intake = data.intake || [];
  const employerQuestion = intake.find(
    (q) => /employ|sponsor|company|benefit/i.test(questionText(q)) && !CODE_QUESTION.test(questionText(q))
  );
  if (employerQuestion?.answer) return { name: employerQuestion.answer, source: 'intake' };

  if (data.funnel?.name) return { name: data.funnel.name, source: 'funnel_fallback' };

  return null;
}

function mapCheckoutCompleted(data) {
  const patient = data.patient || {};
  return {
    remedoraPatientId: patient.id ?? null,
    name: patient.name || null,
    email: patient.email || null,
    phone: patient.phone || null,
    funnel: data.funnel || null,
    payment: data.payment || null,
    employerCode: extractEmployerCode(data),
    employerSignal: resolveEmployerSignal(data),
  };
}

module.exports = { verifySignature, mapCheckoutCompleted, resolveEmployerSignal, extractEmployerCode };
