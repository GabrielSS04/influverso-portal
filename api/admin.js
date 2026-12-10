const { prisma } = require('../lib/db');

module.exports = async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(200).end();
  const adminKey = req.headers['x-admin-secret'];
  if (!process.env.ADMIN_SECRET || adminKey !== process.env.ADMIN_SECRET) {
    return res.status(401).json({ error: 'Acesso administrativo não autorizado.' });
  }

  try {
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const [approvedPayments, pendingCount, activeUsers, recentPayments] = await Promise.all([
      prisma.payment.findMany({ where: { status: 'approved', createdAt: { gte: thirtyDaysAgo } }, select: { amount: true } }),
      prisma.payment.count({ where: { status: 'pending' } }),
      prisma.user.count({ where: { hasAccess: true } }),
      prisma.payment.findMany({ take: 25, orderBy: { createdAt: 'desc' }, include: { user: { select: { name: true, email: true } } } })
    ]);

    const revenue30d = approvedPayments.reduce((sum, p) => sum + p.amount, 0);
    return res.status(200).json({
      revenue30d,
      approvedCount: approvedPayments.length,
      pendingCount,
      activeUsers,
      recentPayments: recentPayments.map(p => ({
        name: p.user?.name || 'Aluno',
        email: p.user?.email || '',
        method: p.method === 'checkout-pro' ? 'Cartão' : p.method === 'ai-addon' ? 'Versia' : 'Pix',
        status: p.status === 'approved' ? 'Pago' : p.status === 'pending' ? 'Pendente' : p.status,
        amount: p.amount
      }))
    });
  } catch (err) {
    console.error('[ADMIN ERROR]', err);
    return res.status(500).json({ error: 'Erro ao carregar painel administrativo.' });
  }
};
