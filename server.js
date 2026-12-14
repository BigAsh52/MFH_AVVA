require('dotenv').config();
const express = require('express');
const path = require('path');

require('./db'); // ensures schema exists
const { attachStaffUser, requireStaffAuth, requireStaffAuthPage } = require('./lib/auth');

const app = express();

// Keep the raw request body around for webhook signature verification
// (Remedora signs the exact bytes received, not the re-serialized JSON).
app.use(
  express.json({
    verify: (req, res, buf) => {
      req.rawBody = buf;
    },
  })
);

// Reads the staff session cookie (if any) onto req.staffUser for every
// request. Doesn't reject anything by itself — requireStaffAuth /
// requireStaffAuthPage below do that where it's actually needed.
app.use(attachStaffUser);

app.use('/api/checkout', require('./routes/checkout'));
app.use('/api/members', require('./routes/members'));
app.use('/api/engagement', require('./routes/engagement'));
app.use('/api/coach', require('./routes/coach'));
app.use('/api/employer', requireStaffAuth, require('./routes/employer'));
app.use('/api/staff-engagement', requireStaffAuth, require('./routes/staffEngagement'));
app.use('/api/admin', require('./routes/admin'));
app.use('/api/photos', require('./routes/photos'));
app.use('/internal', require('./routes/internal'));

// Per-member manifest for "Add to Home Screen". On iPhone, an app saved to
// the Home Screen gets its own storage, separate from Safari, so it doesn't
// know who the member is. Putting the member's own welcome-link code in the
// manifest's start_url means the saved app opens straight into their account.
const BASE_MANIFEST = require('./public/member/manifest.json');
app.get('/app/manifest.json', (req, res) => {
  const t = typeof req.query.t === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(req.query.t) ? req.query.t : null;
  const manifest = t ? { ...BASE_MANIFEST, start_url: `/app/welcome.html?t=${t}` } : BASE_MANIFEST; // base has no start_url: the saved page's own address (with ?t=) is used
  res.set('Cache-Control', 'no-store');
  res.type('application/manifest+json').send(JSON.stringify(manifest));
});
app.use('/app', express.static(path.join(__dirname, 'public/member')));

// The login page has to be reachable without a session (it's how you get
// one), so it's served explicitly before the guarded /admin and /employer
// static mounts below rather than living inside either protected tree.
app.get('/admin/login.html', (req, res) => {
  res.sendFile(path.join(__dirname, 'public/admin/login.html'));
});
app.get('/admin/reset-password.html', (req, res) => {
  res.sendFile(path.join(__dirname, 'public/admin/reset-password.html'));
});

app.use('/admin', requireStaffAuthPage('/admin/login.html'), express.static(path.join(__dirname, 'public/admin')));
app.use('/employer', requireStaffAuthPage('/admin/login.html'), express.static(path.join(__dirname, 'public/employer')));
app.use('/staff', requireStaffAuthPage('/admin/login.html'), express.static(path.join(__dirname, 'public/staff')));

app.use('/', express.static(path.join(__dirname, 'public/site')));

app.get('/', (req, res) => {
  res.redirect('/get-app.html');
});

app.get('/health', (req, res) => res.json({ ok: true }));

const PORT = process.env.PORT || 3210;
app.listen(PORT, () => {
  console.log(`Avva (by MedFit) running at http://localhost:${PORT}`);
  console.log(`  Member app:       http://localhost:${PORT}/app/`);
  console.log(`  Employer console: http://localhost:${PORT}/employer/`);
  console.log(`  Staff engagement: http://localhost:${PORT}/staff/`);
});
