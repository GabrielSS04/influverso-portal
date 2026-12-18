const { verifyToken } = require('../lib/auth');
const { prisma } = require('../lib/db');
const { buildKnowledgeContext, buildFallbackAnswer } = require('../lib/influverso-knowledge');

// ===== Limite de uso da Versia (controle de custo da IA) =====
// Mensagens por usuário por dia. Troque aqui para aumentar ou diminuir.
const VERSIA_LIMITE_DIA = 30;
const MSG_LIMITE_DIA = 'Você chegou ao limite de hoje, volte amanhã.';

const quotas = new Map();
const LIMITES = {
  minuto: Math.max(1, Number(process.env.VERSIA_LIMIT_MINUTE) || 6),
  dia: VERSIA_LIMITE_DIA
};

// Conta as mensagens do dia no banco (vale para todas as instâncias do servidor).
// Dia no horário de Brasília. Se a tabela não existir, devolve null e vale o limite em memória.
async function consumirDiaNoBanco(userId) {
  const day = new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);
  try {
    const r = await prisma.aiUsage.upsert({
      where: { userId_day: { userId, day } },
      create: { userId, day, count: 1 },
      update: { count: { increment: 1 } }
    });
    return { bloqueado: r.count > VERSIA_LIMITE_DIA, restanteDia: Math.max(0, VERSIA_LIMITE_DIA - r.count) };
  } catch (err) {
    return null;
  }
}

const PRESETS = {
  geral: 'Responda como a Versia, mentora próxima e prática do InfluVerso. Comece pela resposta, use o histórico e feche com um próximo passo concreto.',
  nicho: 'Ajude a definir nicho com assunto específico, público específico e problema resolvido. Use os 3 círculos: gosta, sabe, mercado procura.',
  bio: 'Sugira até 4 opções de bio entre 50 e 150 caracteres, com assunto, resultado e contato para parcerias.',
  kit: 'Monte ou revise um mídia kit com capa, público, números com contexto, formatos e contato. Nunca invente métricas.',
  preco: 'Calcule ou revise preço usando piso, ideal, uso de imagem e exclusividade. Se faltarem dados, peça apenas o essencial.',
  prospeccao: 'Escreva ou melhore DM/e-mail de prospecção com referência real, encaixe de público e convite claro.',
  contrato: 'Revise briefing, proposta ou contrato simples: objetivo, entregas, prazo, ajustes, uso de imagem, sinal e cancelamento.',
  conteudo: 'Gere tema, gancho, roteiro de 30 segundos e CTA. Priorize os primeiros 2 segundos e três pontos curtos.',
  relatorio: 'Transforme métricas em relatório para a marca: resultado, interpretação e proposta de continuidade.'
};

const SAUDACAO_INICIO = /^(?:oi|ol[áa]|ola|e a[íi]|tudo bem|bom dia|boa tarde|boa noite)(?=[\s!,.…?-]|$)[\s!,.…?-]*/i;
const SAUDACAO_INICIO_SEM_ESPACO = /^(?:oi|ol[áa]|ola|e a[íi]|tudo bem|bom dia|boa tarde|boa noite)(?=[\s!,.…?-]|$)/i;

function normalizar(texto, limite = 4000) {
  return String(texto == null ? '' : texto).trim().slice(0, limite);
}

