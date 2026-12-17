const { GoogleGenerativeAI } = require('@google/generative-ai');
const redisService = require('./redisService');
const {
  carregarProdutosEmFalta,
} = require('./produtosService');
const {
  classificarSetorItem,
  limparNomeItemTermica,
  limparEnderecoComanda,
  formatarQuantidadeDestaque,
} = require('./impressaoTermicaService');

const NOME_LOJA = process.env.NOME_LOJA || 'Açougue e Mercearia Coisas da Roça';
const ENDERECO_OFICIAL_LOJA = 'Rua Ferreira Viana, 136 - Centro, Macaé/RJ';

// Mantido para compatibilidade e referência oficial (sem nunca cotar preços automaticamente ao cliente no v3.1)
const REGRAS_AGUA_FRETE_OFICIAIS = [
  'REFIL/REPOSIÇÃO Areia Branca 20L: R$ 13,00 (troca do galão vazio).',
  'REFIL/REPOSIÇÃO Serra do Segredo 20L: R$ 13,50 (troca do galão vazio).',
  'GALÃO COMPLETO 20L (Vasilhame Novo + Água): R$ 34,50 / R$ 35,50.',
  'NÃO EXISTE ÁGUA DE R$ 15,00 NO COISAS DA ROÇA!',
  'FRETE GRÁTIS em compras a partir de R$ 200,00! Taxa de entrega motoboy em Macaé: Centro R$ 3,00 | Bairros urbanos (Imbetiba, Cavaleiros, Aroeira, Glória, etc.) R$ 5,00 | Bairros mais distantes R$ 7,00 a R$ 8,00.',
].join('\n');

function isConfirmacaoCurtaPedido(texto = '') {
  const t = String(texto || '').trim().toLowerCase();
  if (!t || t.length > 28) return false;
  return /^(1|sim|s|ok|okay|confirmar|confirmo|confirmado|pode fechar|fechar|fechado|pode mandar|manda|mandar|isso|isso mesmo|ta otimo|tá ótimo|certo|certinho|✅|👍|👌|☑️|✔️)+$/i.test(t);
}

function normalizarMensagemConfirmacao(texto = '', temHistorico = false) {
  if (temHistorico && isConfirmacaoCurtaPedido(texto)) {
    return String(texto).trim();
  }
  return texto;
}

function obterResumoFreteMacaeZesto() {
  return 'FRETE GRÁTIS em compras a partir de R$ 200,00! Taxa de entrega motoboy em Macaé: Centro R$ 3,00 | Bairros urbanos (Imbetiba, Cavaleiros, Aroeira, Glória, etc.) R$ 5,00 | Bairros mais distantes R$ 7,00 a R$ 8,00. NUNCA cobre frete abusivo de R$ 15,00.';
}

function selecionarModelosSwarm(textoMensagem = '', historico = []) {
  const txt = String(textoMensagem || '').toLowerCase();
  const qtdTurnos = Array.isArray(historico) ? historico.length : 0;

  const matchesPesos =
    txt.match(/\b(\d+([.,]\d+)?\s*(kg|kilo|quilo|g|gr|gramas|un|pct|pacote|bandeja|saquinho|galao|garrafao))\b/gi) || [];
  const temMultiplosPesos = matchesPesos.length >= 3;

  const temTrocaOuRemocao =
    /\b(tira|tirar|troca|trocar|muda|mudar|substitui|cancela|menos|sem o|sem a|no lugar|em vez de|repetir|ultimo pedido|último pedido|releia|faltou|faltam)\b/i.test(txt);

  const isFotoListaOuAudioLongo =
    txt.includes('[foto de lista') ||
    txt.length >= 160 ||
    (txt.includes('[áudio') && txt.length >= 110);

  const maestroPrincipal = /^gemini-3\.5-flash(?:-lite)?$/i.test(String(process.env.GEMINI_MODEL_MAESTRO || ''))
    ? process.env.GEMINI_MODEL_MAESTRO
    : 'gemini-3.5-flash';
  const executorRapido = /^gemini-3\.5-flash(?:-lite)?$/i.test(String(process.env.GEMINI_MODEL_EXECUTOR || ''))
    ? process.env.GEMINI_MODEL_EXECUTOR
    : 'gemini-3.5-flash-lite';

  if (temMultiplosPesos || temTrocaOuRemocao || isFotoListaOuAudioLongo || qtdTurnos >= 6) {
    return [
      maestroPrincipal,
      'gemini-3.5-flash',
      'gemini-3.5-flash-lite',
    ];
  }

  return [
    executorRapido,
    'gemini-3.5-flash-lite',
    'gemini-3.5-flash',
  ];
}

let cursorChaveGemini = 0;

function obterChavesGemini() {
  const chaves = Array.from(new Set([
    process.env.GEMINI_API_KEY,
    process.env.GEMINI_API_KEY_FALLBACK,
    process.env.GOOGLE_API_KEY,
  ].filter((k) => Boolean(k && String(k).trim()))));
  if (chaves.length <= 1) return chaves;
  const offset = cursorChaveGemini % chaves.length;
  cursorChaveGemini = (cursorChaveGemini + 1) % 100000;
  return [...chaves.slice(offset), ...chaves.slice(0, offset)];
}

function isSaudacaoPura(texto = '') {
  const limpo = String(texto)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z\s]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  const saudacoes = new Set([
    'oi', 'ola', 'opa', 'bom dia', 'boa tarde', 'boa noite',
    'oi tudo bem', 'ola tudo bem', 'tudo bem', 'e ai', 'eae',
    'oi bom dia', 'oi boa tarde', 'oi boa noite',
    'ola bom dia', 'ola boa tarde', 'ola boa noite',
    'oie', 'alo', 'comecar', 'inicio', 'cardapio', 'menu',
  ]);

  return saudacoes.has(limpo);
}

/**
 * Monta o cumprimento inicial fixo (ZERO chamadas Gemini, ZERO preços/produtos inventados).
 */
function montarCumprimentoSimples(nomeCliente = '', opcoes = {}) {
  const rawNome = String(nomeCliente || '').trim();
  const isNomeGenerico = !rawNome || /^(cliente|cliente whatsapp|whatsapp|\d+)$/i.test(rawNome);
  const primeiroNome = !isNomeGenerico ? rawNome.split(/\s+/)[0] : '';
  const saudacao = primeiroNome ? `Olá, *${primeiroNome}*!` : 'Olá!';

  let foraDeExpediente = Boolean(opcoes.foraDeExpediente);
  let proximaAbertura = opcoes.proximaAbertura || '';
  if (opcoes.verificarExpediente) {
    const exp = verificarExpedienteLojaBRT();
    foraDeExpediente = !exp.aberto;
    proximaAbertura = exp.proximaAbertura;
  }

  if (foraDeExpediente) {
    const aberturaTxt = proximaAbertura || verificarExpedienteLojaBRT().proximaAbertura;
    return (
      `${saudacao} 🥩\n\n` +
      `Nosso balcão já fechou (reabrimos *${aberturaTxt}*), mas pode deixar sua lista por texto, áudio ou foto que atendemos assim que abrir! 👍`
    );
  }

  return (
    `${saudacao} Que bom te ver por aqui. 😊🥩\n\n` +
    `Pode mandar sua lista por texto, áudio ou foto que nossa equipe já está no balcão para te atender! 👍`
  );
}

function montarMensagemBoasVindas(nomeCliente = '', perfilCliente = null) {
  return montarCumprimentoSimples(nomeCliente, { perfilCliente });
}

function validarEnderecoEntrega(entregaStr = '', isEncomendaFutura = false) {
  if (!entregaStr) {
    if (isEncomendaFutura) {
      return { valido: true, tipo: 'ENCOMENDA_AGENDADA' };
    }
    return { valido: false, motivo: 'VAZIO' };
  }
  const limpo = String(entregaStr).toLowerCase().trim();

  if (
    isEncomendaFutura ||
    limpo.includes('encomenda') ||
    limpo.includes('agendad') ||
    limpo.includes('agendar') ||
    limpo.includes('quinta') ||
    limpo.includes('sexta') ||
    limpo.includes('sabado') ||
    limpo.includes('sábado') ||
    limpo.includes('segunda') ||
    limpo.includes('terça') ||
    limpo.includes('terca') ||
    limpo.includes('quarta') ||
    limpo.includes('26/11') ||
    limpo.includes('proxima semana') ||
    limpo.includes('próxima semana')
  ) {
    return { valido: true, tipo: 'ENCOMENDA_AGENDADA' };
  }

  if (limpo.includes('balcao') || limpo.includes('balcão') || limpo.includes('retira')) {
    return { valido: true, tipo: 'RETIRADA_BALCAO' };
  }

  const invalidosExatos = [
    'macae', 'macaé', 'macae/rj', 'macaé/rj', 'entrega', 'delivery',
    'entrega em macae', 'entrega em macaé', 'sim', 'a combinar',
  ];
  if (invalidosExatos.includes(limpo) || limpo.length < 10) {
    return { valido: false, motivo: 'ENDERECO_INCOMPLETO' };
  }

  const temNumeroOuRef = /\d+|s\/n|sem numero|sem número|esquina|perto|proximo|próximo|lote|quadra|bloco|apto|casa/i.test(limpo);
  if (!temNumeroOuRef) {
    return { valido: false, motivo: 'SEM_NUMERO_OU_REFERENCIA' };
  }

  return { valido: true, tipo: 'ENTREGA_DOMICILIO' };
}

function sanitizarRespostaWhatsApp(texto = '') {
  if (!texto) return '';

  let out = String(texto);

  out = out.replace(/<ESTADO_CARRINHO_JSON>[\s\S]*?(?:<\/ESTADO_CARRINHO_JSON>|$)/gi, '');
  out = out.replace(/<COMANDA_JSON>[\s\S]*?(?:<\/COMANDA_JSON>|$)/gi, '');
  out = out.replace(/\[TRANSBORDO_ATENDENTE\]/gi, '');
  out = out.replace(/\[PEDIDO_FECHADO\]/gi, '');
  out = out.replace(/\[BOTOES_PAGAMENTO\]/gi, '');
  out = out.replace(/\[BOTOES_CONFIRMACAO\]/gi, '');
  out = out.replace(/\[ENVIAR_LOCALIZACAO\]/gi, '');
  out = out.replace(/~\s*R\$/gi, 'R$');
  out = out.replace(/.*(inst[aâ]ncia de teste|ambiente de homologa[cç][aã]o|aten[cç][aã]o:\s*inst[aâ]ncia).*\n?/gi, '');
  out = out.replace(/```(?:json)?[\s\S]*?(?:```|$)/gi, '');
  out = out.replace(/\*\*(.*?)\*\*/g, '*$1*');
  out = out.replace(/🌾/g, '🥩');
  out = out.replace(/\b(meu querido|minha querida|meu amor|minha flor|querido|querida)\b/gi, '');
  out = out.replace(/\bbalan[cç]a\s+toledo(\s+prix\s*4)?\b/gi, 'balança');
  out = out.replace(/\n{3,}/g, '\n\n').trim();

  return out;
}

