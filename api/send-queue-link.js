import { createHash, timingSafeEqual } from 'node:crypto';

const SUPABASE_URL = 'https://ppffrufhxitjpebkexjz.supabase.co';
// Public (publishable) key, the same one the receptionist page uses. It is not a secret.
const SUPABASE_PUBLIC_KEY = 'sb_publishable_yQwm3d09oQ53pMPH9kPefA_XxGqt3rg';
const DEFAULT_STATUS_BASE_URL = 'https://atlas-app-iota-weld.vercel.app/queue-status';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_RE = /^[0-9a-f]{64}$/;

function escapeHtml(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, ch => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[ch]);
}

function maskEmail(email) {
  const [local, domain] = String(email).split('@');
  if (!domain) return '***';
  return (local ? local[0] : '') + '***@' + domain;
}

function sameHash(a, b) {
  const x = Buffer.from(String(a || ''), 'utf8');
  const y = Buffer.from(String(b || ''), 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const { queueEntryId, token } = req.body || {};
  if (!queueEntryId || !UUID_RE.test(queueEntryId) || !token || !TOKEN_RE.test(token)) {
    console.warn('[queue-link] rejected: bad request body');
    return res.status(400).json({ error: 'A valid queue entry and link token are required.' });
  }

  const authHeader = String(req.headers && req.headers.authorization || '');
  const accessToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!accessToken) {
    console.warn('[queue-link] rejected: no sign-in token sent');
    return res.status(401).json({ error: 'Please sign in again.' });
  }

  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const resendKey = process.env.RESEND_API_KEY;
  if (!serviceKey || !resendKey) {
    console.error('[queue-link] Missing configuration');
    return res.status(500).json({ error: 'Required email service configuration is missing.' });
  }
  const svc = { apikey: serviceKey, Authorization: 'Bearer ' + serviceKey };

  try {
    // 1. Who is calling? Must be a signed-in, active receptionist or practice administrator.
    const userResp = await fetch(SUPABASE_URL + '/auth/v1/user', {
      headers: { apikey: serviceKey, Authorization: 'Bearer ' + accessToken }
    });
    if (!userResp.ok) {
      console.warn('[queue-link] rejected: sign-in not accepted', { status: userResp.status });
      return res.status(401).json({ error: 'Please sign in again.' });
    }
    const user = await userResp.json();
    if (!user || !user.id) {
      console.warn('[queue-link] rejected: no user in sign-in response');
      return res.status(401).json({ error: 'Please sign in again.' });
    }

    const roleResp = await fetch(SUPABASE_URL + '/rest/v1/staff_roles?user_id=eq.' + encodeURIComponent(user.id)
      + '&is_active=eq.true&role=in.(receptionist,practice_administrator)&select=practice_id,location_id&limit=1', { headers: svc });
    const roleRows = await roleResp.json();
    if (!roleResp.ok || !Array.isArray(roleRows) || roleRows.length === 0) {
      console.warn('[queue-link] rejected: no active receptionist or administrator role', { status: roleResp.status, rows: Array.isArray(roleRows) ? roleRows.length : 'n/a' });
      return res.status(403).json({ error: 'You do not have access to do this.' });
    }
    const staff = roleRows[0];

    // 2. The queue entry must belong to that practice (and location, if the role has one).
    // It is read as the signed-in receptionist, so the database's own access rules apply.
    const asUser = { apikey: process.env.SUPABASE_PUBLIC_KEY || SUPABASE_PUBLIC_KEY, Authorization: 'Bearer ' + accessToken };
    const entryResp = await fetch(SUPABASE_URL + '/rest/v1/queue_entries?id=eq.' + encodeURIComponent(queueEntryId)
      + '&select=id,practice_id,location_id,status,token_hash,expires_at,patients(first_name,email),practices(name)&limit=1', { headers: asUser });
    const entryRows = await entryResp.json();
    if (!entryResp.ok || !Array.isArray(entryRows) || entryRows.length === 0) {
      console.warn('[queue-link] rejected: queue entry not found', { queueEntryId, status: entryResp.status, rows: Array.isArray(entryRows) ? entryRows.length : 'n/a' });
      return res.status(404).json({ error: 'Queue entry not found.' });
    }
    const entry = entryRows[0];
    if (entry.practice_id !== staff.practice_id || (staff.location_id && entry.location_id !== staff.location_id)) {
      console.warn('[queue-link] rejected: entry is outside this staff member\'s practice or location', { queueEntryId, samePractice: entry.practice_id === staff.practice_id });
      return res.status(403).json({ error: 'You do not have access to do this.' });
    }
    if (!['waiting', 'called', 'with_practitioner', 'stepped_away'].includes(entry.status)
        || (entry.expires_at && new Date(entry.expires_at) <= new Date())) {
      console.warn('[queue-link] rejected: entry not active or expired', { queueEntryId, status: entry.status, expired: !!(entry.expires_at && new Date(entry.expires_at) <= new Date()) });
      return res.status(409).json({ error: 'This patient is no longer in the queue.' });
    }

    // 3. The token sent must be the one this entry currently holds.
    const tokenHash = createHash('sha256').update(token).digest('hex');
    if (!sameHash(tokenHash, entry.token_hash)) {
      console.warn('[queue-link] rejected: link token does not match the entry', { queueEntryId, hasStoredHash: !!entry.token_hash });
      return res.status(403).json({ error: 'This link is no longer current.' });
    }

    // 4. Recipient.
    const patient = entry.patients;
    const recipient = String(patient && patient.email || '').trim().toLowerCase();
    if (!recipient) console.warn('[queue-link] rejected: no email on patient', { queueEntryId });
    if (!recipient) return res.status(422).json({ sent: false, reason: 'no_email', error: 'No email address is saved for this patient.' });

    // 5. Sender. Until a domain is verified in Resend, only the test recipient can receive mail.
    const verifiedFrom = String(process.env.QUEUE_LINK_FROM || '').trim();
    const testRecipient = String(process.env.QUEUE_LINK_TEST_RECIPIENT || '').trim().toLowerCase();
    let from = '';
    if (verifiedFrom) from = verifiedFrom;
    else if (testRecipient && recipient === testRecipient) from = 'Atlas <onboarding@resend.dev>';
    else {
      console.warn('[queue-link] not sent: no verified sender and recipient is not the test recipient', { queueEntryId });
      return res.status(200).json({ sent: false, reason: 'not_configured' });
    }

    const base = String(process.env.QUEUE_STATUS_BASE_URL || DEFAULT_STATUS_BASE_URL).replace(/\/+$/, '');
    const link = base + '/?token=' + token;
    const practiceName = entry.practices && entry.practices.name ? entry.practices.name : 'your practice';
    const firstName = patient && patient.first_name ? patient.first_name : '';

    const html = '<div style="font-family:Arial,sans-serif;max-width:480px;margin:0 auto;color:#1E293B;">'
      + '<h2 style="color:#2563EB;">Your queue status</h2>'
      + '<p>Hi ' + escapeHtml(firstName) + ',</p>'
      + '<p>You are checked in at ' + escapeHtml(practiceName) + '. Use this link to see where you are in the queue:</p>'
      + '<p><a href="' + escapeHtml(link) + '" style="display:inline-block;background:#2563EB;color:#ffffff;padding:12px 20px;border-radius:8px;text-decoration:none;">See my queue status</a></p>'
      + '<p style="color:#64748B;font-size:13px;">If the button does not work, copy this address into your browser:<br>' + escapeHtml(link) + '</p>'
      + '<p style="color:#64748B;font-size:13px;">The link works for today only. Please do not share it.</p></div>';
    const text = 'Hi ' + firstName + ',\n\nYou are checked in at ' + practiceName + '. Use this link to see where you are in the queue:\n'
      + link + '\n\nThe link works for today only. Please do not share it.';

    const sendResp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + resendKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to: [recipient], subject: 'Your queue status link', html, text })
    });
    const sendData = await sendResp.json().catch(() => ({}));
    if (!sendResp.ok) {
      console.error('[queue-link] Resend rejected the email', { queueEntryId, status: sendResp.status, message: sendData && sendData.message });
      return res.status(502).json({ sent: false, reason: 'provider_rejected' });
    }
    console.log('[queue-link] Email accepted by provider', { queueEntryId, providerMessageId: sendData.id });
    return res.status(200).json({ sent: true, maskedEmail: maskEmail(recipient) });
  } catch (err) {
    console.error('[queue-link] Unexpected error', { queueEntryId, message: err && err.message });
    return res.status(500).json({ sent: false, reason: 'error' });
  }
}