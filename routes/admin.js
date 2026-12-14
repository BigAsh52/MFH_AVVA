// Staff-only admin API: login, employer-group management, cross-employer
// member roster + reassignment, manual signup-link invites, and staff
// account management. Everything here is gated by requireStaffAuth except
// /login — see server.js for how the middleware is wired up.

const crypto = require('crypto');
const express = require('express');
const { sendEmail } = require('../lib/notify');
const { nanoid } = require('nanoid');
const db = require('../db');
const { DIRECT_CONSUMER_EMPLOYER_ID } = require('../db');
const {
  hashPassword,
  verifyPassword,
  createSession,
  destroySession,
  setSessionCookie,
  clearSessionCookie,
  requireStaffAuth,
  parseCookies,
} = require('../lib/auth');
const { sendWelcomeLink } = require('../lib/welcome');

const router = express.Router();

router.post('/login', (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password) return res.status(400).json({ error: 'email and password are required' });

  const user = db.prepare('SELECT * FROM admin_users WHERE lower(email) = lower(?)').get(email);
  if (!user || !verifyPassword(password, user.password_hash)) {
    return res.status(401).json({ error: 'Incorrect email or password.' });
  }

  const session = createSession(user.id);
  setSessionCookie(req, res, session);
  res.json({ id: user.id, name: user.name, email: user.email });
});

router.post('/logout', (req, res) => {
  const cookies = parseCookies(req);
  destroySession(cookies['avva_staff_session']);
  clearSessionCookie(res);
  res.json({ ok: true });
});

// ---- Forgot password (public) ----
// The response is the same whether or not the email has an account, so the
// form can't be used to find out who's on staff.
const RESET_TTL_MINUTES = 60;
const RESET_MAX_PER_HOUR = 3;
const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex');
const INVITE_TTL_MINUTES = 72 * 60;

function baseUrlFor(req) {
  const host = req.get('host');
  return host ? `https://${host}` : process.env.APP_BASE_URL;
}

// A one-time link to set this staff account's password (used for both
// forgot-password and new-staff invites). Only the token's hash is stored.
function createSetPasswordLink(req, userId, minutes, extraQuery = '') {
  const token = crypto.randomBytes(32).toString('base64url');
  db.prepare(`INSERT INTO admin_password_resets (token_hash, admin_user_id, expires_at) VALUES (?, ?, datetime('now', '+${Number(minutes)} minutes'))`).run(
    sha256(token),
    userId
  );
  return `${baseUrlFor(req)}/admin/reset-password.html?token=${token}${extraQuery}`;
}

const escapeHtml = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

async function sendStaffInvite(req, user, invitedBy) {
  const link = createSetPasswordLink(req, user.id, INVITE_TTL_MINUTES, '&invite=1');
  const first = user.name.split(' ')[0];
  const by = invitedBy ? ` ${invitedBy} added you` : ' You were added';
  return sendEmail({
    to: user.email,
    subject: "You've been added to Avva staff admin",
    text: `Hi ${first},\n\n${by.trim()} as a staff member in Avva, MedFit's lifestyle-coaching app.\n\nSet your password here (the link works once and expires in 3 days):\n${link}\n\nAfter that, sign in at ${baseUrlFor(req)}/admin/ with ${user.email}.\n\nMedFit Health`,
    html: `<p>Hi ${escapeHtml(first)},</p><p>${escapeHtml(by.trim())} as a staff member in Avva, MedFit's lifestyle-coaching app.</p><p><a href="${link}">Set your password</a> (the link works once and expires in 3 days).</p><p>After that, sign in at <a href="${baseUrlFor(req)}/admin/">${baseUrlFor(req)}/admin/</a> with ${escapeHtml(user.email)}.</p><p>MedFit Health</p>`,
  });
}

router.post('/forgot-password', async (req, res) => {
  const email = String((req.body || {}).email || '').trim();
  const reply = { ok: true, message: "If that email has a staff account, we've sent a link to reset the password. It works for 1 hour." };
  if (!email) return res.status(400).json({ error: 'Enter your email.' });

  const user = db.prepare('SELECT id, name, email FROM admin_users WHERE lower(email) = lower(?)').get(email);
  if (!user) return res.json(reply);

  const recent = db
    .prepare("SELECT COUNT(*) AS n FROM admin_password_resets WHERE admin_user_id = ? AND created_at > datetime('now', '-1 hour')")
    .get(user.id).n;
  if (recent >= RESET_MAX_PER_HOUR) return res.json(reply);

  const link = createSetPasswordLink(req, user.id, RESET_TTL_MINUTES);
  try {
    await sendEmail({
      to: user.email,
      subject: 'Reset your Avva staff password',
      text: `Hi ${user.name.split(' ')[0]},\n\nUse this link to set a new password for your Avva staff account. It works once and expires in 1 hour:\n\n${link}\n\nIf you didn't ask for this, you can ignore this email; your password won't change.\n\nMedFit Health`,
      html: `<p>Hi ${user.name.split(' ')[0]},</p><p>Use this link to set a new password for your Avva staff account. It works once and expires in 1 hour:</p><p><a href="${link}">Reset my password</a></p><p>If you didn't ask for this, you can ignore this email; your password won't change.</p><p>MedFit Health</p>`,
    });
  } catch (err) {
    console.error('password reset email failed:', err.message);
  }
  res.json(reply);
});

