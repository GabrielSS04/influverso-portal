const { MercadoPagoConfig, Payment, Preference } = require('mercadopago');
const crypto = require('crypto');
const { prisma } = require('../lib/db');
const { verifyToken, signToken, signPurpose, verifyPurpose } = require('../lib/auth');
const { sendAccessEmail, appUrl } = require('../lib/email');
const { sendMetaPurchase, sendUtmify, safe, productTitle } = require('../lib/tracking');

const PRICE_MAPA = 24.9;
const PRICE_VERSIA = 14.9;
const PIX_MINUTES = 30;

function getMPClient() {
  if (!process.env.MP_ACCESS_TOKEN) throw new Error('MP_ACCESS_TOKEN não configurado.');
  return new MercadoPagoConfig({ accessToken: process.env.MP_ACCESS_TOKEN });
}

const hits = new Map();
function rateLimited(key, max, windowMs = 15 * 60 * 1000) {
  const now = Date.now();
  const rec = hits.get(key);
  if (!rec || now - rec.t > windowMs) { hits.set(key, { t: now, n: 1 }); return false; }
  rec.n += 1;
  return rec.n > max;
}

const clientIp = req => String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim() || null;
const str = (v, max = 300) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'src', 'sck', 'fbclid'];
function cleanUtm(u) {
  if (!u || typeof u !== 'object') return null;
  const out = {};
  for (const k of UTM_KEYS) { const v = str(u[k], 200); if (v) out[k] = v; }
  return Object.keys(out).length ? out : null;
}
function trackingFields(req, body) {
  return {
    utm: cleanUtm(body.utm) || undefined,
    fbp: str(body.fbp, 120),
    fbc: str(body.fbc, 250),
    clientIp: clientIp(req),
    userAgent: str(req.headers['user-agent'], 500),
    eventSourceUrl: str(body.url, 500)
  };
}

const publicUser = u => ({
  id: u.id, name: u.name, email: u.email, hasPassword: !!u.passwordHash,
  hasAccess: u.hasAccess, hasBumpAgenda: u.hasBumpAgenda, hasAiAddon: u.hasAiAddon,
  progressState: u.progressState, avatarUrl: u.avatarUrl, phone: u.phone, niche: u.niche, bio: u.bio,
  city: u.city, socialUrl: u.socialUrl, objective: u.objective, followers: u.followers
});

// Data no formato aceito pelo Mercado Pago (com fuso explícito).
const mpDate = d => d.toISOString().replace('Z', '-00:00');

class HttpError extends Error { constructor(status, msg, extra) { super(msg); this.status = status; this.extra = extra; } }

// Compra principal: acha ou cria o cliente pelo e-mail, sem senha.
async function resolveBuyer(body) {
  const name = String(body.name || '').trim().replace(/\s+/g, ' ').slice(0, 120);
  const email = String(body.email || '').trim().toLowerCase();
  if (name.length < 2) throw new HttpError(400, 'Digite seu nome.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) throw new HttpError(400, 'Confira o seu e-mail.');
  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing && existing.hasAccess) {
    throw new HttpError(409, 'Este e-mail já tem acesso ao Mapa. Entre na sua conta para continuar.', { hasAccess: true });
  }
  if (existing) return prisma.user.update({ where: { id: existing.id }, data: { name } });
  return prisma.user.create({ data: { name, email } });
}

// Venda da Versia avulsa para quem já é aluno (exige login).
async function resolveAddonBuyer(req) {
  const decoded = verifyToken(req);
  if (!decoded) throw new HttpError(401, 'Entre na sua conta para adicionar a Versia.');
  const user = await prisma.user.findUnique({ where: { id: decoded.userId } });
  if (!user) throw new HttpError(404, 'Conta não encontrada.');
  if (!user.hasAccess) throw new HttpError(403, 'Conclua o acesso ao Mapa antes de adicionar a Versia.');
  if (user.hasAiAddon) throw new HttpError(400, 'Você já tem a Versia.');
  return user;
}

function isIdentificationError(err) {
  const txt = JSON.stringify([err?.message, err?.cause, err?.error]).toLowerCase();
  return /identification|cpf|payer\.identification|2067|invalid user identification/.test(txt);
}

