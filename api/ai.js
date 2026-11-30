const { verifyToken } = require('../lib/auth');
const { prisma } = require('../lib/db');
const { buildKnowledgeContext } = require('../lib/influverso-knowledge');

const quotas = new Map();

const PRESETS = {
  geral: 'Responda como Versia, assistente do InfluVerso. Seja prática, em português do Brasil, com passos curtos e um próximo passo concreto.',
  nicho: 'Ajude a definir nicho com assunto específico, público específico e problema resolvido. Use os 3 círculos: gosta, sabe, mercado procura.',
  bio: 'Sugira até 4 opções de bio entre 50 e 150 caracteres, com assunto, resultado e contato para parcerias.',
  kit: 'Monte ou revise um mídia kit com capa, público, números com contexto, formatos e contato. Nunca invente métricas.',
  preco: 'Calcule ou revise preço usando piso, ideal, uso de imagem e exclusividade. Se faltarem dados, peça apenas o essencial.',
  prospeccao: 'Escreva ou melhore DM/e-mail de prospecção com referência real, encaixe de público e convite claro.',
  contrato: 'Revise briefing, proposta ou contrato simples: objetivo, entregas, prazo, ajustes, uso de imagem, sinal e cancelamento.',
  conteudo: 'Gere tema, gancho, roteiro de 30 segundos e CTA. Priorize os primeiros 2 segundos e três pontos curtos.',
  relatorio: 'Transforme métricas em relatório para a marca: resultado, interpretação e proposta de continuidade.'
};

function normalizar(texto, limite = 4000) {
  return String(texto == null ? '' : texto).trim().slice(0, limite);
}

function limparPerfil(perfil) {
  const perfilLimpo = perfil && typeof perfil === 'object' ? perfil : {};
  const campos = ['nome', 'nicho', 'publico', 'objetivo', 'cidade', 'bio'];
  const resultado = {};
  for (const campo of campos) {
    if (perfilLimpo[campo]) resultado[campo] = normalizar(perfilLimpo[campo], 500);
  }
  const seguidores = Number(perfilLimpo.seguidores);
  if (Number.isFinite(seguidores) && seguidores >= 0) resultado.seguidores = Math.floor(seguidores);
  return resultado;
}

function quartile(chave, max, janelaMs) {
  const agora = Date.now();
  const registro = quotas.get(chave);
  if (!registro || agora - registro.inicio > janelaMs) {
    quotas.set(chave, { inicio: agora, total: 1 });
    return false;
  }
  if (registro.total >= max) return true;
  registro.total += 1;
  return false;
}

function respostaFallback(mensagem, preset) {
  const dicas = {
    geral: 'Escreva um próximo passo pequeno e execute hoje.',
    nicho: 'Use: assunto específico + público específico + problema que você resolve.',
    bio: 'Inclua quem você ajuda, o resultado e um contato para parcerias.',
    kit: 'Cape, público, números com contexto, formatos e contato.',
    preco: 'Piso = horas × valor/hora. Ideal = piso + alcance + 30% se houver uso de imagem.',
    prospeccao: 'Mencione algo real da marca e convide para enviar uma proposta.',
    contrato: 'Deixe escritos objetivo, entregas, prazo, ajustes, uso e sinal.',
    conteudo: 'Gancho em 2 segundos, três pontos curtos e uma chamada final.',
    relatorio: 'Resultado simples, interpretação para a marca e proposta de continuidade.'
  };
  return `Versia em modo offline. ${dicas[preset] || dicas.geral}\n\nPergunta registrada: "${normalizar(mensagem, 180)}"`.trim();
}

async function chamarGemini(apiKey, modelo, instrucoes, mensagem) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelo)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const controlador = new AbortController();
  const temporizador = setTimeout(() => controlador.abort(), 25000);

  try {
    const resposta = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controlador.signal,
      body: JSON.stringify({
        system_instruction: { parts: [{ text: instrucoes }] },
        contents: [{ role: 'user', parts: [{ text: mensagem }] }],
        generationConfig: { temperature: 0.7, maxOutputTokens: 700 }
      })
    });
    const dados = await resposta.json().catch(() => ({}));
    if (!resposta.ok) return null;
    const partes = dados && dados.candidates && dados.candidates[0] && dados.candidates[0].content && dados.candidates[0].content.parts;
    if (!Array.isArray(partes)) return null;
    return partes.map(parte => String(parte.text || '')).join('').trim() || null;
  } catch (err) {
    return null;
  } finally {
    clearTimeout(temporizador);
  }
}

module.exports = async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método não permitido.' });

  const usuario = verifyToken(req);
  if (!usuario) return res.status(401).json({ error: 'Entre na sua conta para usar a Versia.' });

  const userId = String(usuario.userId || usuario.id || '');
  let conta = null;
  try {
    conta = await prisma.user.findUnique({ where: { id: userId }, select: { hasAccess: true, hasAiAddon: true } });
  } catch (err) {
    console.error('[VERSIA ERROR]', err);
    return res.status(500).json({ error: 'Erro ao verificar seu acesso.' });
  }
  if (!conta || !conta.hasAccess) return res.status(403).json({ error: 'Libere seu acesso para usar a Versia.' });
  if (!conta.hasAiAddon) return res.status(403).json({ error: 'A Versia é um adicional do checkout. Adicione-a na compra para liberar.' });

  const chave = String(userId || usuario.email || req.headers['x-forwarded-for'] || 'anonimo');
  if (quartile(chave, 30, 60 * 60 * 1000)) {
    return res.status(429).json({ error: 'Limite de 30 perguntas por hora atingido. Volte em breve.' });
  }

  const corpo = req.body || {};
  const mensagem = normalizar(corpo.message);
  if (!mensagem) return res.status(400).json({ error: 'Digite sua pergunta.' });

  const preset = Object.prototype.hasOwnProperty.call(PRESETS, corpo.preset) ? corpo.preset : 'geral';
  const perfil = limparPerfil(corpo.profileContext);
  const contextoTela = normalizar(corpo.context, 1000);
  const contexto = buildKnowledgeContext(mensagem, preset);
  const instrucoes = [
    contexto,
    `TAREFA DO PRESET (${preset}): ${PRESETS[preset]}`,
    `ONDE O ALUNO ESTÁ: ${contextoTela || 'Painel inicial'}`,
    `PERFIL DO ALUNO: ${JSON.stringify(perfil)}`,
    'IDENTIDADE: você é a Versia, assistente do InfluVerso, e pode dizer seu nome quando fizer sentido.',
    'REGRAS: responda em português do Brasil; use no máximo 12 linhas; prefira listas curtas; não invente dados; se faltar informação, faça no máximo 3 perguntas objetivas; mencione a ferramenta do portal quando ela ajudar.'
  ].join('\n\n');

  const apiKey = process.env.GEMINI_API_KEY;
  const modelo = process.env.GEMINI_MODEL || 'gemini-2.5-flash';

  if (!apiKey) {
    return res.status(200).json({ reply: respostaFallback(mensagem, preset), fallback: true, mode: 'offline' });
  }

  const resposta = await chamarGemini(apiKey, modelo, instrucoes, mensagem);
  if (!resposta) {
    return res.status(200).json({ reply: respostaFallback(mensagem, preset), fallback: true, mode: 'offline', reason: 'gemini-indisponivel' });
  }

  return res.status(200).json({ reply: resposta, fallback: false, mode: 'gemini', model: modelo });
};