function mesclarEstadoSessao(sessaoAtual = {}, delta = null) {
  const base = {
    ...sessaoAtual,
    clienteNome: sessaoAtual.clienteNome || '',
    itens: Array.isArray(sessaoAtual.itens) ? [...sessaoAtual.itens] : [],
    endereco: sessaoAtual.endereco || '',
    bairro: sessaoAtual.bairro || '',
    forma_pagamento: sessaoAtual.forma_pagamento || '',
    troco_para: sessaoAtual.troco_para ?? null,
    etapa: sessaoAtual.etapa || 'ESCUTADORA',
    boasVindasEnviada: Boolean(sessaoAtual.boasVindasEnviada),
    historico: Array.isArray(sessaoAtual.historico) ? [...sessaoAtual.historico] : [],
  };

  if (!delta || typeof delta !== 'object') return base;

  if (delta.cliente_nome && String(delta.cliente_nome).trim()) {
    base.clienteNome = String(delta.cliente_nome).trim();
  }

  if (Array.isArray(delta.itens) && delta.itens.length > 0) {
    base.itens = delta.itens
      .filter((it) => it && (it.nome || it.descricao))
      .map((it) => {
        const quantidade = Number(it.quantidade) > 0 ? Number(it.quantidade) : 1;
        return {
          codigo_sgm: String(it.codigo_sgm || it.codigo || '').trim(),
          nome: String(it.nome || it.descricao || '').trim(),
          quantidade,
          unidade: String(it.unidade || 'KG').trim().toUpperCase(),
          observacao_corte: String(it.observacao_corte || it.preparo || 'Padrão da casa').trim(),
        };
      });
  } else if (delta.acao === 'LIMPAR') {
    base.itens = [];
  }

  if (delta.endereco && String(delta.endereco).trim()) {
    base.endereco = String(delta.endereco).trim();
  }
  if (delta.bairro && String(delta.bairro).trim()) {
    base.bairro = String(delta.bairro).trim();
  }
  if (delta.forma_pagamento && String(delta.forma_pagamento).trim()) {
    base.forma_pagamento = String(delta.forma_pagamento).trim();
  }
  if (delta.troco_para !== undefined && delta.troco_para !== null) {
    base.troco_para = delta.troco_para;
  }
  if (delta.etapa && String(delta.etapa).trim()) {
    base.etapa = String(delta.etapa).trim();
  }

  return base;
}

/**
 * Mantida para compatibilidade de assinaturas legadas, porém com fechamento autônomo desativado no v3.1.
 */
function extrairMetadadosResposta(textoBruto = '', sessaoAtual = {}) {
  const bruto = String(textoBruto || '');
  return {
    textoCliente: sanitizarRespostaWhatsApp(bruto),
    transbordoHumano: false,
    pedidoFechado: false,
    enviarLocalizacao: false,
    dadosPedido: null,
    sessaoAtualizada: mesclarEstadoSessao(sessaoAtual, null),
    tipoBotoes: null,
  };
}

function verificarExpedienteLojaBRT() {
  const agora = new Date();
  const opcoes = { timeZone: 'America/Sao_Paulo', hour12: false };
  const hora = parseInt(agora.toLocaleTimeString('pt-BR', { ...opcoes, hour: '2-digit' }), 10);
  const minuto = parseInt(agora.toLocaleTimeString('pt-BR', { ...opcoes, minute: '2-digit' }), 10);
  const diaSemana = agora.toLocaleDateString('en-US', { ...opcoes, weekday: 'short' });
  const mes = agora.toLocaleDateString('en-US', { ...opcoes, month: 'numeric' });
  const diaDoMes = parseInt(agora.toLocaleDateString('en-US', { ...opcoes, day: 'numeric' }), 10);
  const minutos = hora * 60 + minuto;

  let aberto = false;
  let proximaAbertura = 'amanhã às 07h00';

  if (diaSemana === 'Sun') {
    const isDezembro = mes === '12';
    const domingoDezembroValido = isDezembro && [6, 13, 20, 27].includes(diaDoMes);
    if (domingoDezembroValido && minutos >= 8 * 60 && minutos <= 14 * 60) {
      aberto = true;
    } else if (domingoDezembroValido && minutos < 8 * 60) {
      aberto = false;
      proximaAbertura = 'hoje às 08h00';
    } else {
      aberto = false;
      proximaAbertura = 'segunda-feira às 07h00';
    }
  } else if (diaSemana === 'Sat') {
    if (minutos >= 8 * 60 && minutos <= 17 * 60) {
      aberto = true;
    } else if (minutos < 8 * 60) {
      aberto = false;
      proximaAbertura = 'hoje às 08h00';
    } else {
      aberto = false;
      proximaAbertura = 'segunda-feira às 07h00';
    }
  } else {
    if (minutos >= 7 * 60 && minutos <= 19 * 60) {
      aberto = true;
    } else {
      aberto = false;
      proximaAbertura = minutos < 7 * 60 ? 'hoje às 07h00' : 'amanhã às 07h00';
    }
  }

  return { aberto, proximaAbertura, hora, minuto, diaSemana };
}

function isHorarioComercialAberto() {
  return verificarExpedienteLojaBRT().aberto;
}

async function chamarGroqLlamaFallback(systemInstruction, contents, generationExtra = {}) {
  const groqKey = String(process.env.GROQ_API_KEY || '').trim();
  if (!groqKey) return '';

  const modelosDescontinuados = new Set(['llama-3.3-70b-versatile', 'llama-3.1-8b-instant']);
  const envGroq = String(process.env.GROQ_MODEL || '').trim();
  const modelosGroq = Array.from(new Set([
    envGroq && !modelosDescontinuados.has(envGroq) ? envGroq : null,
    'openai/gpt-oss-20b',
    'openai/gpt-oss-120b',
    'qwen/qwen3.8-27b',
  ].filter(Boolean)));

  const messages = [];
  if (systemInstruction && String(systemInstruction).trim()) {
    messages.push({ role: 'system', content: String(systemInstruction).trim() });
  }
  if (Array.isArray(contents)) {
    for (const item of contents) {
      const role = item?.role === 'model' || item?.role === 'assistant' ? 'assistant' : 'user';
      const parts = Array.isArray(item?.parts) ? item.parts : [];
      const texto = parts.map((p) => (p && typeof p.text === 'string' ? p.text : '')).filter(Boolean).join('\n').trim();
      if (texto) messages.push({ role, content: texto });
    }
  }
  if (!messages.length) return '';

  const enviarRequisicaoGroq = async (modelName, usarJsonFormat) => {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10000);
    try {
      const body = {
        model: modelName,
        messages,
        temperature: typeof generationExtra.temperature === 'number' ? generationExtra.temperature : 0.0,
        max_tokens: generationExtra.maxOutputTokens || 2048,
      };
      if (usarJsonFormat && generationExtra.responseMimeType === 'application/json') {
        body.response_format = { type: 'json_object' };
      }

      const resp = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${groqKey}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!resp.ok) {
        const errBody = await resp.text().catch(() => '');
        const err = new Error(`HTTP ${resp.status} ${errBody.slice(0, 180)}`);
        err.status = resp.status;
        throw err;
      }
      const data = await resp.json();
      const raw = String(data?.choices?.[0]?.message?.content || '').trim();
      return raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    } finally {
      clearTimeout(timeoutId);
    }
  };

  let ultimoErroGroq = null;
  for (const modelName of modelosGroq) {
    try {
      let texto = '';
      try {
        texto = await enviarRequisicaoGroq(modelName, true);
      } catch (errJson) {
        if (errJson?.status === 400 && generationExtra.responseMimeType === 'application/json') {
          texto = await enviarRequisicaoGroq(modelName, false);
        } else {
          throw errJson;
        }
      }
      if (texto) {
        console.log(`[atendimentoReceptivoService] Fallback Groq Cloud (${modelName}) respondeu com sucesso.`);
        return texto;
      }
    } catch (err) {
      ultimoErroGroq = err;
      console.warn(`[atendimentoReceptivoService] Falha no fallback Groq (${modelName}): ${err.message}`);
    }
  }
  if (ultimoErroGroq) throw ultimoErroGroq;
  return '';
}

async function chamarGeminiComResiliencia(systemInstruction, contents, modelosPrioritarios = null, generationExtra = {}) {
  const chaves = obterChavesGemini();
  const temGroq = Boolean(String(process.env.GROQ_API_KEY || '').trim());
  if (!chaves.length && !temGroq) {
    throw new Error('Nenhuma GEMINI_API_KEY ou GROQ_API_KEY configurada no ambiente.');
  }

  const padrao = ['gemini-3.5-flash-lite', 'gemini-3.5-flash'];
  const modelos = Array.isArray(modelosPrioritarios) && modelosPrioritarios.length
    ? Array.from(new Set(modelosPrioritarios.filter((m) => Boolean(m && /^gemini-3\.5-flash(?:-lite)?$/i.test(String(m))))))
    : padrao;
  if (!modelos.length) modelos.push(...padrao);

  let ultimoErro = null;

  for (const apiKey of chaves) {
    const genAI = new GoogleGenerativeAI(apiKey);

    for (const modelName of modelos) {
      const controller = new AbortController();
      const timeoutMs = 11000;
      const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const model = genAI.getGenerativeModel({
          model: modelName,
          systemInstruction,
          generationConfig: {
            temperature: 0.0,
            topP: 0.9,
            maxOutputTokens: 2048,
            ...generationExtra,
          },
        });

        const result = await model.generateContent(
          { contents },
          { signal: controller.signal }
        );
        clearTimeout(timeoutId);

        const texto = result?.response?.text?.() || '';
        if (texto.trim()) {
          return texto;
        }
      } catch (err) {
        clearTimeout(timeoutId);
        ultimoErro = err;
        console.warn(
          `[atendimentoReceptivoService] Falha no modelo ${modelName} (${err.message}). Tentando fallback...`
        );
      }
    }
  }

  if (temGroq) {
    try {
      const textoGroq = await chamarGroqLlamaFallback(systemInstruction, contents, generationExtra);
      if (textoGroq) return textoGroq;
    } catch (errGroq) {
      ultimoErro = errGroq;
    }
  }

  throw ultimoErro || new Error('Todos os modelos Gemini/Groq falharam.');
}