router.post('/reset-password', (req, res) => {
  const { token, password } = req.body || {};
  if (!token || !password) return res.status(400).json({ error: 'Missing reset code or password.' });
  if (String(password).length < 8) return res.status(400).json({ error: 'Use at least 8 characters.' });

  const row = db
    .prepare("SELECT * FROM admin_password_resets WHERE token_hash = ? AND used_at IS NULL AND expires_at > datetime('now')")
    .get(sha256(String(token)));
  if (!row) return res.status(400).json({ error: 'This reset link has expired or was already used. Request a new one.' });

  db.transaction(() => {
    db.prepare('UPDATE admin_users SET password_hash = ? WHERE id = ?').run(hashPassword(String(password)), row.admin_user_id);
    db.prepare("UPDATE admin_password_resets SET used_at = datetime('now') WHERE admin_user_id = ? AND used_at IS NULL").run(row.admin_user_id);
    db.prepare('DELETE FROM sessions WHERE admin_user_id = ?').run(row.admin_user_id);
  })();
  res.json({ ok: true });
});

// Everything below requires a logged-in staff session.
router.use(requireStaffAuth);

router.get('/me', (req, res) => {
  res.json(req.staffUser);
});

// ---- Employer groups ----

router.get('/employers', (req, res) => {
  const rows = db
    .prepare(
      `SELECT employers.*, COUNT(members.id) as member_count
       FROM employers LEFT JOIN members ON members.employer_id = employers.id
       GROUP BY employers.id
       ORDER BY employers.is_direct_consumer ASC, employers.name ASC`
    )
    .all();
  res.json(rows);
});

router.post('/employers', (req, res) => {
  const { name, glp_benefit_note } = req.body || {};
  if (!name || !name.trim()) return res.status(400).json({ error: 'name is required' });

  const id = nanoid();
  db.prepare('INSERT INTO employers (id, name, glp_benefit_note, is_direct_consumer) VALUES (?, ?, ?, 0)').run(
    id,
    name.trim(),
    glp_benefit_note || null
  );
  res.json({ id, name: name.trim(), glp_benefit_note: glp_benefit_note || null, is_direct_consumer: 0 });
});

router.patch('/employers/:id', (req, res) => {
  const employer = db.prepare('SELECT * FROM employers WHERE id = ?').get(req.params.id);
  if (!employer) return res.status(404).json({ error: 'not found' });
  if (employer.is_direct_consumer) {
    return res.status(400).json({ error: 'The Direct Consumers bucket cannot be renamed or edited.' });
  }

  const { name, glp_benefit_note } = req.body || {};
  db.prepare('UPDATE employers SET name = COALESCE(?, name), glp_benefit_note = ? WHERE id = ?').run(
    name && name.trim() ? name.trim() : null,
    glp_benefit_note ?? employer.glp_benefit_note,
    employer.id
  );
  res.json({ ok: true });
});

// ---- Employer self-serve signup codes ----
// For an employer buying standalone Avva access (no GLP-1 program tied to
// it) — invoiced PEPM outside the app, no payment collected here. Staff
// generate a code, share the resulting /join.html?code=... link with the
// employer's HR team, and any of their employees can create their own
// account from it — see routes/members.js self-signup. Presence of a code
// is what turns self-serve on; clearing it turns it back off without
// losing the employer record.
const SIGNUP_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'; // no 0/O/1/I/L — easier to read back over the phone
function generateSignupCode() {
  let code = '';
  for (let i = 0; i < 8; i++) code += SIGNUP_CODE_ALPHABET[Math.floor(Math.random() * SIGNUP_CODE_ALPHABET.length)];
  return code;
}

router.post('/employers/:id/signup-code', (req, res) => {
  const employer = db.prepare('SELECT * FROM employers WHERE id = ?').get(req.params.id);
  if (!employer) return res.status(404).json({ error: 'not found' });
  if (employer.is_direct_consumer) {
    return res.status(400).json({ error: 'The Direct Consumers bucket cannot have a signup link.' });
  }

  // Collisions are astronomically unlikely at 8 chars from a 32-char
  // alphabet, but the unique index is the real guarantee — retry a couple
  // times on the off chance, rather than fail the request.
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = generateSignupCode();
    try {
      db.prepare('UPDATE employers SET signup_code = ? WHERE id = ?').run(code, employer.id);
      return res.json({ signup_code: code });
    } catch (err) {
      if (!/UNIQUE constraint failed/i.test(err.message)) throw err;
    }
  }
  res.status(500).json({ error: 'Could not generate a unique signup code — try again.' });
});

