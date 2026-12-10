const crypto = require('crypto');

const sha = v => crypto.createHash('sha256').update(String(v)).digest('hex');
const normName = v => String(v || '').toLowerCase().normalize('NFC').replace(/[^\p{L}\s]/gu, '').trim();

function productTitle(payment) {
  if (payment.method === 'ai-addon') return 'InfluVerso · Versia';
  return payment.includeAi ? 'InfluVerso · Mapa do Criador + Versia' : 'InfluVerso · Mapa do Criador';
}

// Meta Conversions API. event_id = "purchase-<paymentId>", o mesmo eventID que o
// Pixel usa no navegador, para o Meta não contar a venda duas vezes.
async function sendMetaPurchase(payment, user) {
  const pixel = process.env.META_PIXEL_ID || '1159058589940873';
  const token = process.env.META_CAPI_TOKEN;
  if (!token) return { skipped: 'META_CAPI_TOKEN ausente' };
  const version = process.env.META_GRAPH_VERSION || 'v25.0';
  const parts = String(user.name || '').trim().split(/\s+/);
  const user_data = { em: [sha(String(user.email).trim().toLowerCase())], external_id: [sha(user.id)] };
  if (parts[0]) user_data.fn = [sha(normName(parts[0]))];
  if (parts.length > 1) user_data.ln = [sha(normName(parts[parts.length - 1]))];
  if (payment.clientIp) user_data.client_ip_address = payment.clientIp;
  if (payment.userAgent) user_data.client_user_agent = payment.userAgent;
  if (payment.fbp) user_data.fbp = payment.fbp;
  if (payment.fbc) user_data.fbc = payment.fbc;
  const body = {
    data: [{
      event_name: 'Purchase',
      event_time: Math.floor(Date.now() / 1000),
      event_id: `purchase-${payment.id}`,
      action_source: 'website',
      event_source_url: payment.eventSourceUrl || process.env.APP_URL || undefined,
      user_data,
      custom_data: { value: Number(payment.amount.toFixed(2)), currency: 'BRL', content_name: productTitle(payment), order_id: payment.id }
    }]
  };
  if (process.env.META_TEST_EVENT_CODE) body.test_event_code = process.env.META_TEST_EVENT_CODE;
  const r = await fetch(`https://graph.facebook.com/${version}/${pixel}/events?access_token=${encodeURIComponent(token)}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  if (!r.ok) throw new Error(`Meta CAPI ${r.status}: ${(await r.text()).slice(0, 300)}`);
  return { ok: true };
}

// Utmify (API de credenciais). O formato segue a documentação da Utmify;
// confira no painel deles se algum campo mudou.
const utcStamp = d => (d ? new Date(d).toISOString().replace('T', ' ').slice(0, 19) : null);

async function sendUtmify(payment, user, status) {
  const token = process.env.UTMIFY_API_TOKEN;
  if (!token) return { skipped: 'UTMIFY_API_TOKEN ausente' };
  const utm = payment.utm && typeof payment.utm === 'object' ? payment.utm : {};
  const cents = Math.round(payment.amount * 100);
  const body = {
    orderId: payment.id,
    platform: 'InfluVerso',
    paymentMethod: payment.method === 'pix' || payment.method === 'ai-addon' ? 'pix' : 'credit_card',
    status,
    createdAt: utcStamp(payment.createdAt),
    approvedDate: status === 'paid' ? utcStamp(new Date()) : null,
    refundedAt: status === 'refunded' || status === 'chargedback' ? utcStamp(new Date()) : null,
    customer: { name: user.name, email: user.email, phone: null, document: user.cpf || null, country: 'BR', ip: payment.clientIp || null },
    products: [{ id: payment.method === 'ai-addon' ? 'versia' : (payment.includeAi ? 'mapa-versia' : 'mapa'), name: productTitle(payment), planId: null, planName: null, quantity: 1, priceInCents: cents }],
    trackingParameters: {
      src: utm.src || null, sck: utm.sck || null,
      utm_source: utm.utm_source || null, utm_campaign: utm.utm_campaign || null, utm_medium: utm.utm_medium || null,
      utm_content: utm.utm_content || null, utm_term: utm.utm_term || null
    },
    commission: { totalPriceInCents: cents, gatewayFeeInCents: 0, userCommissionInCents: cents },
    isTest: process.env.UTMIFY_TEST === '1'
  };
  const r = await fetch('https://api.utmify.com.br/api-credentials/orders', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-token': token }, body: JSON.stringify(body)
  });
  if (!r.ok) throw new Error(`Utmify ${r.status}: ${(await r.text()).slice(0, 300)}`);
  return { ok: true };
}

// Nunca deixa o rastreamento derrubar a liberação de acesso.
async function safe(label, fn) {
  try { return await fn(); } catch (err) { console.error(`[${label}]`, err.message); return { error: err.message }; }
}

module.exports = { sendMetaPurchase, sendUtmify, safe, productTitle };