/**
 * Rota v3.1: Cumprimento Único 24h (sem Gemini, sem cotação de preços, sem fechamento autônomo).
 * Após o 1º cumprimento em 24h, retorna resposta vazia para manter a IA 100% silenciosa.
 */
async function processarMensagemReceptiva(mensagemCliente, sessaoOuHistorico = {}, opcoes = {}) {
  const {
    nomeCliente = '',
    telefoneReal = '',
    chaveCanonica = '',
    lidOriginal = '',
    sessionKey = '',
    chavesGreeting = null,
    jaCumprimentou24h = undefined,
    campanhaAtiva = undefined,
  } = opcoes;

  const sessaoAtiva = Array.isArray(sessaoOuHistorico)
    ? { historico: sessaoOuHistorico, itens: [], boasVindasEnviada: sessaoOuHistorico.length > 0 }
    : { ...(sessaoOuHistorico || {}) };

  const chaveCooldown = chaveCanonica || telefoneReal || sessaoAtiva.clienteTelefone || '';
  const listaChavesGreeting = Array.from(
    new Set(
      [
        ...(Array.isArray(chavesGreeting) ? chavesGreeting : []),
        chaveCanonica,
        telefoneReal,
        lidOriginal,
        sessionKey,
        sessaoAtiva.clienteTelefone,
      ].filter(Boolean)
    )
  );
  const dataHojeBRT =
    typeof redisService.obterDataHojeBRT === 'function'
      ? redisService.obterDataHojeBRT()
      : new Date().toISOString().slice(0, 10);

  // Verifica dia civil BRT na sessão (com fallback de 24h para sessões legadas)
  if (sessaoAtiva.ultimoGreetingDiaBRT) {
    sessaoAtiva.boasVindasEnviada = sessaoAtiva.ultimoGreetingDiaBRT === dataHojeBRT;
  } else {
    const VINTE_QUATRO_HORAS_MS = 24 * 60 * 60 * 1000;
    let ultimaMsgTimestamp = null;
    if (Array.isArray(sessaoAtiva.historico) && sessaoAtiva.historico.length > 0) {
      const ultimaMsg = sessaoAtiva.historico[sessaoAtiva.historico.length - 1];
      if (ultimaMsg?.timestamp) ultimaMsgTimestamp = Number(ultimaMsg.timestamp);
    }
    if (!ultimaMsgTimestamp && sessaoAtiva.atualizadoEm) {
      const t = new Date(sessaoAtiva.atualizadoEm).getTime();
      if (!Number.isNaN(t)) ultimaMsgTimestamp = t;
    }
    const expirou24h = Boolean(ultimaMsgTimestamp && (Date.now() - ultimaMsgTimestamp > VINTE_QUATRO_HORAS_MS));
    if (expirou24h) {
      sessaoAtiva.boasVindasEnviada = false;
    }
  }

  let jaCumprimentou = jaCumprimentou24h !== undefined
    ? Boolean(jaCumprimentou24h)
    : Boolean(sessaoAtiva.boasVindasEnviada);

  if (!jaCumprimentou && listaChavesGreeting.length > 0 && typeof redisService.verificarGreeting === 'function') {
    try {
      jaCumprimentou = await redisService.verificarGreeting(listaChavesGreeting);
    } catch (_) {}
  }

  if (jaCumprimentou) {
    if (listaChavesGreeting.length > 0 && typeof redisService.registrarGreeting === 'function') {
      redisService.registrarGreeting(listaChavesGreeting).catch(() => {});
    }
    return {
      resposta: '',
      silencioEscutadora: true,
      motivoSilencio: 'COOLDOWN_GREETING_24H',
      transbordoHumano: false,
      pedidoFechado: false,
      enviarLocalizacao: false,
      dadosPedido: null,
      sessaoAtualizada: { ...sessaoAtiva, boasVindasEnviada: true, ultimoGreetingDiaBRT: dataHojeBRT },
      enviarLogo: false,
      tipoBotoes: null,
      produtosConsultados: [],
    };
  }

  // Se cliente recebeu campanha recente (D+15, Churrasco, Água, Oferta), pula cumprimento genérico
  let campanha = campanhaAtiva !== undefined ? campanhaAtiva : null;
  if (campanha === null && (telefoneReal || chaveCooldown) && typeof redisService.obterCampanhaEnviadaCliente === 'function') {
    try {
      campanha = await redisService.obterCampanhaEnviadaCliente(telefoneReal || chaveCooldown);
    } catch (_) {}
  }

  if (campanha) {
    if (listaChavesGreeting.length > 0 && typeof redisService.registrarGreeting === 'function') {
      await redisService.registrarGreeting(listaChavesGreeting).catch(() => {});
    }
    return {
      resposta: '',
      silencioEscutadora: true,
      motivoSilencio: 'CAMPANHA_RECENTE_ATIVA',
      transbordoHumano: false,
      pedidoFechado: false,
      enviarLocalizacao: false,
      dadosPedido: null,
      sessaoAtualizada: { ...sessaoAtiva, boasVindasEnviada: true, ultimoGreetingDiaBRT: dataHojeBRT },
      enviarLogo: false,
      tipoBotoes: null,
      produtosConsultados: [],
    };
  }

  // Reserva atômica ANTES de enviar o cumprimento (elimina race condition entre 2 mensagens simultâneas ou aliases @lid/telefone)
  if (listaChavesGreeting.length > 0) {
    if (typeof redisService.reservarGreetingAtomico === 'function') {
      const reservado = await redisService.reservarGreetingAtomico(listaChavesGreeting).catch(() => true);
      if (!reservado) {
        return {
          resposta: '',
          silencioEscutadora: true,
          motivoSilencio: 'COOLDOWN_GREETING_24H',
          transbordoHumano: false,
          pedidoFechado: false,
          enviarLocalizacao: false,
          dadosPedido: null,
          sessaoAtualizada: { ...sessaoAtiva, boasVindasEnviada: true, ultimoGreetingDiaBRT: dataHojeBRT },
          enviarLogo: false,
          tipoBotoes: null,
          produtosConsultados: [],
        };
      }
    } else if (typeof redisService.registrarGreeting === 'function') {
      await redisService.registrarGreeting(listaChavesGreeting).catch(() => {});
    }
  }

  const aberto = isHorarioComercialAberto();
  const testador = redisService && typeof redisService.isNumeroTestador === 'function'
    ? redisService.isNumeroTestador(telefoneReal || chaveCooldown || '')
    : false;
  const foraDeExpediente = !aberto && !testador;

  const respostaCumprimento = montarCumprimentoSimples(nomeCliente, { foraDeExpediente });

  return {
    resposta: respostaCumprimento,
    silencioEscutadora: false,
    transbordoHumano: false,
    pedidoFechado: false,
    enviarLocalizacao: false,
    dadosPedido: null,
    sessaoAtualizada: {
      ...sessaoAtiva,
      etapa: 'ESCUTADORA',
      boasVindasEnviada: true,
      ultimoGreetingDiaBRT: dataHojeBRT,
    },
    enviarLogo: true,
    tipoBotoes: null,
    produtosConsultados: [],
  };
}

function normalizarUnidadeEtiqueta(rawUn = '', descricao = '') {
  const u = String(rawUn || '').trim().toUpperCase();
  if (/^(KG|K|KL|KILO|KILOS|QUILO|QUILOS)$/.test(u)) return 'KG';
  if (/^(G|GR|GRAMA|GRAMAS)$/.test(u)) return 'G';
  if (/^(UN|UND|UNID|UNIDADE|UNIDADES|GALAO|GALÃO|GALOES|GALÕES|GARRAFAO|GARRAFÃO|PECA|PEÇA|PECAS|PEÇAS|X)$/.test(u)) return 'UN';
  if (/^(PCT|PACOTE|PACOTES|SAQUINHO|SAQUINHOS)$/.test(u)) return 'PCT';
  if (/^(FD|FARDO|FARDOS)$/.test(u)) return 'FD';
  if (/^(CX|CAIXA|CAIXAS)$/.test(u)) return 'CX';
  if (/^(L|LT|LITRO|LITROS)$/.test(u)) return 'LT';
  if (/^(BD|BANDEJA|BANDEJAS)$/.test(u)) return 'BD';
  if (/^(R\$|REAIS|\$)$/.test(u)) return 'R$';

  const d = String(descricao || '').toLowerCase();
  if (/\b(agua|água|galao|galão|20l|refrigerante|coca|guarana|guaraná|cerveja|heineken|carvao|carvão|queijo|doce|oleo|óleo|azeite|arroz|feijao|feijão|farinha|leite|batata|tomate|macarrao|macarrão|sal)\b/i.test(d)) {
    return 'UN';
  }
  if (/\b(patinho|alcatra|contra|picanha|cha|chã|acem|acém|paleta|fraldinha|costela|maminha|file|filé|bife|carne|frango|coxa|sobrecoxa|coxinha|asa|peito|tulipa|linguica|linguiça|pernil|lombo|bacon|coracao|coração|lagarto|musculo|músculo|bovino|suino|suíno)\b/i.test(d)) {
    return 'KG';
  }
  return 'UN';
}