router.delete('/employers/:id/signup-code', (req, res) => {
  const employer = db.prepare('SELECT * FROM employers WHERE id = ?').get(req.params.id);
  if (!employer) return res.status(404).json({ error: 'not found' });
  db.prepare('UPDATE employers SET signup_code = NULL WHERE id = ?').run(employer.id);
  res.json({ ok: true });
});

// ---- Employer fill-in requests ----
// A member typed their own company at onboarding instead of picking one
// from the list (routes/members.js). They're parked in Direct Consumers in
// the meantime; these rows are the review queue for staff to either match
// them to an existing group, create a new one, or just note they reached
// out and dismiss it.

router.get('/employer-requests', (req, res) => {
  const status = req.query.status;
  const rows = db
    .prepare(
      `SELECT employer_requests.id, employer_requests.member_id, employer_requests.requested_name,
              employer_requests.status, employer_requests.created_at,
              members.name as member_name, members.email as member_email, members.phone as member_phone,
              employers.name as member_current_employer_name
       FROM employer_requests
       JOIN members ON members.id = employer_requests.member_id
       LEFT JOIN employers ON employers.id = members.employer_id
       ${status ? 'WHERE employer_requests.status = ?' : ''}
       ORDER BY employer_requests.created_at DESC`
    )
    .all(...(status ? [status] : []));
  res.json(rows);
});

router.patch('/employer-requests/:id', (req, res) => {
  const request = db.prepare('SELECT * FROM employer_requests WHERE id = ?').get(req.params.id);
  if (!request) return res.status(404).json({ error: 'not found' });

  const { action, employer_id } = req.body || {};
  if (action === 'assign') {
    if (!employer_id) return res.status(400).json({ error: 'employer_id is required to assign' });
    const employer = db.prepare('SELECT id FROM employers WHERE id = ?').get(employer_id);
    if (!employer) return res.status(400).json({ error: 'employer_id does not exist' });

    db.prepare('UPDATE members SET employer_id = ? WHERE id = ?').run(employer_id, request.member_id);
    db.prepare(`INSERT INTO engagements (id, member_id, type, summary) VALUES (?, ?, 'admin', ?)`).run(
      nanoid(),
      request.member_id,
      `Assigned to a group by staff (${req.staffUser.name}) — self-reported "${request.requested_name}" at signup`
    );
  } else if (action !== 'dismiss') {
    return res.status(400).json({ error: 'action must be "assign" or "dismiss"' });
  }

  db.prepare(
    `UPDATE employer_requests SET status = 'reviewed', reviewed_at = datetime('now'), reviewed_by = ? WHERE id = ?`
  ).run(req.staffUser.id, request.id);

  res.json({ ok: true });
});

// ---- Cross-employer member roster ----

router.get('/members', (req, res) => {
  const q = (req.query.q || '').trim();
  let rows;
  if (q) {
    const like = `%${q}%`;
    rows = db
      .prepare(
        `SELECT members.id, members.name, members.email, members.phone, members.status,
                members.employer_id, members.program_start_date, members.signup_token,
                employers.name as employer_name, employers.is_direct_consumer
         FROM members JOIN employers ON employers.id = members.employer_id
         WHERE members.name LIKE ? OR members.email LIKE ? OR members.phone LIKE ?
         ORDER BY members.created_at DESC LIMIT 200`
      )
      .all(like, like, like);
  } else {
    rows = db
      .prepare(
        `SELECT members.id, members.name, members.email, members.phone, members.status,
                members.employer_id, members.program_start_date, members.signup_token,
                employers.name as employer_name, employers.is_direct_consumer
         FROM members JOIN employers ON employers.id = members.employer_id
         ORDER BY members.created_at DESC LIMIT 200`
      )
      .all();
  }
  res.json(rows);
});

router.patch('/members/:id', (req, res) => {
  const member = db.prepare('SELECT * FROM members WHERE id = ?').get(req.params.id);
  if (!member) return res.status(404).json({ error: 'not found' });

  const { employer_id, status } = req.body || {};
  if (employer_id) {
    const employer = db.prepare('SELECT id FROM employers WHERE id = ?').get(employer_id);
    if (!employer) return res.status(400).json({ error: 'employer_id does not exist' });
  }

  db.prepare('UPDATE members SET employer_id = COALESCE(?, employer_id), status = COALESCE(?, status) WHERE id = ?').run(
    employer_id || null,
    status || null,
    member.id
  );

  if (employer_id && employer_id !== member.employer_id) {
    db.prepare(`INSERT INTO engagements (id, member_id, type, summary) VALUES (?, ?, 'admin', ?)`).run(
      nanoid(),
      member.id,
      `Reassigned to a different group by staff (${req.staffUser.name})`
    );
  }

  res.json({ ok: true });
});