async function createPix(req, res) {
  if (rateLimited('pix:' + clientIp(req), 12)) throw new HttpError(429, 'Muitas tentativas. Aguarde alguns minutos.');
  const body = req.body || {};
  const addon = body.addon === true;
  const user = addon ? await resolveAddonBuyer(req) : await resolveBuyer(body);
  // A Versia vem incluída no Mapa: o pedido é sempre R$ 24,90 e não há mais adicional pago.
  // includeAi fica false para manter o nome e o id do produto na Meta e na UTMify.
  const includeAi = addon;
  const amount = addon ? PRICE_VERSIA : PRICE_MAPA;
  const cpf = String(body.cpf || '').replace(/\D/g, '');
  if (body.cpf && cpf.length !== 11) throw new HttpError(400, 'CPF inválido (11 dígitos).');
  if (cpf) await prisma.user.update({ where: { id: user.id }, data: { cpf } });

  const dbPayment = await prisma.payment.create({
    data: { userId: user.id, method: addon ? 'ai-addon' : 'pix', status: 'pending', amount, includeAi, ...trackingFields(req, body) }
  });

  const parts = user.name.trim().split(' ');
  const payer = { email: user.email, first_name: parts[0] || 'Criador', last_name: parts.slice(1).join(' ') || 'InfluVerso' };
  if (cpf || user.cpf) payer.identification = { type: 'CPF', number: cpf || user.cpf };
  const expiresAt = new Date(Date.now() + PIX_MINUTES * 60 * 1000);

  let mp;
  try {
    mp = await new Payment(getMPClient()).create({
      body: {
        transaction_amount: amount,
        description: productTitle(dbPayment),
        payment_method_id: 'pix',
        statement_descriptor: 'INFLUVERSO',
        date_of_expiration: mpDate(expiresAt),
        payer,
        external_reference: dbPayment.id,
        notification_url: `${appUrl(req)}/api/mercadopago?action=webhook`,
        metadata: { payment_id: dbPayment.id, user_id: user.id, include_ai: includeAi, addon }
      },
      requestOptions: { idempotencyKey: dbPayment.id }
    });
  } catch (err) {
    await prisma.payment.update({ where: { id: dbPayment.id }, data: { status: 'error' } });
    if (!payer.identification && isIdentificationError(err)) {
      throw new HttpError(422, 'Para gerar o Pix, o Mercado Pago pede o seu CPF.', { needCpf: true });
    }
    console.error('[MP PIX ERROR]', err);
    throw new HttpError(502, 'Não foi possível gerar o Pix agora. Tente de novo em instantes.');
  }

  const tx = mp.point_of_interaction?.transaction_data || {};
  const saved = await prisma.payment.update({
    where: { id: dbPayment.id },
    data: { mpPaymentId: String(mp.id), pixQrCode: tx.qr_code || null, pixQrBase64: tx.qr_code_base64 || null, pixExpiresAt: expiresAt }
  });
  await safe('UTMIFY', () => sendUtmify(saved, user, 'waiting_payment'));

  return res.status(200).json({
    paymentId: saved.id,
    checkoutToken: signPurpose('checkout', { paymentId: saved.id }, '2d'),
    amount,
    qrCode: tx.qr_code,
    qrBase64: tx.qr_code_base64,
    expiresAt: expiresAt.toISOString()
  });
}

async function createCardCheckout(req, res) {
  if (rateLimited('card:' + clientIp(req), 12)) throw new HttpError(429, 'Muitas tentativas. Aguarde alguns minutos.');
  const body = req.body || {};
  const addon = body.addon === true;
  const user = addon ? await resolveAddonBuyer(req) : await resolveBuyer(body);
  // A Versia vem incluída no Mapa: o pedido é sempre R$ 24,90 e não há mais adicional pago.
  // includeAi fica false para manter o nome e o id do produto na Meta e na UTMify.
  const includeAi = addon;
  const amount = addon ? PRICE_VERSIA : PRICE_MAPA;

  const dbPayment = await prisma.payment.create({
    data: { userId: user.id, method: addon ? 'ai-addon' : 'checkout-pro', status: 'pending', amount, includeAi, ...trackingFields(req, body) }
  });
  const parts = user.name.trim().split(' ');
  const base = appUrl(req);
  const back = addon ? `${base}/#app?retorno=1` : `${base}/#checkout?retorno=1`;
  const pref = await new Preference(getMPClient()).create({
    body: {
      items: [{ id: dbPayment.id, title: productTitle(dbPayment), quantity: 1, unit_price: amount, currency_id: 'BRL' }],
      payer: { email: user.email, name: parts[0] || 'Criador', surname: parts.slice(1).join(' ') || 'InfluVerso' },
      payment_methods: { excluded_payment_types: [{ id: 'ticket' }, { id: 'bank_transfer' }], installments: 1 },
      statement_descriptor: 'INFLUVERSO',
      external_reference: dbPayment.id,
      notification_url: `${base}/api/mercadopago?action=webhook`,
      back_urls: { success: back, pending: back, failure: back },
      auto_return: 'approved',
      metadata: { payment_id: dbPayment.id, user_id: user.id, include_ai: includeAi, addon }
    }
  });
  const isTest = process.env.MP_ACCESS_TOKEN.startsWith('TEST-');
  return res.status(200).json({
    paymentId: dbPayment.id,
    checkoutToken: signPurpose('checkout', { paymentId: dbPayment.id }, '2d'),
    amount,
    checkoutUrl: isTest && pref.sandbox_init_point ? pref.sandbox_init_point : pref.init_point
  });
}

