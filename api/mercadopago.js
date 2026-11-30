const { MercadoPagoConfig, Payment, Preference } = require('mercadopago');
const crypto = require('crypto');
const { prisma } = require('../lib/db');
const { verifyToken } = require('../lib/auth');

function getMPClient() {
  if (!process.env.MP_ACCESS_TOKEN) throw new Error('MP_ACCESS_TOKEN não configurado.');
  return new MercadoPagoConfig({ accessToken: process.env.MP_ACCESS_TOKEN });
}

module.exports = async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(200).end();
  const { action } = req.query;

  try {
    if (req.method === 'POST' && action === 'create-checkout') {
      const decoded = verifyToken(req);
      if (!decoded) return res.status(401).json({ error: 'Faça login ou crie sua conta primeiro.' });

      const { cpf, includeAi } = req.body || {};
      const cleanCpf = String(cpf || '').replace(/\D/g, '');
      if (cleanCpf.length !== 11) return res.status(400).json({ error: 'CPF inválido (11 dígitos).' });

      const user = await prisma.user.findUnique({ where: { id: decoded.userId } });
      if (!user) return res.status(404).json({ error: 'Usuário não encontrado.' });

      await prisma.user.update({ where: { id: user.id }, data: { cpf: cleanCpf } });

      const amount = includeAi ? 39.80 : 24.90;
      const title = includeAi ? 'InfluVerso · Mapa do Criador + Versia' : 'InfluVerso · Mapa do Criador (Acesso Vitalício)';
      const client = getMPClient();
      const appUrl = process.env.APP_URL || `https://${req.headers.host}`;
      const nameParts = user.name.trim().split(' ');

      const dbPayment = await prisma.payment.create({
        data: {
          userId: user.id,
          method: 'checkout-pro',
          status: 'pending',
          amount,
          includeAi: Boolean(includeAi)
        }
      });

      const preferenceApi = new Preference(client);
      const prefResponse = await preferenceApi.create({
        body: {
          items: [{ id: dbPayment.id, title, quantity: 1, unit_price: amount, currency_id: 'BRL' }],
          payer: {
            email: user.email,
            first_name: nameParts[0] || 'Criador',
            last_name: nameParts.slice(1).join(' ') || 'InfluVerso',
            identification: { type: 'CPF', number: cleanCpf }
          },
          external_reference: user.id,
          notification_url: `${appUrl}/api/mercadopago?action=webhook`,
          back_urls: {
          success: `${appUrl}/#app?payment=approved&paymentId=${dbPayment.id}`,
          pending: `${appUrl}/#app?payment=pending&paymentId=${dbPayment.id}`,
          failure: `${appUrl}/#checkout?payment=failure&paymentId=${dbPayment.id}`

          },
          auto_return: 'approved',
          metadata: { user_id: user.id, payment_id: dbPayment.id, include_ai: Boolean(includeAi) }
        }
      });

      const isTestToken = process.env.MP_ACCESS_TOKEN.startsWith('TEST-');
      const checkoutUrl = isTestToken && prefResponse.sandbox_init_point
        ? prefResponse.sandbox_init_point
        : prefResponse.init_point;

      return res.status(200).json({ paymentId: dbPayment.id, checkoutUrl });
    }

    if (req.method === 'POST' && action === 'create-ai-addon') {
      const decoded = verifyToken(req);
      if (!decoded) return res.status(401).json({ error: 'Faça login para adicionar a Versia.' });

      const { cpf } = req.body || {};
      const cleanCpf = String(cpf || '').replace(/\D/g, '');
      if (cleanCpf.length !== 11) return res.status(400).json({ error: 'CPF inválido (11 dígitos).' });

      const user = await prisma.user.findUnique({ where: { id: decoded.userId } });
      if (!user) return res.status(404).json({ error: 'Usuário não encontrado.' });
      if (!user.hasAccess) return res.status(403).json({ error: 'Conclua o acesso ao Mapa antes de adicionar a Versia.' });
      if (user.hasAiAddon) return res.status(400).json({ error: 'Você já possui a Versia.' });

      await prisma.user.update({ where: { id: user.id }, data: { cpf: cleanCpf } });

      const client = getMPClient();
      const appUrl = process.env.APP_URL || `https://${req.headers.host}`;
      const dbPayment = await prisma.payment.create({
        data: { userId: user.id, method: 'ai-addon', status: 'pending', amount: 14.9, includeAi: true }
      });
      const preferenceApi = new Preference(client);
      const prefResponse = await preferenceApi.create({
        body: {
          items: [{ id: dbPayment.id, title: 'InfluVerso · Versia', quantity: 1, unit_price: 14.9, currency_id: 'BRL' }],
          payer: {
            email: user.email,
            first_name: user.name.trim().split(' ')[0] || 'Criador',
            identification: { type: 'CPF', number: cleanCpf }
          },
          external_reference: user.id,
          notification_url: `${appUrl}/api/mercadopago?action=webhook`,
          back_urls: {
            success: `${appUrl}/#app?payment=approved&paymentId=${dbPayment.id}`,
            pending: `${appUrl}/#app?payment=pending&paymentId=${dbPayment.id}`,
            failure: `${appUrl}/#app?payment=failure&paymentId=${dbPayment.id}`
          },
          auto_return: 'approved',
          metadata: { user_id: user.id, payment_id: dbPayment.id, include_ai: true, addon: 'ai' }
        }
      });
      const isTestToken = process.env.MP_ACCESS_TOKEN.startsWith('TEST-');
      const checkoutUrl = isTestToken && prefResponse.sandbox_init_point
        ? prefResponse.sandbox_init_point
        : prefResponse.init_point;
      return res.status(200).json({ paymentId: dbPayment.id, checkoutUrl });
    }

    if (req.method === 'GET' && action === 'status') {
      const decoded = verifyToken(req);
      if (!decoded) return res.status(401).json({ error: 'Não autenticado.' });

      const { mpPaymentId, paymentId } = req.query;
      if (!mpPaymentId && !paymentId) return res.status(400).json({ error: 'paymentId obrigatório.' });

      const dbPay = paymentId
        ? await prisma.payment.findUnique({ where: { id: String(paymentId) } })
        : await prisma.payment.findUnique({ where: { mpPaymentId: String(mpPaymentId) } });
      if (!dbPay || dbPay.userId !== decoded.userId) return res.status(404).json({ error: 'Pagamento não encontrado.' });
      if (dbPay.status === 'approved') return res.status(200).json({ status: 'approved', includeAi: dbPay.includeAi });
      if (!dbPay.mpPaymentId) return res.status(200).json({ status: 'pending' });

      const client = getMPClient();
      const paymentApi = new Payment(client);
      const mpInfo = await paymentApi.get({ id: dbPay.mpPaymentId });

      if (mpInfo.status === 'approved') {
        await prisma.$transaction([
          prisma.payment.update({ where: { id: dbPay.id }, data: { status: 'approved', mpPaymentId: dbPay.mpPaymentId || String(mpInfo.id) } }),
          prisma.user.update({ where: { id: dbPay.userId }, data: { hasAccess: true, hasAiAddon: dbPay.includeAi ? true : undefined } })
        ]);
        return res.status(200).json({ status: 'approved', includeAi: dbPay.includeAi });
      }

      return res.status(200).json({ status: mpInfo.status });
    }

    if (req.method === 'POST' && action === 'webhook') {
      const topic = req.query.topic || req.body?.type;
      const dataId = req.query['data.id'] || req.query.id || req.body?.data?.id;
      const bodyAction = typeof req.body?.action === 'string' ? req.body.action : '';

      if (process.env.MP_WEBHOOK_SECRET && req.headers['x-signature']) {
        const xSignature = req.headers['x-signature'];
        const xRequestId = req.headers['x-request-id'] || '';
        const parts = Object.fromEntries(xSignature.split(',').map(p => p.trim().split('=')));
        if (parts.ts && parts.v1 && dataId) {
          const manifest = `id:${dataId};request-id:${xRequestId};ts:${parts.ts};`;
          const hmac = crypto.createHmac('sha256', process.env.MP_WEBHOOK_SECRET).update(manifest).digest('hex');
          if (hmac !== parts.v1) return res.status(401).json({ error: 'Assinatura inválida.' });
        }
      }

      if ((topic === 'payment' || bodyAction.startsWith('payment.')) && dataId) {
        const client = getMPClient();
        const paymentApi = new Payment(client);
        const mpInfo = await paymentApi.get({ id: String(dataId) });

        if (mpInfo.status === 'approved') {
          let dbPay = await prisma.payment.findUnique({ where: { mpPaymentId: String(dataId) } });
          if (!dbPay && mpInfo.metadata?.payment_id) {
            dbPay = await prisma.payment.findUnique({ where: { id: String(mpInfo.metadata.payment_id) } });
          }
          if (!dbPay && mpInfo.external_reference) {
            dbPay = await prisma.payment.findFirst({
              where: { userId: String(mpInfo.external_reference), status: 'pending', method: { in: ['checkout-pro', 'ai-addon'] } },
              orderBy: { createdAt: 'desc' }
            });
          }
          if (dbPay && dbPay.status !== 'approved') {
            await prisma.$transaction([
              prisma.payment.update({ where: { id: dbPay.id }, data: { status: 'approved', mpPaymentId: String(dataId) } }),
              prisma.user.update({ where: { id: dbPay.userId }, data: { hasAccess: true, hasAiAddon: dbPay.includeAi ? true : undefined } })
            ]);
          }
        }
      }

      return res.status(200).json({ received: true });
    }

    return res.status(400).json({ error: 'Ação inválida.' });
  } catch (err) {
    console.error('[MERCADOPAGO ERROR]', err);
    return res.status(500).json({ error: err.message || 'Erro Mercado Pago.' });
  }
};