// Manually invite someone who isn't coming through the Remedora checkout —
// e.g. a phone signup, a walk-in, or fixing a person Remedora never sent a
// webhook for. Creates the member record and sends the same welcome link
// the checkout webhook sends, immediately.
router.post('/members', async (req, res) => {
  const { name, email, phone, employer_id } = req.body || {};
  if (!name || !name.trim()) return res.status(400).json({ error: 'name is required' });
  if (!email && !phone) return res.status(400).json({ error: 'email or phone is required' });

  let resolvedEmployerId = employer_id || DIRECT_CONSUMER_EMPLOYER_ID;
  const employer = db.prepare('SELECT id FROM employers WHERE id = ?').get(resolvedEmployerId);
  if (!employer) return res.status(400).json({ error: 'employer_id does not exist' });

  const id = nanoid();
  const signup_token = nanoid(24);
  const program_start_date = new Date().toISOString().slice(0, 10);

  db.prepare(
    `INSERT INTO members (id, employer_id, name, email, phone, program_start_date, status, signup_token)
     VALUES (?, ?, ?, ?, ?, ?, 'active', ?)`
  ).run(id, resolvedEmployerId, name.trim(), email || null, phone || null, program_start_date, signup_token);

  const { link, results } = await sendWelcomeLink({ req, name: name.trim(), email, phone, signupToken: signup_token });

  db.prepare(`INSERT INTO engagements (id, member_id, type, summary) VALUES (?, ?, 'signup', ?)`).run(
    nanoid(),
    id,
    `Manually invited by staff (${req.staffUser.name})`
  );

  res.json({ member_id: id, employer_id: resolvedEmployerId, link, notifications: results });
});

// Resend an existing member's (unchanged) signup link — e.g. the original
// text/email never arrived or they lost it.
router.post('/members/:id/resend', async (req, res) => {
  const member = db.prepare('SELECT * FROM members WHERE id = ?').get(req.params.id);
  if (!member) return res.status(404).json({ error: 'not found' });
  if (!member.email && !member.phone) return res.status(400).json({ error: 'member has no email or phone on file' });

  const { link, results } = await sendWelcomeLink({
    req,
    name: member.name,
    email: member.email,
    phone: member.phone,
    signupToken: member.signup_token,
  });
  res.json({ link, notifications: results });
});

// ---- Staff accounts ----

router.get('/staff', (req, res) => {
  res.json(db.prepare('SELECT id, name, email, created_at FROM admin_users ORDER BY created_at ASC').all());
});

router.post('/staff', async (req, res) => {
  const { name, email, password } = req.body || {};
  if (!name || !email) return res.status(400).json({ error: 'Name and email are required.' });
  if (password && password.length < 8) return res.status(400).json({ error: 'A temporary password must be at least 8 characters.' });

  const existing = db.prepare('SELECT id FROM admin_users WHERE lower(email) = lower(?)').get(email.trim());
  if (existing) return res.status(409).json({ error: 'An account with that email already exists.' });

  const user = { id: nanoid(), name: name.trim(), email: email.trim() };
  // No password given: store an unusable random one; they set their own from the invite.
  const initial = password || crypto.randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO admin_users (id, name, email, password_hash) VALUES (?, ?, ?, ?)').run(user.id, user.name, user.email, hashPassword(initial));

  let invite = { sent: false };
  try {
    invite = await sendStaffInvite(req, user, req.staffUser?.name);
  } catch (err) {
    invite = { sent: false, error: err.message };
  }
  res.json({ ...user, invite: { sent: !!invite.sent, simulated: !!invite.simulated, error: invite.error ? 'Email could not be sent.' : undefined } });
});

// Re-send the invite (a fresh set-password link) to an existing staff member.
router.post('/staff/:id/invite', async (req, res) => {
  const user = db.prepare('SELECT id, name, email FROM admin_users WHERE id = ?').get(req.params.id);
  if (!user) return res.status(404).json({ error: 'Staff account not found.' });
  let invite;
  try {
    invite = await sendStaffInvite(req, user, req.staffUser?.name);
  } catch (err) {
    invite = { sent: false, error: err.message };
  }
  if (!invite.sent && !invite.simulated) return res.status(502).json({ error: 'The invite email could not be sent. Check SendGrid.' });
  res.json({ ok: true, email: user.email, simulated: !!invite.simulated });
});

module.exports = router;
