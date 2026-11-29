const { MercadoPagoConfig, Payment } = require('mercadopago');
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
    if (req.method === 'POST' && action === 'create-pix') {
      const decoded = verifyToken(req);
      if (!decoded) return res.status(401).json({ error: 'Faça login ou crie sua conta primeiro.' });

      const { cpf, includeBump } = req.body || {};
      const cleanCpf = String(cpf || '').replace(/\D/g, '');
      if (cleanCpf.length !== 11) return res.status(400).json({ error: 'CPF inválido (11 dígitos).' });

      const user = await prisma.user.findUnique({ where: { id: decoded.userId } });
      if (!user) return res.status(404).json({ error: 'Usuário não encontrado.' });

      await prisma.user.update({ where: { id: user.id }, data: { cpf: cleanCpf } });

      const amount = includeBump ? 44.80 : 24.90;
      const client = getMPClient();
      const paymentApi = new Payment(client);
      const appUrl = process.env.APP_URL || `https://${req.headers.host}`;
      const nameParts = user.name.trim().split(' ');

      const mpResponse = await paymentApi.create({
        body: {
          transaction_amount: amount,
          description: includeBump ? 'InfluVerso · Mapa do Criador + Agenda das Marcas' : 'InfluVerso · Mapa do Criador (Acesso Vitalício)',
          payment_method_id: 'pix',
          notification_url: `${appUrl}/api/mercadopago?action=webhook`,
          external_reference: user.id,
          metadata: { user_id: user.id, include_bump: Boolean(includeBump) },
          payer: {
            email: user.email,
            first_name: nameParts[0] || 'Criador',
            last_name: nameParts.slice(1).join(' ') || 'InfluVerso',
            identification: { type: 'CPF', number: cleanCpf }
          }
        }
      });

      const txData = mpResponse.point_of_interaction?.transaction_data || {};
      const dbPayment = await prisma.payment.create({
        data: {
          userId: user.id,
          mpPaymentId: String(mpResponse.id),
          method: 'pix',
          status: mpResponse.status || 'pending',
          amount,
          includeBump: Boolean(includeBump),
          pixQrCode: txData.qr_code || '',
          pixQrBase64: txData.qr_code_base64 || ''
        }
      });

      return res.status(200).json({
        paymentId: dbPayment.id,
        mpPaymentId: dbPayment.mpPaymentId,
        amount,
        qrCode: dbPayment.pixQrCode,
        qrCodeBase64: dbPayment.pixQrBase64
      });
    }

    if (req.method === 'GET' && action === 'status') {
      const decoded = verifyToken(req);
      if (!decoded) return res.status(401).json({ error: 'Não autenticado.' });

      const { mpPaymentId } = req.query;
      if (!mpPaymentId) return res.status(400).json({ error: 'mpPaymentId obrigatório.' });

      const dbPay = await prisma.payment.findUnique({ where: { mpPaymentId: String(mpPaymentId) } });
      if (!dbPay || dbPay.userId !== decoded.userId) return res.status(404).json({ error: 'Pagamento não encontrado.' });
      if (dbPay.status === 'approved') return res.status(200).json({ status: 'approved', includeBump: dbPay.includeBump });

      const client = getMPClient();
      const paymentApi = new Payment(client);
      const mpInfo = await paymentApi.get({ id: String(mpPaymentId) });

      if (mpInfo.status === 'approved') {
        await prisma.$transaction([
          prisma.payment.update({ where: { id: dbPay.id }, data: { status: 'approved' } }),
          prisma.user.update({ where: { id: dbPay.userId }, data: { hasAccess: true, hasBumpAgenda: dbPay.includeBump ? true : undefined } })
        ]);
        return res.status(200).json({ status: 'approved', includeBump: dbPay.includeBump });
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
          const dbPay = await prisma.payment.findUnique({ where: { mpPaymentId: String(dataId) } });
          if (dbPay && dbPay.status !== 'approved') {
            await prisma.$transaction([
              prisma.payment.update({ where: { id: dbPay.id }, data: { status: 'approved' } }),
              prisma.user.update({ where: { id: dbPay.userId }, data: { hasAccess: true, hasBumpAgenda: dbPay.includeBump ? true : undefined } })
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