// Libera o acesso uma única vez por pagamento (idempotente) e dispara e-mail e rastreamento.
async function approvePayment(dbPay, mpId, req) {
  const data = { status: 'approved' };
  if (!dbPay.mpPaymentId && mpId) data.mpPaymentId = String(mpId);
  const r = await prisma.payment.updateMany({ where: { id: dbPay.id, status: { not: 'approved' } }, data });
  if (r.count === 0) return;

  const addon = dbPay.method === 'ai-addon';
  const user = await prisma.user.update({
    where: { id: dbPay.userId },
    // Toda compra do Mapa libera a Versia junto (incluída no mesmo preço).
    data: addon ? { hasAiAddon: true } : { hasAccess: true, emailVerified: true, hasAiAddon: true }
  });
  const payment = await prisma.payment.findUnique({ where: { id: dbPay.id } });

  const [mail, meta, utm] = await Promise.all([
    addon ? null : safe('EMAIL', () => sendAccessEmail(user, req)),
    safe('META CAPI', () => sendMetaPurchase(payment, user)),
    safe('UTMIFY', () => sendUtmify(payment, user, 'paid'))
  ]);
  const now = new Date();
  await prisma.payment.update({
    where: { id: dbPay.id },
    data: {
      accessEmailAt: mail && mail.sent ? now : undefined,
      metaSentAt: meta && meta.ok ? now : undefined,
      utmifyPaidAt: utm && utm.ok ? now : undefined
    }
  });
}

// Reembolso ou chargeback: retira o que aquele pagamento liberou.
async function revokePayment(dbPay, mpStatus) {
  const status = mpStatus === 'charged_back' ? 'charged_back' : 'refunded';
  const r = await prisma.payment.updateMany({ where: { id: dbPay.id, status: 'approved' }, data: { status } });
  if (r.count === 0) return;
  const addon = dbPay.method === 'ai-addon';
  const user = await prisma.user.update({
    where: { id: dbPay.userId },
    data: addon ? { hasAiAddon: false } : { hasAccess: false, ...(dbPay.includeAi ? { hasAiAddon: false } : {}) }
  });
  await safe('UTMIFY', () => sendUtmify(dbPay, user, status === 'charged_back' ? 'chargedback' : 'refunded'));
}

async function findDbPayment(mpInfo, dataId) {
  let dbPay = await prisma.payment.findUnique({ where: { mpPaymentId: String(dataId) } });
  if (!dbPay && mpInfo.metadata?.payment_id) dbPay = await prisma.payment.findUnique({ where: { id: String(mpInfo.metadata.payment_id) } });
  if (!dbPay && mpInfo.external_reference) {
    dbPay = await prisma.payment.findUnique({ where: { id: String(mpInfo.external_reference) } });
    // pagamentos antigos usavam o id do usuário como external_reference
    if (!dbPay) {
      dbPay = await prisma.payment.findFirst({
        where: { userId: String(mpInfo.external_reference), status: 'pending', method: { in: ['checkout-pro', 'ai-addon'] } },
        orderBy: { createdAt: 'desc' }
      });
    }
  }
  return dbPay;
}