function extrairCorteEDescricao(textoItem = '') {
  let raw = String(textoItem || '').trim();
  let preparo = '';

  // 1. Extrai parênteses explícitos ex: "Patinho Bovino (moído 2x)"
  const parenMatch = raw.match(/\(([^)]+)\)\s*$/);
  if (parenMatch) {
    preparo = parenMatch[1].trim();
    raw = raw.slice(0, parenMatch.index).replace(/[\s_*]+$/g, '').trim();
  }

  // 2. Extrai sufixos de corte/preparo comuns no balcão (incluindo modificadores combinados ex: "moído 2x bem fininho")
  const regexPreparo = /\b(mo[ií]d[ao](?:\s*\d+\s*x|\s*\d+\s*vezes|\s*bem\s*fininh[ao]|\s*fin[ao]|\s*gross[ao]|\s*de\s*\d+[ªa])*|em\s+bifes?(?:\s+(?:bem\s+)?(?:finos?|m[eé]dios?|grossos?|para\s+\w+|p\/\s*\w+))*|bife(?:\s+(?:bem\s+)?(?:fino|m[eé]dio|grosso|para\s+\w+|p\/\s*\w+))*|picad[ao](?:\s+(?:para|p\/)\s+[\w\s]+|\s+em\s+cubos|\s+miudinho)?|em\s+tiras|em\s+cubos|para\s+(?:strogonoff|estrogonofe|panela|churrasco|bife|rol[eê])|p\/\s*(?:strogonoff|estrogonofe|panela|churrasco|bife)|sem\s+gordura|com\s+gordura|sem\s+osso|com\s+osso|bem\s+limp[ao]|limp[ao]|fatiad[ao]|inteir[ao]|cortad[ao](?:\s+em\s+[\w\s]+)?|dividid[ao]\s+em\s+\d+(?:\s+saquinhos?(?:\s+de\s+\d+(?:g|kg))?)?)\b/i;

  const matchPrep = raw.match(regexPreparo);
  if (matchPrep) {
    const achado = matchPrep[0].trim();
    const semPrep = (raw.slice(0, matchPrep.index) + ' ' + raw.slice(matchPrep.index + achado.length))
      .replace(/\s{2,}/g, ' ')
      .replace(/^[\s\-–,]+|[\s\-–,]+$/g, '')
      .trim();

    if (semPrep.length >= 3) {
      preparo = preparo ? `${preparo}; ${achado}` : achado;
      raw = semPrep;
    } else if (!preparo) {
      // Caso como "carne moída 2x" -> mantém "Carne Moída" e destaca preparo
      preparo = achado;
    }
  }

  // Limpa conectivos soltos nas pontas
  raw = raw.replace(/^(?:de|do|da|-\s*)+/i, '').replace(/[\s\-–]+$/g, '').trim();

  return {
    descricao: raw || textoItem.trim(),
    preparo: preparo.trim(),
  };
}

function limparLinhaMarkdownWhatsApp(linha = '') {
  return String(linha || '')
    .replace(/^[>\s•\-\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]+/u, '')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/_([^_]+)_/g, '$1')
    .replace(/\*\*/g, '')
    .replace(/\s+_\s*(?=\()/g, ' ')
    .replace(/^[*_]+|[*_]+$/g, '')
    .replace(/^[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\s]+/u, '')
    .trim();
}