function ehSaudacao(texto) {
  const original = normalizar(texto, 300).toLowerCase();
  if (!original) return false;
  const base = original
    .replace(/\bversia\b/g, ' ')
    .replace(/\btudo bem\b/g, ' ')
    .replace(/[^a-záàâãéêíóôõúç\s]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return /^(?:oi|ol[áa]|ola|e a[íi]|bom dia|boa tarde|boa noite)$/.test(base)
    || (!base && /\btudo bem\b/.test(original));
}

function saudacaoPara(texto) {
  const t = String(texto || '').toLowerCase();
  if (/bom dia/.test(t)) return 'Bom dia!';
  if (/boa tarde/.test(t)) return 'Boa tarde!';
  if (/boa noite/.test(t)) return 'Boa noite!';
  if (/^tudo bem/.test(t.trim())) return 'Tudo bem!';
  if (/e a[íi]/.test(t)) return 'E aí!';
  if (/ol[áa]|ola/.test(t)) return 'Olá!';
  return 'Oi!';
}

function removerIntroducao(texto) {
  let resposta = String(texto || '').trim();
  const introEmQualquerLugar = /(?:^|[\s.!?])(?:eu\s+)?(?:sou a versia|aqui é a versia)(?:\s*,?\s*(?:a\s+)?assistente do influverso)?(?:\s*,?\s*e)?[\s.!?:,-]*/gi;
  const introNoInicio = /^como versia,?\s*|^(?:como posso (?:te )?ajudar\??|em que posso ajudar\??)\s*/i;
  let anterior;
  do {
    anterior = resposta;
    resposta = resposta
      .replace(introEmQualquerLugar, ' ')
      .replace(introNoInicio, '')
      .replace(/[ \t]{2,}/g, ' ')
      .trim();
  } while (resposta !== anterior);
  return resposta;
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

function limparAbertura(texto, podeSeApresentar, podeCumprimentar) {
  let resposta = String(texto || '').trim();
  if (!podeCumprimentar) {
    let removeu = true;
    while (removeu) {
      removeu = false;
      const proximo = resposta.replace(SAUDACAO_INICIO, '').trim();
      if (proximo !== resposta) {
        resposta = proximo;
        removeu = true;
      }
    }
  }
  if (!podeSeApresentar) {
    const antesDaIntro = resposta;
    resposta = removerIntroducao(resposta);
    const saudacao = resposta.match(SAUDACAO_INICIO);
    if (saudacao) {
      const resto = removerIntroducao(resposta.slice(saudacao[0].length).trimStart());
      resposta = `${saudacao[0].trimEnd()} ${resto}`.trim();
    }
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

function consumirQuota(chave) {
  const agora = Date.now();
  let registro = quotas.get(chave);
  if (!registro) {
    registro = { minutoInicio: agora, minuto: 0, diaInicio: agora, dia: 0 };
    quotas.set(chave, registro);
  }
  if (agora - registro.minutoInicio >= 60000) {
    registro.minutoInicio = agora;
    registro.minuto = 0;
  }
  if (agora - registro.diaInicio >= 86400000) {
    registro.diaInicio = agora;
    registro.dia = 0;
  }

  const restanteMinuto = LIMITES.minuto - registro.minuto;
  const restanteDia = LIMITES.dia - registro.dia;
  if (restanteMinuto <= 0) {
    return {
      bloqueado: true,
      escopo: 'minuto',
      retryAfter: Math.max(1, Math.ceil((60000 - (agora - registro.minutoInicio)) / 1000)),
      restanteMinuto: 0,
      restanteDia: Math.max(0, restanteDia)
    };
  }
  if (restanteDia <= 0) {
    return {
      bloqueado: true,
      escopo: 'dia',
      retryAfter: Math.max(1, Math.ceil((86400000 - (agora - registro.diaInicio)) / 1000)),
      restanteMinuto: Math.max(1, restanteMinuto),
      restanteDia: 0
    };
  }

  registro.minuto += 1;
  registro.dia += 1;
  return {
    bloqueado: false,
    restanteMinuto: LIMITES.minuto - registro.minuto,
    restanteDia: LIMITES.dia - registro.dia
  };
}

function aplicarHeadersLimite(res, quota) {
  if (!res || typeof res.setHeader !== 'function') return;
  res.setHeader('X-RateLimit-Limit-Minute', String(LIMITES.minuto));
  res.setHeader('X-RateLimit-Remaining-Minute', String(quota.restanteMinuto));
  res.setHeader('X-RateLimit-Limit-Day', String(LIMITES.dia));
  res.setHeader('X-RateLimit-Remaining-Day', String(quota.restanteDia));
}

function limitesResposta(quota) {
  return {
    minuteLimit: LIMITES.minuto,
    minuteRemaining: quota.restanteMinuto,
    dayLimit: LIMITES.dia,
    dayRemaining: quota.restanteDia
  };
}

function respostaFallback(mensagem, preset) {
  return buildFallbackAnswer(mensagem, preset);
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
  if (!conta.hasAiAddon) return res.status(403).json({ error: 'A Versia ainda não foi liberada na sua conta. Saia e entre de novo ou fale com o suporte.' });

  const corpo = req.body || {};
  const mensagem = normalizar(corpo.message);
  if (!mensagem) return res.status(400).json({ error: 'Digite sua pergunta.' });

  const chave = String(userId || usuario.email || req.headers['x-forwarded-for'] || 'anonimo');
  const quota = consumirQuota(chave);
  aplicarHeadersLimite(res, quota);
  if (quota.bloqueado) {
    const espera = quota.escopo === 'minuto'
      ? `Aguarde ${quota.retryAfter}s e tente novamente.`
      : MSG_LIMITE_DIA;
    if (typeof res.setHeader === 'function') res.setHeader('Retry-After', String(quota.retryAfter));
    return res.status(429).json({
      error: quota.escopo === 'dia' ? MSG_LIMITE_DIA : `Limite da Versia atingido. ${espera}`,
      retryAfter: quota.retryAfter,
      limit: quota.escopo,
      limits: limitesResposta(quota)
    });
  }
  const diaBanco = await consumirDiaNoBanco(userId);
  if (diaBanco) quota.restanteDia = diaBanco.restanteDia;
  if (diaBanco && diaBanco.bloqueado) {
    if (typeof res.setHeader === 'function') res.setHeader('Retry-After', '3600');
    return res.status(429).json({ error: MSG_LIMITE_DIA, limit: 'dia', limits: limitesResposta(quota) });
  }
  const limits = limitesResposta(quota);

  const preset = Object.prototype.hasOwnProperty.call(PRESETS, corpo.preset) ? corpo.preset : 'geral';
  const perfil = limparPerfil(corpo.profileContext);
  const contextoTela = normalizar(corpo.context, 1000);
  const contexto = buildKnowledgeContext(mensagem, preset);
  const historico = montarHistorico(corpo.history);
  const primeiraInteracao = historico.length === 0;
  const mensagemEhSaudacao = ehSaudacao(mensagem);
  const podeCumprimentar = mensagemEhSaudacao || (primeiraInteracao && SAUDACAO_INICIO_SEM_ESPACO.test(mensagem));
  const instrucoes = [
    contexto,
    `TAREFA DO PRESET (${preset}): ${PRESETS[preset]}`,
    `ONDE O ALUNO ESTÁ: ${contextoTela || 'Painel inicial'}`,
    `PERFIL DO ALUNO: ${JSON.stringify(perfil)}`,
    `SAUDAÇÃO ATUAL: ${podeCumprimentar ? 'pode responder ao cumprimento do aluno em uma frase curta e já avance com uma pergunta ou direção útil.' : 'NÃO cumprimente, não se apresente e comece direto pela resposta.'}`,
    `PRIMEIRA INTERAÇÃO: ${primeiraInteracao ? 'sim. Se o aluno cumprimentou, pode dizer em uma frase curta que você é a Versia.' : 'não. Não se apresente novamente, mesmo que o aluno cumprimente.'}`,
    'IDENTIDADE: você é a Versia, assistente do InfluVerso. Fale como uma mentora próxima: calorosa, segura, brasileira e direta. Só diga seu nome se o aluno perguntar quem você é ou se for a primeira saudação da conversa.',
    'CONVERSA CONTÍNUA: use o histórico. Não repita saudação, apresentação ou a pergunta do aluno quando a conversa já estiver em andamento. Continue do ponto em que estava e avance.',
    'ESTILO: português do Brasil natural; frases curtas; sem markdown; no máximo 12 linhas; listas curtas com hífen; evite "Claro!", "Com certeza!" e "Vamos lá!" como muleta; use o nome do aluno só quando soar natural; não termine todas as respostas com pergunta.',
    'PROFUNDIDADE: comece pela resposta, entregue algo acionável e inclua exemplo ou próximo passo. Se a pergunta for vaga, ofereça dois caminhos objetivos. Se faltar um dado essencial, faça no máximo 2 perguntas.',
    'EXEMPLOS DE TOM (adapte, não copie literal): aluno diz "Oi, Versia" -> "Oi! Tudo bem? Me diga o que você quer resolver hoje: nicho, bio, preço ou prospecção?"; aluno diz "Como faço minha bio?" -> "Comece com [nicho] para [público] + resultado + contato. Exemplo: ... Quer que eu monte 3 versões?"; aluno diz "E agora?" com histórico -> continue do último ponto, sem cumprimentar.',
    'ANTES DE RESPONDER: verifique se está cumprimentando sem o aluno ter cumprimentado, se está se apresentando de novo, se repetiu a pergunta ou se faltou um próximo passo. Corrija antes de enviar.',
    'CONHECIMENTO: use o método dos 6 módulos, as 25 ferramentas e o perfil do aluno. Se o histórico mostrar uma decisão já tomada, não recomece nem peça os mesmos dados.',
    'ESCOPO PERMITIDO: posicionamento e nicho, criação de conteúdo, mídia kit e prova social, precificação de Reels/Stories/combos, prospecção de marcas, briefing, proposta, contrato, execução de campanha, métricas, relatório pós-campanha, permuta e uso das ferramentas do InfluVerso.',
    'FORA DO ESCOPO: se o pedido não for sobre criação de conteúdo, parcerias com marcas ou o InfluVerso, recuse em uma frase curta e ofereça um próximo passo dentro do Mapa do Criador. Não responda temas gerais como receitas, notícias, política, futebol, saúde, programação, finanças pessoais ou entretenimento sem relação com o trabalho do criador.',
    'BASE DE DECISÃO: priorize ações realistas para micro e médios criadores; fale em reais; não prometa viralização nem resultados garantidos; nunca recomende comprar seguidores ou engajamento; proteja o criador com escopo, prazo, uso de imagem e sinal.',
    'REGRAS: não invente dados nem métricas; se citar ferramenta do portal, diga o nome exato; respeite o contexto da tela e o que o aluno já sabe.'
  ].join('\n\n');

  const apiKey = process.env.GEMINI_API_KEY;
  const modelo = process.env.GEMINI_MODEL || 'gemini-2.5-flash';

  if (!apiKey) {
    return res.status(200).json({ reply: respostaFallback(mensagem, preset), fallback: true, mode: 'offline', limits });
  }

  const resposta = await chamarGemini(apiKey, modelo, instrucoes, mensagem, historico);
  if (!resposta) {
    return res.status(200).json({ reply: respostaFallback(mensagem, preset), fallback: true, mode: 'offline', reason: 'gemini-indisponivel', limits });
  }

  const perguntaIdentidade = /quem (?:é|e) voc[êe]|qual (?:é|e) o seu nome|seu nome|o que voc[êe] (?:é|e|faz)|se apresente/i.test(mensagem);
  const podeSeApresentar = perguntaIdentidade || (podeCumprimentar && primeiraInteracao);
  let respostaLimpa = limparAbertura(resposta, podeSeApresentar, podeCumprimentar);
  if (podeCumprimentar && respostaLimpa && !SAUDACAO_INICIO_SEM_ESPACO.test(respostaLimpa)) {
    respostaLimpa = `${saudacaoPara(mensagem)} ${respostaLimpa}`;
  }
  if (podeCumprimentar && respostaLimpa && respostaLimpa.replace(SAUDACAO_INICIO, '').trim() === '') {
    respostaLimpa += ' Como posso ajudar hoje?';
  }
  return res.status(200).json({ reply: respostaLimpa, fallback: false, mode: 'gemini', model: modelo, limits });
};
