const crypto = require('crypto');
const { prisma } = require('../lib/db');
const { sendCheckoutReminder } = require('../lib/email');

// Recuperação de checkout abandonado.
// - POST ?action=save     salva o lead quando a pessoa preenche um e-mail válido no checkout
// - GET  ?action=prefill  devolve nome/e-mail para o link do lembrete (#checkout?r=<token>)
// - GET  /api/leads       envia os lembretes (Vercel Cron diário, exige CRON_SECRET)
// Os lembretes também são processados de carona no "save", para não depender
// só do cron (no plano Hobby a Vercel roda cron no máximo 1 vez por dia).

const REMIND_AFTER_MS = 60 * 60 * 1000;      // 60 minutos sem pagar
const MAX_AGE_MS = 48 * 60 * 60 * 1000;      // não manda lembrete para lead com mais de 48h
const PREFILL_VALID_MS = 14 * 24 * 60 * 60 * 1000;

const hits = new Map();
function rateLimited(key, max, windowMs = 15 * 60 * 1000) {
  const now = Date.now();
  const rec = hits.get(key);
  if (!rec || now - rec.t > windowMs) { hits.set(key, { t: now, n: 1 }); return false; }
  rec.n += 1;
  return rec.n > max;
}
const clientIp = req => String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim() || 'ip';
const str = (v, max = 200) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'src', 'sck', 'fbclid'];
function cleanUtm(u) {
  if (!u || typeof u !== 'object') return null;
  const out = {};
  for (const k of UTM_KEYS) { const v = str(u[k]); if (v) out[k] = v; }
  return Object.keys(out).length ? out : null;
}
const validEmail = e => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e) && e.length <= 200;

async function saveLead(req, res) {
  if (rateLimited('lead:' + clientIp(req), 30)) return res.status(200).json({ ok: false });
  const body = req.body || {};
  const email = String(body.email || '').trim().toLowerCase();
  if (!validEmail(email)) return res.status(400).json({ error: 'E-mail inválido.' });
  const name = str(String(body.name || '').replace(/\s+/g, ' '), 120);
  const includeAi = body.includeAi === true;
  const utm = cleanUtm(body.utm);

  const user = await prisma.user.findUnique({ where: { email }, select: { hasAccess: true } });
  if (!(user && user.hasAccess)) {
    await prisma.checkoutLead.upsert({
      where: { email },
      create: { email, name, includeAi, utm: utm || undefined, token: crypto.randomBytes(24).toString('base64url') },
      update: { ...(name ? { name } : {}), includeAi, ...(utm ? { utm } : {}), lastSeenAt: new Date() }
    });
  }
  await sweepThrottled(req);
  return res.status(200).json({ ok: true });
}

async function prefill(req, res) {
  if (rateLimited('prefill:' + clientIp(req), 20)) return res.status(429).json({ error: 'Muitas tentativas.' });
  const r = String(req.query.r || '');
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(r)) return res.status(404).json({ error: 'Link inválido.' });
  const lead = await prisma.checkoutLead.findUnique({ where: { token: r } });
  const base = lead && (lead.reminderSentAt || lead.createdAt);
  if (!lead || Date.now() - base.getTime() > PREFILL_VALID_MS) return res.status(404).json({ error: 'Link vencido.' });
  return res.status(200).json({ name: lead.name, email: lead.email, includeAi: lead.includeAi, utm: lead.utm || null });
}

// Envia no máximo um lembrete por e-mail, só para quem não pagou.
async function sweep(req, limit) {
  const out = { checked: 0, sent: 0, converted: 0, deferred: 0, failed: 0 };
  if (!process.env.RESEND_API_KEY) return { ...out, skipped: 'sem RESEND_API_KEY' };
  const now = Date.now();
  const leads = await prisma.checkoutLead.findMany({
    where: { reminderSentAt: null, convertedAt: null, lastSeenAt: { lte: new Date(now - REMIND_AFTER_MS), gte: new Date(now - MAX_AGE_MS) } },
    orderBy: { lastSeenAt: 'asc' },
    take: limit
  });
  for (const lead of leads) {
    out.checked++;
    const user = await prisma.user.findUnique({
      where: { email: lead.email },
      select: { hasAccess: true, payments: { orderBy: { createdAt: 'desc' }, take: 1, select: { status: true, createdAt: true } } }
    });
    if (user && user.hasAccess) {
      await prisma.checkoutLead.update({ where: { id: lead.id }, data: { convertedAt: new Date() } });
      out.converted++;
      continue;
    }
    // Pagamento gerado há pouco (Pix vale 30 min, cartão pode estar em análise): espera a próxima rodada.
    const last = user && user.payments[0];
    if (last && (last.status === 'approved' || now - last.createdAt.getTime() < 45 * 60 * 1000)) { out.deferred++; continue; }

    const claim = await prisma.checkoutLead.updateMany({ where: { id: lead.id, reminderSentAt: null }, data: { reminderSentAt: new Date() } });
    if (claim.count !== 1) continue;
    try {
      await sendCheckoutReminder(lead, req);
      out.sent++;
    } catch (err) {
      out.failed++;
      console.error('[LEMBRETE CHECKOUT] falha no envio:', err && err.message ? err.message : 'erro');
      await prisma.checkoutLead.update({ where: { id: lead.id }, data: { reminderSentAt: null } }).catch(() => {});
    }
  }
  return out;
}

let lastSweep = 0;
async function sweepThrottled(req) {
  if (Date.now() - lastSweep < 2 * 60 * 1000) return;
  lastSweep = Date.now();
  try { await sweep(req, 5); } catch (err) { console.error('[LEMBRETE CHECKOUT] erro na rodada:', err && err.message ? err.message : 'erro'); }
}

async function cron(req, res) {
  const secret = process.env.CRON_SECRET;
  const auth = String(req.headers.authorization || '');
  const ok = secret && auth.length === secret.length + 7 &&
    crypto.timingSafeEqual(Buffer.from(auth), Buffer.from('Bearer ' + secret));
  if (!ok) return res.status(401).json({ error: 'Não autorizado.' });
  return res.status(200).json(await sweep(req, 100));
}

module.exports = async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(200).end();
  const { action } = req.query;
  try {
    if (req.method === 'POST' && action === 'save') return await saveLead(req, res);
    if (req.method === 'GET' && action === 'prefill') return await prefill(req, res);
    if (req.method === 'GET' && (!action || action === 'cron')) return await cron(req, res);
    return res.status(400).json({ error: 'Ação inválida.' });
  } catch (err) {
    console.error('[LEADS ERROR]', err && err.message ? err.message : 'erro');
    return res.status(500).json({ error: 'Erro ao salvar.' });
  }
};