// Consulta o Mercado Pago quando o webhook ainda não chegou.
async function refreshFromMP(dbPay, req) {
  const api = new Payment(getMPClient());
  let info = null;
  if (dbPay.mpPaymentId) {
    info = await api.get({ id: dbPay.mpPaymentId });
  } else {
    const found = await api.search({ options: { external_reference: dbPay.id, sort: 'date_created', criteria: 'desc' } });
    info = (found.results || []).find(p => p.status === 'approved') || (found.results || [])[0] || null;
  }
  if (!info) return dbPay.status;
  if (info.status === 'approved') { await approvePayment(dbPay, info.id, req); return 'approved'; }
  if (['cancelled', 'rejected', 'expired'].includes(info.status) && dbPay.status === 'pending' && dbPay.mpPaymentId) {
    await prisma.payment.update({ where: { id: dbPay.id }, data: { status: info.status } });
  }
  return info.status;
}

async function paymentStatus(req, res) {
  const viaToken = verifyPurpose('checkout', req.query.t);
  const decoded = viaToken ? null : verifyToken(req);
  const id = viaToken ? viaToken.paymentId : req.query.paymentId;
  if (!id || (!viaToken && !decoded)) throw new HttpError(401, 'Não autenticado.');
  let dbPay = await prisma.payment.findUnique({ where: { id: String(id) } });
  if (!dbPay || (decoded && dbPay.userId !== decoded.userId)) throw new HttpError(404, 'Pagamento não encontrado.');

  let status = dbPay.status;
  if (status === 'pending') status = await refreshFromMP(dbPay, req);
  const out = { status, amount: dbPay.amount, paymentId: dbPay.id, method: dbPay.method };
  if (status === 'approved' && viaToken) {
    const user = await prisma.user.findUnique({ where: { id: dbPay.userId } });
    out.session = { token: signToken({ userId: user.id, email: user.email }), user: publicUser(user) };
  }
  return res.status(200).json(out);
}

function validSignature(req, dataId) {
  const secret = process.env.MP_WEBHOOK_SECRET;
  if (!secret) return true;
  const xSignature = String(req.headers['x-signature'] || '');
  if (!xSignature || !dataId) return false;
  const parts = Object.fromEntries(xSignature.split(',').map(p => p.trim().split('=')));
  if (!parts.ts || !parts.v1) return false;
  const id = /^[a-z0-9]+$/i.test(String(dataId)) ? String(dataId).toLowerCase() : String(dataId);
  const manifest = `id:${id};request-id:${req.headers['x-request-id'] || ''};ts:${parts.ts};`;
  const hmac = crypto.createHmac('sha256', secret).update(manifest).digest('hex');
  const a = Buffer.from(hmac), b = Buffer.from(String(parts.v1));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function webhook(req, res) {
  const topic = req.query.topic || req.query.type || req.body?.type;
  const dataId = req.query['data.id'] || req.query.id || req.body?.data?.id;
  const bodyAction = typeof req.body?.action === 'string' ? req.body.action : '';
  if (!(topic === 'payment' || bodyAction.startsWith('payment.')) || !dataId) return res.status(200).json({ ignored: true });
  if (!validSignature(req, dataId)) return res.status(401).json({ error: 'Assinatura inválida.' });

  const mpInfo = await new Payment(getMPClient()).get({ id: String(dataId) });
  const dbPay = await findDbPayment(mpInfo, dataId);
  if (!dbPay) return res.status(200).json({ received: true, unknown: true });

  if (mpInfo.status === 'approved') await approvePayment(dbPay, dataId, req);
  else if (['refunded', 'charged_back'].includes(mpInfo.status)) await revokePayment(dbPay, mpInfo.status);
  else if (['cancelled', 'rejected'].includes(mpInfo.status) && dbPay.status === 'pending') {
    await prisma.payment.update({ where: { id: dbPay.id }, data: { status: mpInfo.status } });
  }
  return res.status(200).json({ received: true });
}

module.exports = async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(200).end();
  const { action } = req.query;
  try {
    if (req.method === 'POST' && action === 'create-pix') return await createPix(req, res);
    if (req.method === 'POST' && action === 'create-checkout') return await createCardCheckout(req, res);
    if (req.method === 'GET' && action === 'status') return await paymentStatus(req, res);
    if (req.method === 'POST' && action === 'webhook') return await webhook(req, res);
    return res.status(400).json({ error: 'Ação inválida.' });
  } catch (err) {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message, ...(err.extra || {}) });
    console.error('[MERCADOPAGO ERROR]', err);
    return res.status(500).json({ error: 'Erro ao falar com o Mercado Pago. Tente de novo.' });
  }
};
