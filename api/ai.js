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

function montarHistorico(historico) {
  if (!Array.isArray(historico)) return [];
  const mensagens = historico.slice(-12).map(item => {
    if (!item || typeof item !== 'object') return null;
    const texto = normalizar(item.text || item.content, 2000);
    if (!texto) return null;
    const role = item.role === 'assistant' || item.role === 'model' ? 'model' : 'user';
    return { role, parts: [{ text: texto }] };
  }).filter(Boolean);
  const resultado = [];
  for (const mensagem of mensagens) {
    const anterior = resultado[resultado.length - 1];
    if (anterior && anterior.role === mensagem.role) anterior.parts[0].text += '\n\n' + mensagem.parts[0].text;
    else resultado.push(mensagem);
  }
  while (resultado.length && resultado[0].role === 'model') resultado.shift();
  return resultado;
}

function limparAbertura(texto, podeSeApresentar) {
  let resposta = String(texto || '').trim();
  const saudacao = /^(?:oi|olá|ola|e aí|e ai|tudo bem|bom dia|boa tarde|boa noite)(?=[\s!,.…?-]|$)[\s!,.…?-]*/i;
  let removeu = true;
  while (removeu) {
    removeu = false;
    const proximo = resposta.replace(saudacao, '').trim();
    if (proximo !== resposta) {
      resposta = proximo;
      removeu = true;
    }
  }
  if (!podeSeApresentar) {
    const antesDaIntro = resposta;
    resposta = resposta
      .replace(/^(?:sou a versia|aqui é a versia)(?:\s*,?\s*(?:a\s+)?assistente do influverso)?(?:\s*,?\s*e)?[\s.!?:,-]*/i, '')
      .replace(/^como versia,?\s*/i, '')
      .replace(/^(?:como posso (?:te )?ajudar\??|em que posso ajudar\??)\s*/i, '')
      .trim();
    if (resposta && resposta !== antesDaIntro) resposta = resposta.charAt(0).toUpperCase() + resposta.slice(1);
  }
  return resposta || 'Me diga o que você quer resolver agora e eu sigo direto ao ponto.';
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

async function chamarGemini(apiKey, modelo, instrucoes, mensagem, historico = []) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelo)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const controlador = new AbortController();
  const temporizador = setTimeout(() => controlador.abort(), 25000);
  const contents = historico.concat([{ role: 'user', parts: [{ text: mensagem }] }]);

  try {
    const resposta = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controlador.signal,
      body: JSON.stringify({
        system_instruction: { parts: [{ text: instrucoes }] },
        contents,
        generationConfig: { temperature: 0.65, maxOutputTokens: 900 }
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
  const historico = montarHistorico(corpo.history);
  const instrucoes = [
    contexto,
    `TAREFA DO PRESET (${preset}): ${PRESETS[preset]}`,
    `ONDE O ALUNO ESTÁ: ${contextoTela || 'Painel inicial'}`,
    `PERFIL DO ALUNO: ${JSON.stringify(perfil)}`,
    'IDENTIDADE: você é a Versia, assistente do InfluVerso. Só diga seu nome se o aluno perguntar quem você é.',
    'CONVERSA CONTÍNUA: esta conversa pode já estar em andamento. NUNCA comece com Oi, Olá, Tudo bem, Bom dia, Boa tarde ou Boa noite. NUNCA se apresente no início da resposta. Não diga que é uma assistente nem repita a pergunta do aluno. Continue diretamente do ponto em que a conversa está.',
    'CONHECIMENTO: use o método dos 6 módulos, as 24 ferramentas e o perfil do aluno. Se o histórico mostrar uma decisão já tomada, não recomece nem peça os mesmos dados. Avance com o próximo passo.',
    'BASE DE DECISÃO: priorize ações realistas para micro e médios criadores; fale em reais; não prometa viralização nem resultados garantidos; nunca recomende comprar seguidores ou engajamento; proteja o criador com escopo, prazo, uso de imagem e sinal.',
    'REGRAS: responda em português do Brasil; texto simples sem markdown; no máximo 12 linhas; listas curtas com hífen; não invente dados nem métricas; se faltar informação, faça no máximo 2 perguntas objetivas; mencione a ferramenta do portal quando ela ajudar.'
  ].join('\n\n');

  const apiKey = process.env.GEMINI_API_KEY;
  const modelo = process.env.GEMINI_MODEL || 'gemini-2.5-flash';

  if (!apiKey) {
    return res.status(200).json({ reply: respostaFallback(mensagem, preset), fallback: true, mode: 'offline' });
  }

  const resposta = await chamarGemini(apiKey, modelo, instrucoes, mensagem, historico);
  if (!resposta) {
    return res.status(200).json({ reply: respostaFallback(mensagem, preset), fallback: true, mode: 'offline', reason: 'gemini-indisponivel' });
  }

  const perguntaIdentidade = /quem (?:é|e) voc[êe]|qual (?:é|e) o seu nome|seu nome|o que voc[êe] (?:é|e|faz)|se apresente/i.test(mensagem);
  const respostaLimpa = limparAbertura(resposta, perguntaIdentidade);
  return res.status(200).json({ reply: respostaLimpa, fallback: false, mode: 'gemini', model: modelo });
};