function normalizarChavePreco(texto = '') {
  return String(texto || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\b(bovin[oa]|suin[oa]|de\s+porco|carne|de|do|da)\b/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function registrarCotacaoMapa(mapaPrecosKg, nomeBruto, valorNum) {
  const val = Number(valorNum);
  if (!nomeBruto || !Number.isFinite(val) || val < 10) return;
  const completo = normalizarChavePreco(nomeBruto);
  if (completo && completo.length >= 3) {
    mapaPrecosKg.set(completo, val);
    const tokens = completo.split(/\s+/).filter((tk) => tk.length >= 4);
    if (tokens[0]) mapaPrecosKg.set(tokens[0], val);
  }
}

function buscarPrecoPorKgNoMapa(mapaPrecosKg, descricao = '') {
  if (!mapaPrecosKg || mapaPrecosKg.size === 0) return null;
  const chave = normalizarChavePreco(descricao);
  if (!chave) return null;
  if (mapaPrecosKg.has(chave)) return mapaPrecosKg.get(chave);
  const tokens = chave.split(/\s+/).filter((tk) => tk.length >= 4);
  for (const tk of tokens) {
    if (mapaPrecosKg.has(tk)) return mapaPrecosKg.get(tk);
  }
  return null;
}

/**
 * Parser determinístico (pipes `|`, quebras de linha, vírgulas ou resumo copiado do WhatsApp).
 * Usado em `#etiqueta` e como fallback resiliente caso Gemini esteja indisponível/offline.
 */
function parsearTextoEtiquetaDeterministico(texto = '', metadados = {}) {
  const textoPreLimpo = String(texto || '')
    .replace(/(\d),(\d)/g, '$1.$2')
    .replace(/(\d+)\.(?=[a-zA-ZÀ-ÿ])/g, '$1 ');
  const linhasRaw = textoPreLimpo.split(/[\n|]+/);

  const mapaPrecosKg = new Map();
  const segmentos = [];
  for (const l of linhasRaw) {
    let limpa = limparLinhaMarkdownWhatsApp(l);
    if (!limpa) continue;
    if (/https?:\/\/\S+/i.test(limpa)) continue;
    if (/^(?:obs\s*audio\s*:\s*)?(?:audio\s+de\s+atendimento|saudacao\s+inicial|.*sem\s+pedido\s+de\s+produtos)/i.test(limpa)) {
      continue;
    }
    if (/^(resumo do pedido|se precisar corrigir|se precisar ajustar|por favor, confira|para mandar para a impressora|confira os itens|confira se os itens|valores das carnes|escutadora|a[çc]ougue|mercearia\s*\/\s*frios|total\s*:)/i.test(limpa)) {
      continue;
    }
    // Ignora sublinhas informativas de preço vindas de resumos copiados ("• Preço informado: R$ 55.99/kg")
    if (/^(?:pre[çc]o\s+(?:informado|de\s+balc[aã]o)|ref)\s*:/i.test(limpa)) {
      continue;
    }
    // Remove marcadores de transcrição e prefixos naturais de conversa quando seguidos de itens reais
    limpa = limpa
      .replace(/^\[(?:[aá]udio|foto)[^\]]*\]:\s*/i, '')
      .replace(/^(?:[oó]timo,?\s*)?(?:pedido\s+(?:confirmado|anotado))[!.,:\s-]*/i, '')
      .replace(/^(?:oi|ol[aá]|bom\s+dia|boa\s+tarde|boa\s+noite|ah|fechado|combinado|beleza)[!.,\s]+(?=\S)/i, '')
      .replace(/^(?:eu\s+)?(?:quero|queria|gostaria\s+de|me\s+v[eê]|manda|separa|vou\s+mandar|pode\s+(?:mandar|separar|colocar|adicionar)|vou\s+querer|preciso\s+de|adiciona|adicione|coloca|coloque|bota|bote|inclui|inclua|acrescenta|acrescente|mais)\s+/i, '')
      .replace(/\s+(?:tamb[eé]m|por\s+favor|pfv|obrigad[oa]|agora)[!.\s]*$/i, '')
      .trim();
    if (!limpa) continue;

    if (/^(entrega|endere[çc]o|pagamento|pgto|cliente|nome|obs|observa[çc][aã]o)\s*:/i.test(limpa)) {
      segmentos.push(limpa);
      continue;
    }

    // Divide por vírgula ou " e " quando separa itens/endereço/pagamento distintos
    const ehEnderecoComNumero = /\b(rua|av|avenida|travessa|estrada|rodovia|alameda)\b/i.test(limpa) && !/\b(patinho|alcatra|contra|picanha|cha|chã|acem|acém|paleta|fraldinha|costela|frango|linguica|linguiça|agua|água|carvao|carvão|queijo|leite|lombo)\b/i.test(limpa);
    const subVirgula = ehEnderecoComNumero
      ? limpa.split(/,\s+(?=(?:pago\s+|pagamento|pgto|pix|cart[aã]o|credito|cr[eé]dito|debito|d[eé]bito|dinheiro))/i)
      : limpa.split(/,\s+(?=(?:\d|k\s+|meio|um|uma|dois|duas|r\$|rua|av|avenida|travessa|estrada|entrega|pago\s+|pagamento|pgto|pix|cart[aã]o|credito|cr[eé]dito|debito|d[eé]bito|dinheiro|retira|balc[aã]o|cliente\s*:|[a-zA-ZÀ-ÿ\s]+\s+\d{2,3}\.\d{2}\s*\/?\s*k))/i);

    for (const sv of subVirgula) {
      const subE = sv.split(/\s+e\s+(?=\d+(?:\.\d+)?\s*(?:kg|k|kilos?|quilos?|g|gr|gramas?|un|und|unid|pct|pacotes?|cx|caixas?|gal[aã]o|gal[oõ]es|[aá]gua|patinho|alcatra|contra|picanha|ch[aã]|ac[eé]m|paleta|fraldinha|costela|lombo|frango|lingui[çc]a|carv[aã]o|queijo)|meio\s+(?:kg|k|quilo|kilo)|r\$\s*\d)/i);
      for (const sp of subE) {
        const s = sp.trim();
        if (s) segmentos.push(s);
      }
    }
  }

  let clienteNome = metadados.clienteNome || '';
  let enderecoEntrega = metadados.enderecoEntrega || '';
  let formaPagamento = metadados.formaPagamento || '';
  let observacoesGerais = '';
  const itens = [];

  for (const seg of segmentos) {
    if (/https?:\/\/\S+/i.test(seg)) continue;

    // Captura cotações de preço por kg ditas na conversa (ex: "Paleta bovina 44.99kg", "Patinho 55.99/kg", "Acém R$ 44.99 kg")
    // Nunca transforma cotação em item pedido!
    const mCotacao = seg.match(/^([a-zA-ZÀ-ÿ][a-zA-ZÀ-ÿ\s]{2,42}?)\s*[:\-–]?\s*(?:est[aá]|sai|fica|custa)?\s*(?:r\$\s*)?(\d{2,3}\.\d{2})\s*(?:o\s*)?\/?\s*(?:kg|kilo|quilo|k)?\s*$/i);
    if (mCotacao && Number(mCotacao[2]) >= 10) {
      registrarCotacaoMapa(mapaPrecosKg, mCotacao[1], mCotacao[2]);
      continue;
    }

    const mCliente = seg.match(/^(?:cliente|nome)\s*:\s*(.+)$/i);
    if (mCliente) {
      clienteNome = mCliente[1].trim();
      continue;
    }

    const mEnd = seg.match(/^(?:entrega(?:\s+(?:na|no|em))?|endere[çc]o|local)\s*[:\-]?\s*(.+)$/i);
    if (mEnd && /\b(rua|av|avenida|travessa|estrada|rodovia|alameda|condom[ií]nio|lote|quadra|centro|cavaleiros|imbetiba|aroeira|gl[oó]ria|visconde|miramar|balc[aã]o|retira|\d+)\b/i.test(mEnd[1])) {
      const val = limparEnderecoComanda(mEnd[1].trim());
      if (!/^_?a confirmar_?$/i.test(val)) enderecoEntrega = val;
      continue;
    }

    const mPgto = seg.match(/^(?:pagamento(?:\s+(?:no|na|em|com))?|pago(?:\s+(?:no|na|em|com))?|pgto|forma de pagamento)\s*[:\-]?\s*(.+)$/i);
    if (mPgto) {
      const val = mPgto[1].trim();
      if (!/^_?a confirmar_?$/i.test(val)) formaPagamento = val;
      continue;
    }

    const mObs = seg.match(/^(?:obs|observa[çc][aã]o|observa[çc][oõ]es)\s*:\s*(.+)$/i);
    if (mObs) {
      const txtObs = mObs[1].trim();
      if (!/sem\s+pedido\s+de\s+produtos/i.test(txtObs)) {
        observacoesGerais = observacoesGerais ? `${observacoesGerais}; ${txtObs}` : txtObs;
      }
      continue;
    }

    // Heurística de endereço puro (inclusive frases como "Pode entregar na Rua X, 31" ou "Edifício ...")
    const segSemPrefixoEnd = seg
      .replace(/^(?:meu\s+endere[çc]o\s+(?:[eé]|fica\s+(?:na|no))|pode\s+(?:entregar|mandar|enviar)\s+(?:na|no|em|para)|entregar?\s+(?:na|no|em|para)|endere[çc]o\s*[:\-]?)\s+/i, '')
      .trim();
    const temPalavraCarneOuItem = /\b(patinho|alcatra|contra|picanha|cha|chã|acem|acém|paleta|fraldinha|costela|maminha|file|filé|bife|carne|frango|linguica|linguiça|lombo|pernil|agua|água|galao|galão|carvao|carvão|queijo|leite|arroz|feijao|feijão|oleo|óleo|refrigerante|coca|guarana)\b/i.test(segSemPrefixoEnd);
    const temPadraoEndereco = /\b(rua|av\.?|avenida|travessa|estrada|rodovia|alameda|pra[çc]a|largo|servid[aã]o|condom[ií]nio|edif[ií]cio|pr[eé]dio|lote|quadra|retirada|retira\s+no\s+balc[aã]o|balc[aã]o)\b/i.test(segSemPrefixoEnd);
    const temBairroComNumero = /\b(centro|cavaleiros|imbetiba|aroeira|gl[oó]ria|visconde|miramar|riviera|lagoa|granja|aeroporto|praia campista|cancela preta|sol y mar|novo horizonte)\b/i.test(segSemPrefixoEnd) && /(\d+|casa|apto|apartamento|bloco|-)/i.test(segSemPrefixoEnd);

    if (!temPalavraCarneOuItem && (temPadraoEndereco || temBairroComNumero)) {
      const endLimpo = limparEnderecoComanda(segSemPrefixoEnd);
      enderecoEntrega = /balc[aã]o|retira/i.test(endLimpo) && endLimpo.length < 35 ? 'Retirada no Balcão' : endLimpo;
      continue;
    }

    // Heurística de pagamento puro
    const ehPagamentoPuro = !temPalavraCarneOuItem && /\b(pix|cart[aã]o|cr[eé]dito|d[eé]bito|dinheiro|maquininha|esp[eé]cie|troco\s+p(?:ara|\/)?)\b/i.test(seg);
    if (ehPagamentoPuro && seg.length <= 60) {
      formaPagamento = seg;
      continue;
    }

    // Extrai eventual prazo de entrega de frases longas conversacionais (ex: "... entregar ate as 12 horas ...")
    const mPrazo = seg.match(/\b(?:entregar?(?:\s+pra\s+mim)?|entrega)\s+(?:at[eé]\s+(?:as|às)?\s*\d{1,2}(?::\d{2}|\s*h(?:oras?)?)?|\d{1,2}(?::\d{2}|\s*h(?:oras?)?))\b/i);
    if (mPrazo && seg.length > 60) {
      const prazoTxt = mPrazo[0].replace(/pra\s+mim\s+/i, '').trim();
      if (!observacoesGerais.toLowerCase().includes(prazoTxt.toLowerCase())) {
        observacoesGerais = observacoesGerais ? `${observacoesGerais}; ${prazoTxt}` : prazoTxt;
      }
    }

    // Bloqueia frases conversacionais/técnicas longas (ex: suporte técnico, áudio longo "fazendo favor... ta bom?")
    const ehFraseConversacional =
      seg.length > 85 ||
      /\b(fazendo\s+favor|eu\s+agrade[çc]o|t[aá]\s+bom|impressora|comando\s+no\s+computador|conex[aã]o\s+dura|pode\s+usar|remotedesktop)\b/i.test(seg);
    if (ehFraseConversacional) {
      const mItemInicioLongo = seg.match(/^(um|uma|dois|duas|\d+(?:\.\d+)?)\s+(queijo|leite|[aá]gua|patinho|alcatra|picanha|ac[eé]m|paleta|lombo|frango|lingui[çc]a)\b/i);
      if (mItemInicioLongo) {
        const qIni = /^uma?$/i.test(mItemInicioLongo[1]) ? '1' : (/^(dois|duas)$/i.test(mItemInicioLongo[1]) ? '2' : mItemInicioLongo[1]);
        const descIni = mItemInicioLongo[2];
        const prepSemi = /semi\s*desnatad/i.test(seg) ? 'semi desnatado misturado' : '';
        itens.push({
          descricao: descIni,
          quantidade: qIni,
          unidade: normalizarUnidadeEtiqueta('', descIni),
          preparo: prepSemi,
        });
      }
      continue;
    }

    // Ignora perguntas ou saudações/confirmações conversacionais sem produto
    if (/\?\s*$/.test(seg) && !/^\d/.test(seg)) {
      continue;
    }
    if (/^(oi|ol[aá]|bom dia|boa tarde|boa noite|tudo bem|ok|okay|sim|n[aã]o|obrigad[oa]|valeu|combinado|certo|certinho|perfeito|beleza|anotado|pode deixar|pedido confirmado|pedido anotado)[!.,\s]*$/i.test(seg)) {
      continue;
    }
    if (!/^\d/.test(seg) && !temPalavraCarneOuItem && /^(combinado|certo|perfeito|beleza|pode deixar|j[aá]\s+estou|j[aá]\s+vou|aguarde|aguardo|um\s+momento|s[oó]\s+um|obrigad|fala\s+meu|preciso\s+que\s+algu[eé]m|eu\s+recebi)/i.test(seg)) {
      continue;
    }

    // Parse de item com quantidade + unidade (ou pedido em reais R$)
    let quantidade = '1';
    let unidadeRaw = '';
    let valorPedidoReais = null;
    let resto = seg;

    // Caso 0: Pedido por valor em reais ("R$ 40 de patinho moído", "40 reais de acém", "35$ de paleta")
    const mReaisInicio = seg.match(/^r\$\s*(\d+(?:\.\d{1,2})?)\s*(?:de\s+|-\s*)?(.+)$/i);
    const mReaisSufixo = !mReaisInicio
      ? seg.match(/^(\d+(?:\.\d{1,2})?)\s*(?:reais|r\$|\$)\s*(?:de\s+|-\s*)?(.+)$/i)
      : null;
    if (mReaisInicio || mReaisSufixo) {
      const mVal = mReaisInicio || mReaisSufixo;
      valorPedidoReais = Number(mVal[1]);
      quantidade = String(mVal[1]);
      unidadeRaw = 'R$';
      resto = mVal[2];
    } else {
      // Caso 1: "2 saquinhos de 500g de patinho moído"
      const mSaq = seg.match(/^(\d+)\s*(?:saquinhos?|pacotes?|pcts?|bandejas?)\s*(?:de\s+)?(\d+(?:\.\d+)?\s*(?:g|gr|kg))\s*(?:de\s+)?(.+)$/i);
      if (mSaq) {
        const qtdSacos = Number(mSaq[1]) || 1;
        const pesoRaw = mSaq[2].toLowerCase().replace(/\s+/g, '');
        const gramas = pesoRaw.endsWith('kg')
          ? parseFloat(pesoRaw) * 1000
          : parseFloat(pesoRaw);
        const totalKg = Number(((qtdSacos * gramas) / 1000).toFixed(2));
        quantidade = String(totalKg);
        const detalheSaco = `${qtdSacos} saquinhos de ${mSaq[2].trim()}`;
        const { descricao, preparo } = extrairCorteEDescricao(mSaq[3]);
        itens.push({
          descricao,
          quantidade,
          unidade: 'KG',
          preparo: preparo ? `${preparo} (${detalheSaco})` : detalheSaco,
        });
        continue;
      }

      // Caso 2: "meio quilo / 1/2 kg / k patinho / 1k paleta / 1.k. lombo / um queijo / 12 caixas"
      const mMeio = seg.match(/^(?:meio\s+(?:k\.?|kg|quilo|kilo)|1\/2\s*(?:k\.?|kg|quilo|kilo))\s*(?:de\s+|-\s*)?(.+)$/i);
      const mKLose = !mMeio ? seg.match(/^k\.?\s+(?:de\s+|-\s*)?(.+)$/i) : null;
      const mNumK = !mMeio && !mKLose ? seg.match(/^(\d+(?:\.\d+)?)\s*\.?\s*k\.?\b\s*(?:de\s+|-\s*)?(.+)$/i) : null;
      const mWordQtd = !mMeio && !mKLose && !mNumK ? seg.match(/^(um|uma|dois|duas|tr[eê]s|quatro|cinco)\s+(?:de\s+|-\s*)?(.+)$/i) : null;

      if (mMeio) {
        quantidade = '0.5';
        unidadeRaw = 'KG';
        resto = mMeio[1];
      } else if (mKLose) {
        quantidade = '1';
        unidadeRaw = 'KG';
        resto = mKLose[1];
      } else if (mNumK) {
        quantidade = mNumK[1];
        unidadeRaw = 'KG';
        resto = mNumK[2];
      } else if (mWordQtd) {
        const mapaNum = { um: '1', uma: '1', dois: '2', duas: '2', tres: '3', três: '3', quatro: '4', cinco: '5' };
        quantidade = mapaNum[mWordQtd[1].toLowerCase()] || '1';
        const mUnDepois = mWordQtd[2].match(/^(kg|kilos?|quilos?|cx|caixas?|pct|pacotes?|fd|fardos?|lt|litros?|gal[aã]o|gal[oõ]es)\b\s*(?:de\s+|-\s*)?(.+)$/i);
        if (mUnDepois) {
          unidadeRaw = mUnDepois[1];
          resto = mUnDepois[2];
        } else {
          resto = mWordQtd[2];
        }
      } else {
        const mQtdUn = seg.match(/^(\d+(?:\.\d+)?)\s*(kg|kilos?|quilos?|g|gr|gramas?|un|und|unid|unidades?|pct|pacotes?|fd|fardos?|cx|caixas?|lt?|litros?|gal[aã]o|gal[oõ]es|garraf[aã]o|bandejas?|pe[çc]as?|x)\b\s*(?:de\s+|-\s*)?(.+)$/i);
        if (mQtdUn) {
          quantidade = mQtdUn[1];
          unidadeRaw = mQtdUn[2];
          resto = mQtdUn[3];
        } else {
          const mQtd = seg.match(/^(\d+(?:\.\d+)?)\s+(?:de\s+|-\s*)?(.+)$/i);
          if (mQtd) {
            quantidade = mQtd[1];
            resto = mQtd[2];
          }
        }
      }
    }

    // Extrai preço explícito ao final da linha (ex: "— *R$ 39,90*" copiado do #resumo) antes de ler corte/descrição
    let precoInformadoLinha = null;
    const mPrecoFinal = resto.match(/\s*[—\-–]\s*R\$\s*(\d+(?:\.\d{1,2})?)\s*$/i);
    if (mPrecoFinal) {
      const val = parseFloat(mPrecoFinal[1]);
      if (Number.isFinite(val) && val > 0) precoInformadoLinha = val;
      resto = resto.slice(0, mPrecoFinal.index).trim();
    }

    const { descricao: descBruta, preparo } = extrairCorteEDescricao(resto);
    const descricao = limparNomeItemTermica(descBruta);
    if (!descricao) continue;

    const unidade = valorPedidoReais > 0 ? 'R$' : normalizarUnidadeEtiqueta(unidadeRaw, descricao);
    const itemParsed = {
      descricao,
      quantidade: String(quantidade),
      unidade,
      preparo,
    };
    if (valorPedidoReais !== null && valorPedidoReais > 0) itemParsed.valorPedidoReais = valorPedidoReais;
    if (precoInformadoLinha !== null) itemParsed.precoInformado = precoInformadoLinha;
    itens.push(itemParsed);
  }

  // Anexa preço/kg cotado na conversa apenas aos itens realmente pedidos
  itens.forEach((it) => {
    if (!it.precoPorKg && !it.valorPedidoReais) {
      const precoRef = buscarPrecoPorKgNoMapa(mapaPrecosKg, it.descricao);
      if (precoRef) it.precoPorKg = precoRef;
    }
  });

  return {
    clienteNome: clienteNome || metadados.clienteNome || 'Cliente Balcao',
    clienteTelefone: metadados.clienteTelefone || '',
    enderecoEntrega: limparEnderecoComanda(enderecoEntrega || metadados.enderecoEntrega || '') || 'A confirmar',
    formaPagamento: formaPagamento || metadados.formaPagamento || 'A confirmar',
    observacoesGerais,
    itens,
  };
}

function formatarTranscricaoHistorico(historico = []) {
  if (!Array.isArray(historico)) return String(historico || '');
  return historico
    .map((t) => {
      if (!t) return '';
      const content = String(t.content || t.texto || t.body || '').trim();
      if (!content) return '';
      const autor = t.nomeAutor || (t.role === 'attendant' || t.role === 'model' || t.fromMe ? 'Atendente/Balcão' : 'Cliente');
      return `[${autor}]: ${content}`;
    })
    .filter(Boolean)
    .join('\n');
}

function sanitizarPedidoExtraido(raw = {}, fallbackMeta = {}) {
  const itensRaw = Array.isArray(raw.itens) ? raw.itens : [];
  const itens = itensRaw
    .filter((it) => it && (it.descricao || it.nome || it.produto))
    .map((it) => {
      const descricao = limparNomeItemTermica(String(it.descricao || it.nome || it.produto || '').trim());
      let valorPedidoReais = it.valorPedidoReais !== undefined && it.valorPedidoReais !== null && Number(it.valorPedidoReais) > 0
        ? Number(it.valorPedidoReais)
        : null;
      let precoInformado = it.precoInformado !== undefined && it.precoInformado !== null && Number(it.precoInformado) > 0
        ? Number(it.precoInformado)
        : null;
      const ehMercearia = classificarSetorItem({ descricao, unidade: '' }) === 'MERCEARIA';

      let rawQtd = String(it.quantidade ?? '1').replace(',', '.').trim() || '1';
      let rawUn = String(it.unidade || '').trim();

      if (valorPedidoReais && ehMercearia) {
        if (!precoInformado) precoInformado = valorPedidoReais;
        const qtdNum = Number(rawQtd);
        if (!Number.isFinite(qtdNum) || Math.abs(qtdNum - valorPedidoReais) < 0.01) {
          rawQtd = '1';
        }
        if (/^r\$$/i.test(rawUn)) {
          rawUn = '';
        }
        valorPedidoReais = null;
      }

      const quantidade = valorPedidoReais ? String(valorPedidoReais) : rawQtd;
      const unidade = valorPedidoReais ? 'R$' : normalizarUnidadeEtiqueta(rawUn, descricao);
      const preparo = String(it.preparo || it.observacao_corte || it.corte || '').trim();
      const itemLimpo = { descricao, quantidade, unidade, preparo };
      if (valorPedidoReais) itemLimpo.valorPedidoReais = valorPedidoReais;
      if (it.precoPorKg !== undefined && it.precoPorKg !== null && Number(it.precoPorKg) > 0) {
        itemLimpo.precoPorKg = Number(it.precoPorKg);
      }
      if (precoInformado) {
        itemLimpo.precoInformado = precoInformado;
      }
      return itemLimpo;
    });

  return {
    clienteNome: String(raw.clienteNome || raw.cliente_nome || fallbackMeta.clienteNome || 'Cliente Balcao').trim(),
    clienteTelefone: String(raw.clienteTelefone || fallbackMeta.clienteTelefone || '').trim(),
    enderecoEntrega: limparEnderecoComanda(String(raw.enderecoEntrega || raw.endereco || fallbackMeta.enderecoEntrega || 'A confirmar').trim()) || 'A confirmar',
    formaPagamento: String(raw.formaPagamento || raw.forma_pagamento || fallbackMeta.formaPagamento || 'A confirmar').trim(),
    observacoesGerais: String(raw.observacoesGerais || raw.observacoes || '').trim(),
    itens,
  };
}

/**
 * IA Escutadora: extrai o pedido estruturado (itens, quantidades, unidades, cortes/preparo, entrega e pagamento)
 * a partir do histórico silencioso ou de texto explícito (#etiqueta).
 * NUNCA inventa preços não ditos na conversa!
 */
async function extrairPedidoEstruturadoEscutadora(historicoOuTexto, opcoes = {}) {
  const {
    clienteNome = '',
    clienteTelefone = '',
    enderecoEntrega = '',
    formaPagamento = '',
    textoExplicito = '',
    isEtiquetaExplicita = false,
    previaAnterior = null,
  } = opcoes;

  const fallbackMeta = { clienteNome, clienteTelefone, enderecoEntrega, formaPagamento };
  const textoBase = isEtiquetaExplicita
    ? String(textoExplicito || (typeof historicoOuTexto === 'string' ? historicoOuTexto : '')).trim()
    : (typeof historicoOuTexto === 'string' ? historicoOuTexto : formatarTranscricaoHistorico(historicoOuTexto));

  if (!textoBase) {
    return previaAnterior ? sanitizarPedidoExtraido(previaAnterior, fallbackMeta) : { ...fallbackMeta, observacoesGerais: '', itens: [] };
  }

  // Fallback determinístico imediato para garantir zero perda de dados caso Gemini falhe ou esteja offline
  const textoParaDeterministico = isEtiquetaExplicita
    ? textoBase
    : (Array.isArray(historicoOuTexto)
      ? historicoOuTexto.map((t) => String(t?.content || t?.texto || t?.body || '').trim()).filter(Boolean).join('\n')
      : textoBase);
  const deterministico = parsearTextoEtiquetaDeterministico(textoParaDeterministico, fallbackMeta);

  // Se for comando explícito estruturado com pipe `|` ou resumo copiado, já garante extração fiel e instantânea se não houver necessidade de desambiguação
  const ehTextoEstruturadoPipe = isEtiquetaExplicita && (textoBase.includes('|') || textoBase.includes('Resumo do Pedido'));
  const chaves = obterChavesGemini();

  if (ehTextoEstruturadoPipe && deterministico.itens.length > 0) {
    return deterministico;
  }

  if (!chaves.length) {
    return deterministico;
  }

  const contextoPrevia = previaAnterior
    ? `\nPRÉVIA ANTERIOR DO #resumo (atualize com eventuais ajustes das mensagens mais recentes):\n${JSON.stringify(previaAnterior)}\n`
    : '';

  const systemInstruction = `Você é a IA Escutadora do Açougue e Mercearia Coisas da Roça (Macaé/RJ).
Sua única tarefa é ler ${isEtiquetaExplicita ? 'a instrução explícita enviada pela atendente para etiqueta' : 'a transcrição silenciosa entre cliente e balcão'} e extrair um JSON estrito do pedido combinado.

REGRAS OBRIGATÓRIAS:
1. Extraia SOMENTE itens explicitamente pedidos pelo [Cliente] na conversa atual (quantidades, unidades KG, G, UN, PCT, FD, CX, LT, R$, detalhes de corte/preparo, endereço/retirada e forma de pagamento). NUNCA inclua itens mencionados apenas pelo [Balcão] (ofertas, promoções, sugestões recusadas ou referências a compras antigas de outros dias) e NUNCA invente ou adivinhe itens não ditos na conversa.
2. NUNCA transforme tabelas ou respostas de cotação de preço/kg da atendente (ex: "Paleta 44,99 kg, Patinho 55,99 kg, Acém 44,99 kg") em itens pedidos! Se o cliente NÃO pediu aquele corte, descarte-o; se pediu, coloque o preço/kg citado apenas no campo "precoPorKg" (nunca cole o preço dentro de "descricao").
3. NUNCA invente, deduza ou estime preços em R$! Deixe "precoPorKg": null e "precoInformado": null a menos que um preço tenha sido explicitamente dito no texto.
4. "valorPedidoReais" deve ser preenchido EXCLUSIVAMENTE quando o cliente pede carne/corte do açougue por valor em dinheiro (ex: "me vê R$ 40 de patinho moído", com "unidade": "R$"). Quando o balcão informa o preço unitário de um produto de mercearia/unidade (ex: "pote de sorvete R$ 29,99"), use "quantidade": "1", "unidade": "UN", "precoInformado": 29.99 e "valorPedidoReais": null.
5. Coloque TODO detalhe de corte, moagem ou preparo (ex: "moído 2x", "bife fino", "picado para panela", "2 saquinhos de 500g", "sem gordura", "semi desnatado misturado") no campo "preparo".
6. NUNCA copie frases conversacionais, pedidos de favor, links ou horários de entrega dentro de "descricao" — prazos como "entregar até 12h" vão para "observacoesGerais".
7. Se houve troca, remoção, correção ou frase restritiva ("vou querer somente...", "só um...", "apenas...") ao longo da conversa, retorne EXCLUSIVAMENTE o(s) item(ns) do estado final combinado e descarte qualquer produto citado anteriormente.
8. Separe cada produto distinto em um item separado no array "itens".
${contextoPrevia}
Responda APENAS com JSON válido (sem markdown):
{
  "clienteNome": "...",
  "enderecoEntrega": "Rua, número - Bairro ou Retirada no Balcão ou A confirmar",
  "formaPagamento": "Pix | Cartão | Dinheiro | A confirmar",
  "observacoesGerais": "...",
  "itens": [
    {
      "descricao": "Patinho Bovino",
      "quantidade": "1.5",
      "unidade": "KG",
      "preparo": "moído 2x bem fininho",
      "precoPorKg": 55.99,
      "valorPedidoReais": null,
      "precoInformado": null
    }
  ]
}`;

  try {
    const rawJson = await chamarGeminiComResiliencia(
      systemInstruction,
      [{ role: 'user', parts: [{ text: textoBase }] }],
      ['gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-2.5-flash'],
      { responseMimeType: 'application/json', temperature: 0.0 }
    );
    const limpo = String(rawJson).replace(/```json/gi, '').replace(/```/g, '').trim();
    const parsed = JSON.parse(limpo);
    const sanitizado = sanitizarPedidoExtraido(parsed, fallbackMeta);

    if (sanitizado.itens.length > 0) {
      // Se Gemini omitiu endereço/pagamento que o parser determinístico captou explicitamente, completa
      if (sanitizado.enderecoEntrega === 'A confirmar' && deterministico.enderecoEntrega !== 'A confirmar') {
        sanitizado.enderecoEntrega = deterministico.enderecoEntrega;
      }
      if (sanitizado.formaPagamento === 'A confirmar' && deterministico.formaPagamento !== 'A confirmar') {
        sanitizado.formaPagamento = deterministico.formaPagamento;
      }
      return sanitizado;
    }
  } catch (err) {
    console.warn('[IA Escutadora] Fallback determinístico acionado na extração:', err.message);
  }

  return deterministico;
}

function normalizarTextoSimples(str = '') {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function aplicarCorrecaoDeterministica(pedidoBase = {}, instrucao = '') {
  const atual = sanitizarPedidoExtraido(pedidoBase || {}, pedidoBase || {});
  const inst = String(instrucao || '').trim();
  if (!inst) return atual;

  const itens = Array.isArray(atual.itens) ? atual.itens.map((it) => ({ ...it })) : [];

  const mPgto = inst.match(/^(?:pagamento|pgto|forma(?:\s+de)?\s+pagamento|muda(?:r)?\s+(?:o\s+)?(?:pagamento|pgto)\s+(?:para|pra)?|paga(?:r)?\s+(?:no|na|com|em)|vai\s+ser\s+(?:no|na))\s*[:\-]?\s*(.+)$/i);
  if (mPgto) {
    const val = mPgto[1].trim();
    if (/pix/i.test(val)) atual.formaPagamento = 'Pix';
    else if (/cart[aã]o|cr[eé]dito|d[eé]bito|maquininha/i.test(val)) atual.formaPagamento = 'Cartão';
    else if (/dinheiro|esp[eé]cie/i.test(val)) atual.formaPagamento = val.replace(/^dinheiro$/i, 'Dinheiro');
    else atual.formaPagamento = val;
    return atual;
  }

  const mEnd = inst.match(/^(?:endere[çc]o|entrega|muda(?:r)?\s+(?:o\s+)?endere[çc]o\s+(?:para|pra)?|entregar\s+(?:na|no|em))\s*[:\-]?\s*(.+)$/i);
  if (mEnd) {
    atual.enderecoEntrega = limparEnderecoComanda(mEnd[1].trim()) || atual.enderecoEntrega;
    atual.enderecoPendenteConfirmacao = false;
    return atual;
  }

  const mObs = inst.match(/^(?:obs|observa[çc][aã]o|observa[çc][oõ]es)\s*[:\-]?\s*(.+)$/i);
  if (mObs) {
    atual.observacoesGerais = mObs[1].trim();
    return atual;
  }

  const mRem = inst.match(/^(?:tir[ae]r?|remov[ae]r?|exclu[ia]r?|apag[ae]r?|delet[ae]r?|cancela(?:r)?|sem)\s+(.+)$/i);
  if (mRem) {
    const alvoLimpo = normalizarTextoSimples(mRem[1])
      .replace(/^(?:o|a|os|as|um|uma|uns|umas)\s+/i, '')
      .replace(/\s+(?:do\s+pedido|por\s+favor|pfv)$/i, '')
      .trim();
    if (alvoLimpo) {
      const tokensAlvo = alvoLimpo.split(/\s+/).filter((w) => w.length >= 3 && !/^(de|da|do|das|dos|em|para|com)$/.test(w));
      const filtrados = itens.filter((it) => {
        const descNorm = normalizarTextoSimples(`${it.descricao || ''} ${it.preparo || ''}`);
        if (descNorm.includes(alvoLimpo)) return false;
        if (tokensAlvo.length > 0 && tokensAlvo.every((tk) => descNorm.includes(tk))) return false;
        return true;
      });
      atual.itens = filtrados;
      return atual;
    }
  }

  const mTroca = inst.match(/^(?:troc[ae]r?|substitu[ia]r?|muda(?:r)?)\s+(.+?)\s+(?:por|para|pra)\s+(.+)$/i);
  if (mTroca) {
    const alvoAntigo = normalizarTextoSimples(mTroca[1]).replace(/^(?:o|a|os|as)\s+/i, '').trim();
    const novoTexto = mTroca[2].trim();
    const parsedNovo = parsearTextoEtiquetaDeterministico(novoTexto, {});
    const restantes = itens.filter((it) => !normalizarTextoSimples(it.descricao).includes(alvoAntigo));
    if (parsedNovo.itens.length > 0) {
      atual.itens = [...restantes, ...parsedNovo.itens];
      return atual;
    }
  }

  const mAdd = inst.match(/^(?:adicion[ae]r?|coloc[ae]r?|inclu[ia]r?|acrescent[ae]r?|mais)\s+(.+)$/i);
  if (mAdd) {
    const parsedAdd = parsearTextoEtiquetaDeterministico(mAdd[1].trim(), {});
    if (parsedAdd.itens.length > 0) {
      atual.itens = [...itens, ...parsedAdd.itens];
      return atual;
    }
  }

  return atual;
}

async function aplicarCorrecaoPedidoEscutadora(pedidoBase = {}, instrucaoCorrecao = '', opcoes = {}) {
  const atual = sanitizarPedidoExtraido(pedidoBase || {}, pedidoBase || {});
  const instrucao = String(instrucaoCorrecao || '').trim();
  if (!instrucao) return atual;

  const deterministico = aplicarCorrecaoDeterministica(atual, instrucao);
  const temChavesIA = obterChavesGemini().length > 0 || Boolean(String(process.env.GROQ_API_KEY || '').trim());
  if (!temChavesIA) {
    return deterministico;
  }

  const systemInstruction = `Você é a IA Escutadora do Açougue Coisas da Roça (Macaé/RJ).
Receberá o JSON de um PEDIDO ATUAL e uma INSTRUÇÃO DE CORREÇÃO da atendente.

REGRAS ESTRITAS:
1. Aplique SOMENTE a correção pedida (remover item, trocar item, alterar quantidade/corte, acrescentar item, alterar endereço, pagamento ou observação).
2. Mantenha TODOS os outros itens e campos EXATAMENTE como estão, sem inventar nada e sem alterar preços existentes.
3. Se a instrução pedir para remover o último item que restava, retorne "itens": [].
4. Para itens de mercearia (sorvete, água, refrigerante, arroz, leite, etc.), NUNCA use "valorPedidoReais" nem "unidade": "R$".

Responda APENAS com o JSON atualizado válido:
{
  "clienteNome": "...",
  "enderecoEntrega": "...",
  "formaPagamento": "...",
  "observacoesGerais": "...",
  "itens": [ ... ]
}`;

  const userPrompt = `PEDIDO ATUAL:\n${JSON.stringify({
    clienteNome: atual.clienteNome,
    enderecoEntrega: atual.enderecoEntrega,
    formaPagamento: atual.formaPagamento,
    observacoesGerais: atual.observacoesGerais,
    itens: atual.itens,
  }, null, 2)}\n\nINSTRUÇÃO DE CORREÇÃO:\n${instrucao}`;

  try {
    const rawJson = await chamarGeminiComResiliencia(
      systemInstruction,
      [{ role: 'user', parts: [{ text: userPrompt }] }],
      ['gemini-3.5-flash-lite', 'gemini-3.5-flash'],
      { responseMimeType: 'application/json', temperature: 0.0 }
    );
    const limpo = String(rawJson).replace(/```json/gi, '').replace(/```/g, '').trim();
    const parsed = JSON.parse(limpo);
    const sanitizado = sanitizarPedidoExtraido(parsed, atual);
    if (Array.isArray(sanitizado.itens)) {
      if (atual.enderecoPendenteConfirmacao && sanitizado.enderecoEntrega === atual.enderecoEntrega) {
        sanitizado.enderecoPendenteConfirmacao = true;
      }
      return sanitizado;
    }
  } catch (err) {
    console.warn('[IA Escutadora] Fallback determinístico acionado em aplicarCorrecao:', err.message);
  }

  return deterministico;
}

const EMOJIS_NUMEROS_RESUMO = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣', '🔟'];

function formatarNumeroItemWhatsApp(indice1Base) {
  return EMOJIS_NUMEROS_RESUMO[indice1Base - 1] || `${indice1Base}.`;
}

/**
 * Formata a prévia limpa do pedido para revisão da Jussara e do cliente no WhatsApp (`#resumo`).
 * Nunca inventa ou estima valores não ditos na conversa.
 */
function formatarResumoPedidoWhatsApp(pedido = {}, opcoes = {}) {
  const itens = Array.isArray(pedido.itens) ? pedido.itens : [];
  const itensAcougue = [];
  const itensMercearia = [];
  itens.forEach((it) => {
    if (classificarSetorItem(it) === 'ACOUGUE') itensAcougue.push(it);
    else itensMercearia.push(it);
  });

  let contador = 0;
  const formatarBloco = (tituloGrupo, lista) => {
    if (!lista.length) return [];
    const linhas = [tituloGrupo];
    lista.forEach((it) => {
      contador += 1;
      const numBadge = formatarNumeroItemWhatsApp(contador);
      const nome = limparNomeItemTermica(String(it.descricao || it.nome || 'Item').trim());
      const prep = String(it.preparo || it.observacao_corte || '').trim();
      const temPrep = Boolean(prep && !/^(padrao|padrão|normal|conferir)$/i.test(prep));
      const setorItem = classificarSetorItem(it);
      const valorReais = setorItem !== 'MERCEARIA' ? Number(it.valorPedidoReais || 0) : 0;

      if (valorReais > 0) {
        const valorFmt = valorReais.toFixed(2).replace('.', ',');
        const sufixoPrep = temPrep ? ` _(${prep} • pedido por valor)_` : ' _(pedido por valor)_';
        linhas.push(`${numBadge} *R$ ${valorFmt} — ${nome}*${sufixoPrep}`);
      } else {
        const qtdDisplay = formatarQuantidadeDestaque(it);
        const prepTxt = temPrep ? ` _(${prep})_` : '';
        const precoTxt = Number(it.precoInformado) > 0 && !(Number(it.precoPorKg) > 0)
          ? ` — *R$ ${Number(it.precoInformado).toFixed(2).replace('.', ',')}*`
          : '';
        linhas.push(`${numBadge} *${qtdDisplay} — ${nome}*${prepTxt}${precoTxt}`);
      }

      if (Number(it.precoPorKg) > 0) {
        linhas.push(`    • Preço informado: R$ ${Number(it.precoPorKg).toFixed(2).replace('.', ',')}/kg`);
      }
    });
    return linhas;
  };

  const blocosItens = [];
  if (itensAcougue.length > 0) {
    blocosItens.push(...formatarBloco('🥩 *AÇOUGUE*', itensAcougue));
  }
  if (itensMercearia.length > 0) {
    if (blocosItens.length > 0) blocosItens.push('');
    blocosItens.push(...formatarBloco('🛒 *MERCEARIA / FRIOS*', itensMercearia));
  }

  const endLimpo = limparEnderecoComanda(pedido.enderecoEntrega || '');
  const temEntregaValida =
    endLimpo &&
    endLimpo !== 'A confirmar' &&
    endLimpo !== 'Entrega / Balcao (Verificar conversa)';
  const sufixoConfirmarEnd = pedido.enderecoPendenteConfirmacao
    ? ' _(endereço salvo — confirma entrega neste endereço?)_'
    : '';
  const entrega = temEntregaValida
    ? `${endLimpo}${sufixoConfirmarEnd}`
    : '_A confirmar_';

  const pgto =
    pedido.formaPagamento &&
    pedido.formaPagamento !== 'A confirmar' &&
    pedido.formaPagamento !== 'Confirmado no Balcao'
      ? pedido.formaPagamento
      : (opcoes?.impressoDireto && pedido.formaPagamento ? pedido.formaPagamento : '_A confirmar_');

  const titulo = opcoes?.codigoExibicao
    ? `> *Resumo do Pedido (#${opcoes.codigoExibicao})*`
    : '> *Resumo do Pedido*';

  const partes = [
    titulo,
    '',
    ...blocosItens,
    '',
    `📦 *Total:* ${itens.length} ${itens.length === 1 ? 'item' : 'itens'}`,
    `📍 *Entrega:* ${entrega}`,
    `💳 *Pagamento:* ${pgto}`,
  ];

  if (pedido.observacoesGerais) {
    partes.push(`📝 *Obs:* ${pedido.observacoesGerais}`);
  }

  if (opcoes?.impressoDireto) {
    partes.push(
      '',
      pedido.enderecoPendenteConfirmacao
        ? '_Seu pedido já entrou em separação no nosso balcão! Por favor, confirme se o endereço salvo acima é esse mesmo ou se precisa ajustar algum item._'
        : '_Seu pedido já entrou em separação no nosso balcão! Confira os detalhes acima e, se precisar ajustar algo, é só avisar por aqui._'
    );
  } else {
    partes.push(
      '',
      pedido.enderecoPendenteConfirmacao
        ? '_Por favor, confira os itens e confirme se o endereço salvo acima está correto antes de fecharmos o pedido!_'
        : '_Por favor, confira os itens e detalhes acima. Se precisar ajustar algo é só avisar; se estiver tudo certinho, basta confirmar o pedido por aqui!_'
    );
  }

  return partes.join('\n');
}

/**
 * Detecta confirmação natural do cliente após receber o #resumo (nunca dispara se houver dúvida ou alteração).
 */
function isConfirmacaoNaturalCliente(texto = '') {
  const t = String(texto || '').trim();
  if (!t || t.length > 140 || t.startsWith('#') || t.includes('?')) return false;

  // Bloqueia se o cliente estiver negando, corrigindo, trocando ou adicionando algo
  if (/\b(n[aã]o|nao|mas|s[oó]\s+que|faltou|tira|tirar|troca|trocar|muda|mudar|altera|alterar|errad[oa]|ao\s+inv[eé]s|em\s+vez|cancela|cancelar|acrescenta|adiciona|coloca|coloque|mais\s+\d)\b/i.test(t)) {
    return false;
  }

  if (/^(?:sim|s|ok|okay|beleza|blz|perfeito|fechado|fechou|combinado|certo|certinho|correto|exato|exatamente|isso|isso\s+mesmo|confirmado|confirmo|👍|✅|👌)[!.\s]*$/iu.test(t)) {
    return true;
  }

  return /\b(tudo\s+(?:certo|certinho|ok)|t[aá]\s+(?:certo|certinho|ok)|est[aá]\s+(?:certo|certinho|ok)|pedido\s+confirmado|pode\s+(?:confirmar|mandar|enviar|separar|fazer|ser)|confirmo\s+(?:o\s+)?pedido|confirmad[oa])\b/i.test(t);
}

/**
 * Transcreve foto de lista de compras enviada pelo cliente usando Gemini Vision (modelos 2.5/2.0).
 */
async function extrairListaComprasClienteVision(base64Image, apiKey = null) {
  if (!base64Image) return null;
  const modelosVision = ['gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-3.8-flash'];
  const cleanBase64 = String(base64Image).replace(/^data:image\/[a-z0-9+.-]+;base64,/i, '');
  const chaves = Array.from(new Set([
    apiKey,
    ...obterChavesGemini(),
  ].filter((k) => Boolean(k && String(k).trim()))));

  if (!chaves.length) return null;

  for (const keyToUse of chaves) {
    const ai = new GoogleGenerativeAI(keyToUse);
    for (const modNome of modelosVision) {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 15000);
      try {
        const model = ai.getGenerativeModel({ model: modNome });
        const result = await model.generateContent(
          {
            contents: [{
              role: 'user',
              parts: [
                { inlineData: { mimeType: 'image/jpeg', data: cleanBase64 } },
                { text: 'Transcreva fielmente todos os itens, quantidades e cortes desta lista de compras de açougue/mercearia enviada pelo cliente. Retorne apenas os itens em texto simples separados por linhas.' },
              ],
            }],
          },
          { signal: controller.signal }
        );
        clearTimeout(timeoutId);
        const txt = result.response.text().trim();
        if (txt) return txt;
      } catch (eMod) {
        clearTimeout(timeoutId);
        console.warn(`[Vision OCR] Modelo ${modNome} falhou:`, eMod.message);
      }
    }
  }
  return null;
}

function resolverAtalhoEmojiComando(texto = '') {
  const limpo = String(texto || '').replace(/\uFE0F/g, '').trim();
  if (!limpo) return null;
  if (limpo === '📋') return '#resumo';
  if (limpo === '🖨') return '#imprimir';
  if (limpo === '❌' || limpo.startsWith('❌')) {
    const resto = limpo.replace(/^❌\s*/u, '').trim();
    return resto ? `#cancelar ${resto}` : '#cancelar';
  }
  if (limpo === '✏' || limpo === '📝' || limpo.startsWith('✏') || limpo.startsWith('📝')) {
    const resto = limpo.replace(/^(?:✏|📝)\s*/u, '').trim();
    return resto ? `#corrigir ${resto}` : '#corrigir';
  }
  return null;
}

function decidirAcaoFigurinhaConfirmacao({ temPreviaPendente = false } = {}) {
  return temPreviaPendente ? 'IMPRIMIR' : 'RESUMO';
}

module.exports = {
  ENDERECO_OFICIAL_LOJA,
  REGRAS_AGUA_FRETE_OFICIAIS,
  obterResumoFreteMacaeZesto,
  selecionarModelosSwarm,
  verificarExpedienteLojaBRT,
  isHorarioComercialAberto,
  isSaudacaoPura,
  montarCumprimentoSimples,
  montarMensagemBoasVindas,
  validarEnderecoEntrega,
  sanitizarRespostaWhatsApp,
  extrairMetadadosResposta,
  processarMensagemReceptiva,
  parsearTextoEtiquetaDeterministico,
  sanitizarPedidoExtraido,
  aplicarCorrecaoPedidoEscutadora,
  extrairPedidoEstruturadoEscutadora,
  formatarResumoPedidoWhatsApp,
  isConfirmacaoNaturalCliente,
  resolverAtalhoEmojiComando,
  decidirAcaoFigurinhaConfirmacao,
  extrairListaComprasClienteVision,
  carregarProdutosEmFalta,
};
