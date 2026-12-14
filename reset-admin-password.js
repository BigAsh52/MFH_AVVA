// Reset a staff account's password from the command line (there's no
// "forgot password" link in the admin panel). Also signs that account out
// everywhere by clearing its sessions.
//
// Usage (Render: MFH_AVVA > Shell, or locally):
//   node reset-admin-password.js james@medfit.health 'new password here'
// Use single quotes around the password so characters like ! or $ aren't
// changed by the shell.

require('dotenv').config();
const db = require('./db');
const { hashPassword } = require('./lib/auth');

const [, , email, password] = process.argv;

if (!email || !password) {
  console.error("Usage: node reset-admin-password.js email@example.com 'new password'");
  process.exit(1);
}
if (password.length < 8) {
  console.error('Password must be at least 8 characters.');
  process.exit(1);
}

const user = db.prepare('SELECT id, name FROM admin_users WHERE lower(email) = lower(?)').get(email.trim());
if (!user) {
  const all = db.prepare('SELECT email FROM admin_users ORDER BY email').all().map((r) => r.email);
  console.error(`No staff account found for ${email}. Existing staff emails: ${all.join(', ') || '(none)'}`);
  process.exit(1);
}

db.prepare('UPDATE admin_users SET password_hash = ? WHERE id = ?').run(hashPassword(password), user.id);
try {
  db.prepare('DELETE FROM sessions WHERE admin_user_id = ?').run(user.id);
} catch (e) {
  // Older schema without that column: sessions simply expire on their own.
}
console.log(`Password updated for ${user.name} <${email.trim()}>. Sign in at /admin/login.html.`);
