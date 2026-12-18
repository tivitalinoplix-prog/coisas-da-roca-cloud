/**
 * operacoesHibridasDiogoService.js
 * ============================================================================
 * Módulo de Comando do Diogo (Proprietário) e Atendimento Híbrido 2.0
 *
 * Permite ao Diogo Farah (e equipe autorizada) comandar o robô diretamente
 * do seu celular pessoal pelo WhatsApp oficial do Coisas da Roça:
 *
 * 1. #oferta [texto] (+ foto opcional): Registra rascunho de oferta relâmpago
 * 2. #campanha [churrasco|reativacao|agua] [qtd]: Carrega campanha pronta do catálogo
 * 3. #testar_disparo: Envia o teste (com flyer) para o WhatsApp do Diogo
 * 4. #confirmar_disparo [qtd] [forcar]: Dispara a campanha para a base com anti-ban
 * 5. #parar_disparo: Interrompe imediatamente um disparo em andamento
 * 6. #pausar / #ativar: Pausa ou ativa a automação receptiva global
 * 7. #campanha_auto [on|off]: Liga ou desliga crons automáticos de campanhas
 * 8. #metricas: Mostra painel de clientes, pedidos, fila de impressão e envios
 * 9. #status [legenda] (+ foto opcional): Publica no Status (Stories) 24h da Loja
 * ============================================================================
 */

const whatsappAdapter = require('./whatsappUniversalAdapter');
const disparoHumanizadoService = require('./disparoHumanizadoService');
const redisService = require('./redisService');
const impressaoTermicaService = require('./impressaoTermicaService');
const { executarFechamentoExpediente } = require('./fechamentoExpedienteService');
const { extrairPedidoEstruturadoEscutadora } = require('./atendimentoReceptivoService');
const {
  obterCampanhaPorAlias,
  listarCampanhasDisponiveis,
  gerarPlanoPromocionalDoDia,
} = require('./campanhasCatalogo');

let db = null;
try {
  db = require('../database');
} catch (_) {
  db = null;
}

// Fallback em RAM caso Redis esteja temporariamente indisponível
let ofertaRelampagoMemFallback = null;
const TEXTO_PADRAO_ENCARTE =
  '{Olá|Oi}, {nome}! 😊 Chegou o encarte com as ofertas especiais do *Coisas da Roça*! Confira as páginas e já mande seu pedido por aqui para separarmos. 🥩🛒';

function obterListaImagensOferta(oferta = {}) {
  const arr = Array.isArray(oferta?.imagensBase64) ? oferta.imagensBase64.filter(Boolean) : [];
  if (arr.length > 0) return arr.slice(0, 15);
  if (oferta?.imagemBase64) return [oferta.imagemBase64];
  return [];
}

function parsearHorarioProgramadoBRT(textoArg = '') {
  const lower = String(textoArg || '').toLowerCase();
  const ehAmanha = /\b(amanh[aã]|amanha)\b/i.test(lower);
  const mHora = lower.match(/\b(\d{1,2})[:h](\d{2})?\b/);
  if (!mHora) {
    if (ehAmanha) {
      const agoraBrt = Date.now() - 3 * 60 * 60 * 1000;
      const prox = disparoHumanizadoService.calcularProximaJanelaComercialBRT(agoraBrt + 24 * 60 * 60 * 1000 + 3 * 60 * 60 * 1000);
      return { inicioMs: prox.timestampMs, label: prox.label, explicito: true };
    }
    if (disparoHumanizadoService.isJanelaComercialPermitida()) {
      return { inicioMs: Date.now(), label: 'Agora (janela comercial aberta)', explicito: false };
    }
    const prox = disparoHumanizadoService.calcularProximaJanelaComercialBRT(Date.now());
    return { inicioMs: prox.timestampMs, label: prox.label, explicito: false };
  }

  const hh = Math.min(23, Math.max(0, parseInt(mHora[1], 10)));
  const mm = Math.min(59, Math.max(0, parseInt(mHora[2] || '0', 10)));
  const agoraMs = Date.now();
  const brtAgora = new Date(agoraMs - 3 * 60 * 60 * 1000);
  const alvoBrt = new Date(Date.UTC(
    brtAgora.getUTCFullYear(),
    brtAgora.getUTCMonth(),
    brtAgora.getUTCDate() + (ehAmanha ? 1 : 0),
    hh,
    mm,
    0
  ));
  let utcMs = alvoBrt.getTime() + 3 * 60 * 60 * 1000;
  if (!ehAmanha && utcMs < agoraMs - 60 * 1000) {
    utcMs += 24 * 60 * 60 * 1000;
  }
  const dd = String(alvoBrt.getUTCDate()).padStart(2, '0');
  const mo = String(alvoBrt.getUTCMonth() + 1).padStart(2, '0');
  const label = `${ehAmanha || utcMs > agoraMs + 12 * 3600 * 1000 ? `${dd}/${mo}` : 'Hoje'} às ${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
  return { inicioMs: utcMs, label, explicito: true };
}

async function capturarMidiaAlbumEncarteSeAtivo({
  remetenteTelefone = '',
  destinoEnvio = '',
  sessionKey = '',
  isImage = false,
  base64Image = null,
  isVideo = false,
  videoUrl = null,
  base64Video = null,
  videoObj = null,
  videoMimeType = null,
  messageId = null,
  fromMe = false,
} = {}) {
  const temImg = Boolean(isImage && base64Image);
  const temVid = Boolean(isVideo && (videoUrl || base64Video || videoObj));
  if (!temImg && !temVid) return { capturado: false };

  const { autorizado, telefoneResolvido } = await resolverAutorizacaoComando({
    remetenteTelefone,
    destinoEnvio,
    sessionKey,
    fromMe,
  });
  if (!autorizado) return { capturado: false };

  const autorKey = fromMe ? 'LOJA_LOCAL' : (telefoneResolvido || normalizarChaveLid(remetenteTelefone) || remetenteTelefone || sessionKey);
  const ativo = typeof redisService?.isModoMontagemEncarteAtivo === 'function'
    ? await redisService.isModoMontagemEncarteAtivo(autorKey).catch(() => false)
    : false;
  if (!ativo) return { capturado: false };

  let lockAlbum = false;
  if (typeof redisService?.adquirirLock === 'function') {
    for (let tent = 0; tent < 12; tent++) {
      lockAlbum = await redisService.adquirirLock('__encarte_album__', 15).catch(() => false);
      if (lockAlbum) break;
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  try {
    const rascunhoAtual = (await obterRascunhoOferta()) || {
      texto: TEXTO_PADRAO_ENCARTE,
      imagensBase64: [],
      tipoCoorte: 'OFERTA_RELAMPAGO_CHEFE',
      tituloCampanha: 'Encarte Oficial da Loja',
      limitePadrao: 250,
      criadoPor: autorKey,
      criadoEm: new Date().toISOString(),
    };

    if (temImg) {
      const lista = obterListaImagensOferta(rascunhoAtual);
      const assinaturaNova = String(base64Image).slice(0, 120);
      const jaExiste = lista.some((img) => String(img).slice(0, 120) === assinaturaNova);
      if (!jaExiste && lista.length < 15) {
        lista.push(base64Image);
      }
      rascunhoAtual.imagensBase64 = lista;
      rascunhoAtual.imagemBase64 = lista[0] || null;
    } else if (temVid) {
      rascunhoAtual.videoUrl = videoUrl || null;
      rascunhoAtual.base64Video = base64Video || null;
      rascunhoAtual.videoObj = videoObj || null;
      rascunhoAtual.videoMimeType = videoMimeType || 'video/mp4';
    }

    await salvarRascunhoOferta(rascunhoAtual);
    if (typeof redisService?.definirModoMontagemEncarte === 'function') {
      await redisService.definirModoMontagemEncarte(autorKey, true).catch(() => {});
    }
    if (messageId && typeof whatsappAdapter?.enviarReacaoUniversal === 'function') {
      await whatsappAdapter.enviarReacaoUniversal(destinoEnvio || telefoneResolvido, messageId, '📸').catch(() => {});
    }
    return {
      capturado: true,
      totalPaginas: obterListaImagensOferta(rascunhoAtual).length,
    };
  } finally {
    if (lockAlbum && typeof redisService?.liberarLock === 'function') {
      await redisService.liberarLock('__encarte_album__').catch(() => {});
    }
  }
}

// Mapa fixo de LIDs verificados da gerência e loja (imune a reinício de Redis ou Cenário 2 W-API)
// ATENÇÃO: mantém Diogo para resolução de telefone/proteção anti-disparo, mas NÃO autoriza comandos #.
const LIDS_AUTORIZADOS_MAP = {
  'lid:214516470173898': '5522999766763', // Diogo Farah (Proprietário - sem comandos # no WhatsApp)
  'lid:173679971422247': '5522998586180', // Thiago Vitalino (Engenharia - comandos # ativos)
  'lid:99746387607644': '5522997621921',  // WhatsApp Oficial Coisas da Roça
};

const LIDS_COMANDO_AUTORIZADOS = new Set([
  'lid:173679971422247', // Thiago Vitalino (Engenharia)
  'lid:99746387607644',  // WhatsApp Oficial Coisas da Roça
]);

/**
 * Verifica se o telefone ou @lid está autorizado a enviar comandos # pelo WhatsApp.
 * Restrito a Thiago (Engenharia: 5522998586180) e ao próprio número da Loja (5522997621921).
 */
function isTelefoneComandoAutorizado(telefoneOuChave = '') {
  const lidNorm = normalizarChaveLid(telefoneOuChave);
  if (lidNorm && LIDS_COMANDO_AUTORIZADOS.has(lidNorm)) return true;
  if (lidNorm) return false;

  const limpo = String(telefoneOuChave || '').replace(/@.*$/, '').replace(/\D/g, '');
  if (!limpo || limpo.length < 7) return false;

  if (
    limpo === '173679971422247' ||
    limpo === '99746387607644'
  ) {
    return true;
  }

  return (
    limpo.endsWith('98586180') || // Thiago Vitalino (+55 22 99858-6180)
    limpo.endsWith('7621921') || // Balcão Loja (+55 22 99762-1921)
    limpo.endsWith('97621921') // Balcão Loja
  );
}

function normalizarChaveLid(valor = '') {
  const str = String(valor || '').trim();
  if (!str) return '';
  if (/^lid:/i.test(str)) {
    const digitos = str.slice(4).split('@')[0].replace(/\D/g, '');
    return digitos ? `lid:${digitos}` : str;
  }
  if (/@lid$/i.test(str)) {
    const digitos = str.split('@')[0].replace(/\D/g, '');
    return digitos ? `lid:${digitos}` : str;
  }
  return '';
}

async function resolverTelefoneDeEntrada(valor = '') {
  const str = String(valor || '').trim();
  if (!str) return '';

  const lidKey = normalizarChaveLid(str);
  if (lidKey) {
    if (LIDS_AUTORIZADOS_MAP[lidKey]) return LIDS_AUTORIZADOS_MAP[lidKey];

    if (typeof redisService?.obterTelefonePorLid === 'function') {
      const mapeado = await redisService.obterTelefonePorLid(lidKey).catch(() => null);
      if (mapeado) return String(mapeado);
      if (str !== lidKey) {
        const mapeadoBruto = await redisService.obterTelefonePorLid(str).catch(() => null);
        if (mapeadoBruto) return String(mapeadoBruto);
      }
    }

    if (db?.pool && typeof db.pool.query === 'function') {
      try {
        const r = await db.pool.query('SELECT telefone FROM lid_telefone_map WHERE lid = $1 LIMIT 1', [lidKey]);
        const telDb = r?.rows?.[0]?.telefone;
        if (telDb) return String(telDb);
      } catch (_) {}
    }

    return '';
  }

  return str;
}

async function resolverAutorizacaoComando({
  remetenteTelefone = '',
  destinoEnvio = '',
  sessionKey = '',
  fromMe = false,
} = {}) {
  const candidatos = [remetenteTelefone, sessionKey, destinoEnvio].filter(Boolean);
  let primeiroTelefoneResolvido = '';

  for (const cand of candidatos) {
    const resolvido = await resolverTelefoneDeEntrada(cand);
    if (!primeiroTelefoneResolvido && resolvido && !normalizarChaveLid(resolvido)) {
      primeiroTelefoneResolvido = resolvido;
    }
    if (isTelefoneComandoAutorizado(cand) || (resolvido && isTelefoneComandoAutorizado(resolvido))) {
      return {
        autorizado: true,
        telefoneResolvido: resolvido || (!normalizarChaveLid(cand) ? cand : ''),
      };
    }
  }

  return {
    autorizado: Boolean(fromMe),
    telefoneResolvido: primeiroTelefoneResolvido,
  };
}

async function salvarRascunhoOferta(ofertaObj) {
  ofertaRelampagoMemFallback = ofertaObj;
  if (typeof redisService?.salvarOfertaRelampago === 'function') {
    await redisService.salvarOfertaRelampago(ofertaObj).catch((err) => {
      console.warn('[operacoesHibridasDiogo] Falha ao salvar rascunho no Redis:', err.message);
    });
  }
}

async function obterRascunhoOferta() {
  if (typeof redisService?.obterOfertaRelampago === 'function') {
    try {
      const doRedis = await redisService.obterOfertaRelampago();
      if (doRedis && typeof doRedis === 'object') {
        ofertaRelampagoMemFallback = doRedis;
        return doRedis;
      }
    } catch (err) {
      console.warn('[operacoesHibridasDiogo] Falha ao ler rascunho do Redis:', err.message);
    }
  }
  return ofertaRelampagoMemFallback;
}

async function consultarMetricasResumo() {
  const resumo = {
    clientesTotal: null,
    clientesAtivos: null,
    clientesOptOut: null,
    pedidosHoje: null,
    pedidosTotal: null,
    filaPendentes: null,
    filaImpressosHoje: null,
    filaErros: null,
    disparosHoje: 0,
    pausaGlobal: true,
    campanhaAuto: false,
    errosDb: [],
  };

  if (typeof redisService?.obterDisparosDiaRedis === 'function') {
    resumo.disparosHoje = await redisService.obterDisparosDiaRedis().catch(() =>
      disparoHumanizadoService.obterTotalDisparosHoje()
    );
  } else {
    resumo.disparosHoje = disparoHumanizadoService.obterTotalDisparosHoje();
  }

  if (typeof redisService?.obterPausaGlobal === 'function') {
    resumo.pausaGlobal = await redisService.obterPausaGlobal().catch(() => true);
  }

  if (typeof redisService?.obterModoCampanhaAuto === 'function') {
    resumo.campanhaAuto = await redisService.obterModoCampanhaAuto().catch(() => false);
  }

  const pool = db?.pool;
  if (!pool || typeof pool.query !== 'function') {
    resumo.errosDb.push('Pool PostgreSQL indisponível');
    return resumo;
  }

  try {
    const resClientes = await pool.query(`
      SELECT
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE opt_out = false OR opt_out IS NULL)::int AS ativos,
        COUNT(*) FILTER (WHERE opt_out = true)::int AS opt_out
      FROM clientes;
    `);
    const row = resClientes.rows?.[0];
    if (row) {
      resumo.clientesTotal = row.total;
      resumo.clientesAtivos = row.ativos;
      resumo.clientesOptOut = row.opt_out;
    }
  } catch (err) {
    resumo.errosDb.push(`clientes: ${err.message}`);
  }

  try {
    const resPedidos = await pool.query(`
      SELECT
        COUNT(*)::int AS total,
        COUNT(*) FILTER (
          WHERE (criado_em AT TIME ZONE 'America/Sao_Paulo')::date = (NOW() AT TIME ZONE 'America/Sao_Paulo')::date
        )::int AS hoje
      FROM pedidos;
    `);
    const row = resPedidos.rows?.[0];
    if (row) {
      resumo.pedidosTotal = row.total;
      resumo.pedidosHoje = row.hoje;
    }
  } catch (err) {
    resumo.errosDb.push(`pedidos: ${err.message}`);
  }

  try {
    const resFila = await pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE status = 'PENDENTE')::int AS pendentes,
        COUNT(*) FILTER (
          WHERE status = 'IMPRESSO'
            AND (criado_em AT TIME ZONE 'America/Sao_Paulo')::date = (NOW() AT TIME ZONE 'America/Sao_Paulo')::date
        )::int AS impressos_hoje,
        COUNT(*) FILTER (WHERE status = 'ERRO')::int AS erros
      FROM fila_impressao;
    `);
    const row = resFila.rows?.[0];
    if (row) {
      resumo.filaPendentes = row.pendentes;
      resumo.filaImpressosHoje = row.impressos_hoje;
      resumo.filaErros = row.erros;
    }
  } catch (err) {
    resumo.errosDb.push(`fila_impressao: ${err.message}`);
  }

  return resumo;
}

/**
 * Detecta se a mensagem da Jussara/Balcão é uma edição ou cópia corrigida do bloco Resumo do Pedido (sem precisar de #etiqueta).
 */
function pareceBlocoResumoEditado(texto = '') {
  const t = String(texto || '').trim();
  if (!t || t.startsWith('#')) return false;
  const limpo = t.replace(/[*_~`>]/g, '');
  if (/Resumo do Pedido/i.test(limpo) || /Prévia para conferência/i.test(limpo)) {
    return true;
  }
  const temCliente = /\bCliente\s*:/i.test(limpo);
  const temEntregaOuPgto = /\b(Entrega|Endere[çc]o|Pagamento)\s*:/i.test(limpo);
  if (temCliente && temEntregaOuPgto) return true;
  if (/[•\-]\s*\d+[\d.,]*\s*(?:kg|g|un|pct|cx|fd|lt)\b/i.test(limpo) && temEntregaOuPgto) {
    return true;
  }
  return false;
}

/**
 * Trata edição direta de mensagem da Jussara (clique nativo "Editar" ou cópia editada de Resumo do Pedido sem #etiqueta).
 */
async function processarEdicaoDiretaJussara({
  texto = '',
  chaveCanonica = '',
  telAlvo = '',
  destinoEnvio = '',
  messageId = null,
  pushName = 'Cliente Balcao',
  fromMe = false,
  isEdited = false,
  isChatPropriaLoja = false,
  enviarConfirmacaoLoja = false,
  executarImpressaoCallback = null,
} = {}) {
  const txtOriginal = String(texto || '').trim();
  if (!txtOriginal || txtOriginal.startsWith('#')) return { interceptado: false };

  const autorizado = Boolean(fromMe) || isTelefoneComandoAutorizado(telAlvo || chaveCanonica);
  if (!autorizado) return { interceptado: false };

  const ehResumoEditado = pareceBlocoResumoEditado(txtOriginal);
  if (!ehResumoEditado && !isEdited) return { interceptado: false };

  const temGatilhoConfirmacao =
    /\b(pedido\s+confirmado|otimo,?\s*pedido\s+confirmado|ótimo,?\s*pedido\s+confirmado|pedido\s+anotado)\b/i.test(txtOriginal) ||
    /#(?:imprimir|comanda)\b/i.test(txtOriginal);

  if (ehResumoEditado) {
    const textoSemAvisoFinal = txtOriginal
      .replace(/\n*_?(?:Confira os itens|Por favor,\s*confira os itens|Seu pedido j[aá]\s*entrou em separa[çc][aã]o)[\s\S]*$/i, '')
      .replace(/^(?:[oó]timo,?\s*)?(?:pedido\s+(?:confirmado|anotado))[!.,:\s-]*/i, '')
      .replace(/\b(?:[oó]timo,?\s*)?(?:pedido\s+(?:confirmado|anotado))[!.\s]*$/i, '')
      .replace(/#(?:imprimir|comanda)\b/gi, '')
      .trim();

    const chaveAlvo = chaveCanonica || telAlvo;
    const sessaoCli = typeof redisService?.obterSessao === 'function'
      ? await redisService.obterSessao(chaveAlvo).catch(() => null)
      : null;
    const nomeSeguro = (sessaoCli?.clienteNome && !/^(acougue|a[çc]ougue|coisas da ro[çc]a|balc[aã]o)/i.test(sessaoCli.clienteNome))
      ? sessaoCli.clienteNome
      : (!/^(acougue|a[çc]ougue|coisas da ro[çc]a|balc[aã]o)/i.test(String(pushName || '')) ? pushName : 'Cliente Balcao');

    const dadosEditados = await extrairPedidoEstruturadoEscutadora(textoSemAvisoFinal || txtOriginal, {
      isEtiquetaExplicita: true,
      textoExplicito: textoSemAvisoFinal || txtOriginal,
      clienteNome: nomeSeguro,
      clienteTelefone: telAlvo || chaveAlvo,
    });

    if (dadosEditados && Array.isArray(dadosEditados.itens) && dadosEditados.itens.length > 0) {
      const previaAtualizada = {
        pedidoId: `RES-${Math.floor(1000 + Math.random() * 9000)}`,
        clienteNome: dadosEditados.clienteNome || nomeSeguro,
        clienteTelefone: telAlvo || chaveAlvo,
        enderecoEntrega: dadosEditados.enderecoEntrega || 'A confirmar',
        formaPagamento: dadosEditados.formaPagamento || 'A confirmar',
        observacoesGerais: dadosEditados.observacoesGerais || '',
        itens: dadosEditados.itens,
        criadoEm: Date.now(),
        editadoPorJussara: true,
      };

      if (typeof redisService?.salvarPreviaResumoPendente === 'function') {
        await redisService.salvarPreviaResumoPendente(chaveAlvo, previaAtualizada);
      }

      if (temGatilhoConfirmacao) {
        if (typeof executarImpressaoCallback === 'function') {
          await executarImpressaoCallback({
            chaveAlvo,
            telAlvo: telAlvo || chaveAlvo,
            destinoEnvio,
            payloadExplicito: textoSemAvisoFinal || txtOriginal,
            prefixoPedidoId: 'BAL',
            pedidoExtraidoPronto: previaAtualizada,
            isEdited,
          });
        } else {
          const codigoPedido = `BAL-${Math.floor(1000 + Math.random() * 9000)}`;
          await impressaoTermicaService.enfileirarImpressaoPedido({
            pedidoId: codigoPedido,
            clienteNome: previaAtualizada.clienteNome,
            clienteTelefone: previaAtualizada.clienteTelefone,
            enderecoEntrega:
              previaAtualizada.enderecoEntrega && previaAtualizada.enderecoEntrega !== 'A confirmar'
                ? previaAtualizada.enderecoEntrega
                : 'Entrega / Balcao (Verificar conversa)',
            formaPagamento:
              previaAtualizada.formaPagamento && previaAtualizada.formaPagamento !== 'A confirmar'
                ? previaAtualizada.formaPagamento
                : 'Confirmado no Balcao',
            observacoesGerais: previaAtualizada.observacoesGerais || '',
            itens: previaAtualizada.itens,
          });
          if (typeof redisService?.limparPreviaResumoPendente === 'function') {
            await redisService.limparPreviaResumoPendente(chaveAlvo);
          }
          if (messageId && typeof whatsappAdapter?.enviarReacaoUniversal === 'function') {
            whatsappAdapter.enviarReacaoUniversal(destinoEnvio || telAlvo, messageId, '🖨️').catch(() => {});
          }
          if ((isChatPropriaLoja || enviarConfirmacaoLoja) && typeof whatsappAdapter?.enviarTextoUniversal === 'function') {
            await whatsappAdapter.enviarTextoUniversal(
              destinoEnvio || telAlvo,
              `🖨️ *Comanda #${codigoPedido} atualizada e enviada para o Caixa 1!* (${previaAtualizada.itens.length} itens)`
            );
          }
        }
        return { interceptado: true, impresso: true, resumoAtualizado: true, dados: previaAtualizada };
      }

      if (messageId && typeof whatsappAdapter?.enviarReacaoUniversal === 'function') {
        whatsappAdapter.enviarReacaoUniversal(destinoEnvio || telAlvo, messageId, '✏️').catch(() => {});
      }
      console.log(`[Edição Direta Jussara] Prévia atualizada sem #etiqueta para ${chaveAlvo} (${previaAtualizada.itens.length} itens).`);
      return { interceptado: true, impresso: false, resumoAtualizado: true, dados: previaAtualizada };
    }
  }

  // Caso B: clique nativo "Editar" em mensagem comum do balcão
  if (isEdited) {
    const chaveAlvo = chaveCanonica || telAlvo;
    if (typeof redisService?.adicionarTurnoHistoricoSilencioso === 'function') {
      await redisService.adicionarTurnoHistoricoSilencioso(chaveAlvo, {
        role: 'attendant',
        content: `[Mensagem editada pelo balcão]: ${txtOriginal}`,
        nomeAutor: 'Balcão (Editado)',
        tipo: 'texto',
        timestamp: Date.now(),
      });
    }
    if (temGatilhoConfirmacao && typeof executarImpressaoCallback === 'function') {
      await executarImpressaoCallback({
        chaveAlvo,
        telAlvo: telAlvo || chaveAlvo,
        destinoEnvio,
        prefixoPedidoId: 'BAL',
        isEdited: true,
      });
      return { interceptado: true, impresso: true, resumoAtualizado: false };
    }
    if (messageId && typeof whatsappAdapter?.enviarReacaoUniversal === 'function') {
      whatsappAdapter.enviarReacaoUniversal(destinoEnvio || telAlvo, messageId, '✏️').catch(() => {});
    }
    return { interceptado: true, impresso: false, resumoAtualizado: false, historicoEditado: true };
  }

  return { interceptado: false };
}

/**
 * Trata comandos operacionais do Diogo e da equipe
 * Retorna true se o comando foi tratado; false caso contrário.
 */
async function processarComandoDiogo({
  texto = '',
  destinoEnvio = '',
  remetenteTelefone = '',
  sessionKey = '',
  isImage = false,
  base64Image = null,
  isVideo = false,
  videoUrl = null,
  base64Video = null,
  videoObj = null,
  videoMimeType = null,
  fromMe = false,
  isEdited = false,
  messageId = null,
  pushName = '',
} = {}) {
  const t = String(texto || '').trim();
  if (!t) return false;

  const temVideoAnexado = Boolean(isVideo && (videoUrl || base64Video || videoObj));

  if (!t.startsWith('#')) {
    if (pareceBlocoResumoEditado(t) || isEdited) {
      const resEd = await processarEdicaoDiretaJussara({
        texto: t,
        chaveCanonica: sessionKey || remetenteTelefone,
        telAlvo: remetenteTelefone || sessionKey,
        destinoEnvio: destinoEnvio || remetenteTelefone,
        messageId,
        pushName: pushName || 'Cliente Balcao',
        fromMe,
        isEdited,
      });
      return Boolean(resEd?.interceptado);
    }
    return false;
  }

  const lower = t.toLowerCase();
  const { autorizado: isAutorizado, telefoneResolvido } = await resolverAutorizacaoComando({
    remetenteTelefone,
    destinoEnvio,
    sessionKey,
    fromMe,
  });
  const autor = fromMe ? 'LOJA_LOCAL' : (telefoneResolvido || remetenteTelefone || sessionKey);

  // --------------------------------------------------------------------------
  // 0. #MENU / #COMANDOS / #AJUDA e #PLANEJAR
  // --------------------------------------------------------------------------
  if (lower === '#menu' || lower === '#comandos' || lower === '#ajuda') {
    if (!isAutorizado) {
      await whatsappAdapter.enviarTextoUniversal(destinoEnvio, '⛔ *Comando restrito ao Diogo/equipe.*');
      return true;
    }

    const msgMenu =
      `🎛️ *CENTRAL DO DIOGO & JUSSARA — NOVA ROTA v3.3*\n\n` +
      `🟢 *Controle & Relatórios (Celular do Diogo)*\n` +
      `• *#fechamento* (ou *#relatorio*) — Resumo das vendas e cortes do dia\n` +
      `• *#metricas* — Placar de clientes, pedidos, fila e envios\n` +
      `• *#falta [corte]* / *#tem [corte]* — Marca ou libera item em falta\n` +
      `• *#preco [corte] [valor]* — Atualiza preço do dia\n` +
      `• *#ativar* / *#pausar* — Liga ou pausa cumprimento + escutadora\n` +
      `• *#campanha_auto on/off* — Liga ou desliga crons automáticos\n\n` +
      `📢 *Máquina de Vendas Ativas & Encartes*\n` +
      `• *#encarte [texto opcional]* + várias fotos — Monta álbum do encarte\n` +
      `• *#programar_disparo [qtd|HH:MM]* — Agenda para a lista da loja (anti-ban 250/dia)\n` +
      `• *#planejar* — Sugere a campanha ideal de hoje e salva rascunho\n` +
      `• *#campanha [churrasco|reativacao|agua] [qtd]* — Prepara campanha pronta\n` +
      `• *#oferta [texto]* (+ foto/vídeo) — Cria oferta relâmpago personalizada\n` +
      `• *#testar_disparo* — Envia prévia no seu celular\n` +
      `• *#confirmar_disparo [qtd] [forcar]* — Inicia envio imediato anti-ban\n` +
      `• *#parar_disparo* — Aborta disparo ou programação em andamento\n` +
      `• *#status [legenda]* (+ foto/vídeo) — Publica no Status 24h da loja\n\n` +
      `🖨️ *Balcão & Etiquetas (Jussara)*\n` +
      `• *#resumo* — Monta o Resumo do Pedido (puxando endereço salvo p/ confirmar)\n` +
      `• *Figurinha "Pedido Confirmado"* / *Pedido confirmado!* — Imprime no Caixa 1 e posta o Resumo na conversa\n` +
      `• _Edite o Resumo no WhatsApp_ ➔ captura automática (✏️ / 🖨️)\n` +
      `• *#etiqueta [texto]* — Impressão manual estruturada na hora`;

    await whatsappAdapter.enviarTextoUniversal(destinoEnvio, msgMenu);
    return true;
  }

  if (lower === '#planejar' || lower.startsWith('#planejar ')) {
    if (!isAutorizado) {
      await whatsappAdapter.enviarTextoUniversal(destinoEnvio, '⛔ *Comando restrito ao Diogo.*');
      return true;
    }

    const plano = gerarPlanoPromocionalDoDia();
    const camp = plano.campanhaSugerida;
    const rascunho = {
      texto: camp.templateSpintax,
      imagemBase64: isImage && base64Image ? base64Image : null,
      videoUrl: temVideoAnexado && videoUrl ? videoUrl : null,
      base64Video: temVideoAnexado && base64Video ? base64Video : null,
      videoObj: temVideoAnexado && videoObj ? videoObj : null,
      videoMimeType: temVideoAnexado ? (videoMimeType || 'video/mp4') : null,
      tipoCoorte: camp.tipoCoorte,
      tituloCampanha: camp.titulo,
      limitePadrao: camp.limitePadrao,
      criadoPor: autor,
      criadoEm: new Date().toISOString(),
    };
    await salvarRascunhoOferta(rascunho);

    const exemploMensagem = disparoHumanizadoService.formatarMensagemParaCliente(camp.templateSpintax, 'Cliente');
    const msgPlano =
      `🗓️ *PLANO ESTRATÉGICO DE HOJE (${plano.diaNome.toUpperCase()})*\n\n` +
      `🎯 *Foco:* ${plano.foco}\n` +
      `🏷️ *Campanha carregada:* ${camp.titulo} (${camp.tipoCoorte})\n` +
      `💡 *Dica:* ${plano.dicaDiogo}\n\n` +
      `📝 *Prévia da mensagem:*\n"${exemploMensagem}"\n\n` +
      `🔒 _Salva em rascunho (nenhum cliente recebeu ainda)._\n` +
      `• *#testar_disparo* ➔ Conferir no seu celular\n` +
      `• *#confirmar_disparo ${camp.limitePadrao}* ➔ Disparar dentro da janela comercial`;

    await whatsappAdapter.enviarTextoUniversal(destinoEnvio, msgPlano);
    return true;
  }

  // --------------------------------------------------------------------------
  // 1. #ENCARTE (múltiplas fotos de encarte) e #OFERTA
  // --------------------------------------------------------------------------
  if (lower === '#encarte' || lower.startsWith('#encarte ')) {
    if (!isAutorizado) {
      await whatsappAdapter.enviarTextoUniversal(
        destinoEnvio,
        '⛔ *Comando restrito:* Apenas o celular do Diogo ou da gestão pode montar encartes.'
      );
      return true;
    }

    const argEncarte = t.replace(/^#encarte\s*/i, '').trim();
    const argLower = argEncarte.toLowerCase();

    if (argLower === 'limpar' || argLower === 'reset' || argLower === 'zerar') {
      if (typeof redisService?.definirModoMontagemEncarte === 'function') {
        await redisService.definirModoMontagemEncarte(autor, false);
      }
      await salvarRascunhoOferta({
        texto: TEXTO_PADRAO_ENCARTE,
        imagensBase64: [],
        imagemBase64: null,
        tipoCoorte: 'OFERTA_RELAMPAGO_CHEFE',
        tituloCampanha: 'Encarte Oficial da Loja',
        limitePadrao: 250,
        criadoPor: autor,
        criadoEm: new Date().toISOString(),
      });
      await whatsappAdapter.enviarTextoUniversal(destinoEnvio, '🧹 *Encarte limpo!* Envie as novas fotos com *#encarte* para começar.');
      return true;
    }

    if (argLower === 'pronto' || argLower === 'fechar') {
      if (typeof redisService?.definirModoMontagemEncarte === 'function') {
        await redisService.definirModoMontagemEncarte(autor, false);
      }
      const ativoAtual = await obterRascunhoOferta();
      const totalPags = obterListaImagensOferta(ativoAtual).length;
      await whatsappAdapter.enviarTextoUniversal(
        destinoEnvio,
        `✅ *Encarte fechado com ${totalPags} ${totalPags === 1 ? 'foto' : 'fotos'}!*\n` +
          `• *#testar_disparo* ➔ Testar no seu celular\n` +
          `• *#programar_disparo* ➔ Programar envio anti-ban para a lista da loja`
      );
      return true;
    }

    const montagemAberta = typeof redisService?.isModoMontagemEncarteAtivo === 'function'
      ? await redisService.isModoMontagemEncarteAtivo(autor).catch(() => false)
      : false;
    const existente = montagemAberta ? await obterRascunhoOferta() : null;
    const imagensLista = existente ? obterListaImagensOferta(existente) : [];

    if (isImage && base64Image && imagensLista.length < 15) {
      const sig = String(base64Image).slice(0, 120);
      if (!imagensLista.some((im) => String(im).slice(0, 120) === sig)) {
        imagensLista.push(base64Image);
      }
    }

    const rascunhoEncarte = {
      texto: argEncarte || existente?.texto || TEXTO_PADRAO_ENCARTE,
      imagensBase64: imagensLista,
      imagemBase64: imagensLista[0] || null,
      videoUrl: temVideoAnexado ? videoUrl : (existente?.videoUrl || null),
      base64Video: temVideoAnexado ? base64Video : (existente?.base64Video || null),
      videoObj: temVideoAnexado ? videoObj : (existente?.videoObj || null),
      videoMimeType: temVideoAnexado ? (videoMimeType || 'video/mp4') : (existente?.videoMimeType || null),
      tipoCoorte: 'OFERTA_RELAMPAGO_CHEFE',
      tituloCampanha: 'Encarte Oficial da Loja',
      limitePadrao: 250,
      criadoPor: autor,
      criadoEm: new Date().toISOString(),
    };

    await salvarRascunhoOferta(rascunhoEncarte);
    if (typeof redisService?.definirModoMontagemEncarte === 'function') {
      await redisService.definirModoMontagemEncarte(autor, true);
    }

    const proxJanela = disparoHumanizadoService.calcularProximaJanelaComercialBRT(Date.now());
    await whatsappAdapter.enviarTextoUniversal(
      destinoEnvio,
      `📸 *MODO ENCARTE ATIVO (${imagensLista.length} ${imagensLista.length === 1 ? 'foto salva' : 'fotos salvas'})!*\n\n` +
        `👉 Pode enviar as demais fotos do encarte nos próximos 10 minutos (nem precisa escrever *#encarte* de novo).\n` +
        `📝 *Texto:* "${rascunhoEncarte.texto}"\n\n` +
        `*Quando terminar de mandar as fotos, escolha:*\n` +
        `• *#testar_disparo* ➔ Receber todas as fotos no seu WhatsApp\n` +
        `• *#programar_disparo* ➔ Programar envio anti-ban para a lista da loja (${disparoHumanizadoService.isJanelaComercialPermitida() ? 'janela aberta agora' : `próxima janela: ${proxJanela.label}`})\n` +
        `• *#encarte limpar* ➔ Zerar e recomeçar`
    );
    return true;
  }

  if (lower.startsWith('#oferta') || lower.startsWith('#disparo')) {
    if (!isAutorizado) {
      await whatsappAdapter.enviarTextoUniversal(
        destinoEnvio,
        '⛔ *Comando restrito:* Apenas o celular do Diogo ou da gestão pode registrar ofertas.'
      );
      return true;
    }

    const textoOferta = t.replace(/^#(oferta|disparo)\s*/i, '').trim();
    if (!textoOferta && !isImage && !temVideoAnexado) {
      await whatsappAdapter.enviarTextoUniversal(
        destinoEnvio,
        '💡 *Como usar o #oferta:*\nEnvie a foto ou vídeo do post/flyer com a legenda:\n*#oferta Olá {nome}! O Macarrão está por R$ 3,99 hoje! Quer separar 1 ou 2 pacotes?*\n\n(Ou envie apenas texto sem mídia).'
      );
      return true;
    }

    const rascunho = {
      texto: textoOferta || 'Oferta especial de hoje no Coisas da Roça! Aproveite!',
      imagemBase64: isImage && base64Image ? base64Image : null,
      imagensBase64: isImage && base64Image ? [base64Image] : [],
      videoUrl: temVideoAnexado && videoUrl ? videoUrl : null,
      base64Video: temVideoAnexado && base64Video ? base64Video : null,
      videoObj: temVideoAnexado && videoObj ? videoObj : null,
      videoMimeType: temVideoAnexado ? (videoMimeType || 'video/mp4') : null,
      tipoCoorte: 'OFERTA_RELAMPAGO_CHEFE',
      tituloCampanha: 'Oferta Relâmpago do Chefe',
      limitePadrao: 50,
      criadoPor: autor,
      criadoEm: new Date().toISOString(),
    };
    await salvarRascunhoOferta(rascunho);

    const temFoto = Boolean(rascunho.imagemBase64);
    const temVideo = Boolean(rascunho.videoUrl || rascunho.base64Video || rascunho.videoObj);
    const linhaMidia = temVideo
      ? '🎬 *Vídeo anexado:* ✅ Sim (pronto para disparo)'
      : `📸 *Flyer/Foto anexada:* ${temFoto ? '✅ Sim (pronta para disparo)' : '❌ Não (apenas texto)'}`;
    const msgPrevia =
      `📋 *OFERTA DO CHEFE REGISTRADA COM SUCESSO!* 🚀\n\n` +
      `${linhaMidia}\n` +
      `📝 *Texto promocional:*\n"${rascunho.texto}"\n\n` +
      `👉 *Próximos passos disponíveis no seu celular:*\n` +
      `• *#testar_disparo* ➔ Receber o teste agora no seu WhatsApp para conferir o visual\n` +
      `• *#confirmar_disparo 100* ➔ Iniciar o disparo para 100 clientes com proteção anti-ban e opção SAIR\n` +
      `• Ou envie nova foto/vídeo com *#oferta* para substituir.`;

    await whatsappAdapter.enviarTextoUniversal(destinoEnvio, msgPrevia);
    return true;
  }

  // --------------------------------------------------------------------------
  // 2. #CAMPANHA_AUTO [on|off] (MUST come before #campanha)
  // --------------------------------------------------------------------------
  if (lower === '#campanha_auto' || lower.startsWith('#campanha_auto ') || lower.startsWith('#campanhaauto')) {
    if (!isAutorizado) {
      await whatsappAdapter.enviarTextoUniversal(destinoEnvio, '⛔ *Comando restrito ao Diogo.*');
      return true;
    }

    const arg = lower.replace(/^#campanha_?auto\s*/i, '').trim();
    if (['on', 'ativar', 'ligar', 'sim', 'true', '1'].includes(arg)) {
      if (typeof redisService?.definirModoCampanhaAuto === 'function') {
        await redisService.definirModoCampanhaAuto(true);
      }
      await whatsappAdapter.enviarTextoUniversal(
        destinoEnvio,
        '✅ *Campanhas automáticas (CRON) ATIVADAS.*\nAs rotinas agendadas (D+15, Churrasco, Água 20L) só disparam quando a pausa global também estiver desligada (*#ativar*).'
      );
      return true;
    }

    if (['off', 'desativar', 'desligar', 'nao', 'não', 'false', '0'].includes(arg)) {
      if (typeof redisService?.definirModoCampanhaAuto === 'function') {
        await redisService.definirModoCampanhaAuto(false);
      }
      await whatsappAdapter.enviarTextoUniversal(
        destinoEnvio,
        '⏸️ *Campanhas automáticas (CRON) DESATIVADAS.*\nNenhum disparo agendado será enviado sem sua confirmação manual via *#campanha* + *#confirmar_disparo*.'
      );
      return true;
    }

    const ativoAtual =
      typeof redisService?.obterModoCampanhaAuto === 'function'
        ? await redisService.obterModoCampanhaAuto()
        : false;
    await whatsappAdapter.enviarTextoUniversal(
      destinoEnvio,
      `⚙️ *Campanhas Automáticas (CRON):* ${ativoAtual ? '🟢 ATIVAS' : '🔴 DESLIGADAS'}\n\nUse:\n• *#campanha_auto on* — para ligar\n• *#campanha_auto off* — para desligar`
    );
    return true;
  }

  // --------------------------------------------------------------------------
  // 3. #CAMPANHA [churrasco|reativacao|agua] [qtd]
  // --------------------------------------------------------------------------
  if (lower === '#campanha' || lower.startsWith('#campanha ')) {
    if (!isAutorizado) {
      await whatsappAdapter.enviarTextoUniversal(
        destinoEnvio,
        '⛔ *Comando restrito:* Apenas o celular do Diogo ou da gestão pode preparar campanhas.'
      );
      return true;
    }

    const resto = t.replace(/^#campanha\s*/i, '').trim();
    const partes = resto.split(/\s+/).filter(Boolean);
    const alias = partes[0] || '';
    const qtdToken = partes.find((p) => /^\d+$/.test(p));

    if (!alias) {
      const lista = listarCampanhasDisponiveis()
        .map((c) => `• *${c.aliases[0]}* — ${c.titulo} (padrão ${c.limitePadrao} clientes)`)
        .join('\n');
      await whatsappAdapter.enviarTextoUniversal(
        destinoEnvio,
        `📢 *CATÁLOGO DE CAMPANHAS PRONTAS*\n\n${lista}\n\n💡 *Exemplo:* Envie *#campanha churrasco 150* para carregar a prévia sem disparar.`
      );
      return true;
    }

    const campanha = obterCampanhaPorAlias(alias);
    if (!campanha) {
      await whatsappAdapter.enviarTextoUniversal(
        destinoEnvio,
        `⚠️ Campanha *"${alias}"* não encontrada.\nOpções disponíveis: *churrasco*, *reativacao* (ou *d15*), *agua* (ou *galao*).`
      );
      return true;
    }

    const qtdSugerida = qtdToken
      ? Math.min(Math.max(parseInt(qtdToken, 10), 1), 400)
      : campanha.limitePadrao;

    const rascunho = {
      texto: campanha.templateSpintax,
      imagemBase64: isImage && base64Image ? base64Image : null,
      videoUrl: temVideoAnexado && videoUrl ? videoUrl : null,
      base64Video: temVideoAnexado && base64Video ? base64Video : null,
      videoObj: temVideoAnexado && videoObj ? videoObj : null,
      videoMimeType: temVideoAnexado ? (videoMimeType || 'video/mp4') : null,
      tipoCoorte: campanha.tipoCoorte,
      tituloCampanha: campanha.titulo,
      limitePadrao: qtdSugerida,
      criadoPor: autor,
      criadoEm: new Date().toISOString(),
    };
    await salvarRascunhoOferta(rascunho);

    const exemploMensagem = disparoHumanizadoService.formatarMensagemParaCliente(
      campanha.templateSpintax,
      'Cliente'
    );

    const linhaMidiaCamp = (rascunho.videoUrl || rascunho.base64Video || rascunho.videoObj)
      ? '🎬 *Vídeo anexado:* ✅ Sim'
      : `📸 *Flyer anexado:* ${rascunho.imagemBase64 ? '✅ Sim' : '❌ Não (apenas texto)'}`;

    await whatsappAdapter.enviarTextoUniversal(
      destinoEnvio,
      `📋 *CAMPANHA PRONTA CARREGADA (RASCUNHO)*\n\n` +
        `🏷️ *Campanha:* ${campanha.titulo}\n` +
        `🎯 *Coorte alvo:* ${campanha.tipoCoorte}\n` +
        `📊 *Lote sugerido:* ${qtdSugerida} clientes\n` +
        `${linhaMidiaCamp}\n\n` +
        `📝 *Prévia do texto (exemplo Spintax):*\n"${exemploMensagem}"\n\n` +
        `🔒 _Nenhuma mensagem foi enviada ainda._\n` +
        `👉 *Próximos passos:*\n` +
        `• *#testar_disparo* ➔ Receber teste no seu WhatsApp\n` +
        `• *#confirmar_disparo ${qtdSugerida}* ➔ Iniciar disparo real na janela comercial`
    );
    return true;
  }

  // --------------------------------------------------------------------------
  // 4. #TESTAR_DISPARO
  // --------------------------------------------------------------------------
  if (lower === '#testar_disparo' || lower === '#teste_disparo' || lower === '#testardisparo') {
    if (!isAutorizado) {
      await whatsappAdapter.enviarTextoUniversal(destinoEnvio, '⛔ *Comando restrito.*');
      return true;
    }

    if (typeof redisService?.definirModoMontagemEncarte === 'function') {
      await redisService.definirModoMontagemEncarte(autor, false).catch(() => {});
    }

    const ofertaAtiva = await obterRascunhoOferta();
    if (!ofertaAtiva || !ofertaAtiva.texto) {
      await whatsappAdapter.enviarTextoUniversal(
        destinoEnvio,
        '⚠️ *Nenhuma oferta ou campanha registrada ainda!*\nEnvie *#encarte [mensagem]* (+ fotos), *#oferta [mensagem]* ou *#campanha churrasco*.'
      );
      return true;
    }

    const listaImgsTeste = obterListaImagensOferta(ofertaAtiva);
    await whatsappAdapter.enviarTextoUniversal(
      destinoEnvio,
      `⏳ *Enviando teste da campanha para o seu celular (${listaImgsTeste.length > 0 ? `${listaImgsTeste.length} foto(s)` : 'texto/vídeo'})...*`
    );

    try {
      const telefoneDestinoTeste =
        telefoneResolvido ||
        (!normalizarChaveLid(remetenteTelefone) && remetenteTelefone) ||
        destinoEnvio;
      const textoFinalTeste = disparoHumanizadoService.formatarMensagemParaCliente(
        ofertaAtiva.texto,
        'Diogo'
      );

      const videoTeste = ofertaAtiva.videoUrl || ofertaAtiva.base64Video || null;
      const temVideoTeste = Boolean(videoTeste || ofertaAtiva.videoObj);

      if (temVideoTeste && typeof whatsappAdapter.enviarVideoUniversal === 'function') {
        await whatsappAdapter.enviarVideoUniversal(telefoneDestinoTeste, videoTeste, textoFinalTeste, {
          videoObj: ofertaAtiva.videoObj || null,
        });
      } else if (listaImgsTeste.length > 0 && typeof whatsappAdapter.enviarImagemUniversal === 'function') {
        await whatsappAdapter.enviarImagemUniversal(telefoneDestinoTeste, listaImgsTeste[0], textoFinalTeste);
        for (let p = 1; p < listaImgsTeste.length; p++) {
          await new Promise((r) => setTimeout(r, 900));
          await whatsappAdapter.enviarImagemUniversal(telefoneDestinoTeste, listaImgsTeste[p], '');
        }
      } else {
        await whatsappAdapter.enviarTextoUniversal(telefoneDestinoTeste, textoFinalTeste);
      }

      const qtdSug = ofertaAtiva.limitePadrao || 100;
      await whatsappAdapter.enviarTextoUniversal(
        destinoEnvio,
        `✅ *Teste enviado com sucesso!*\nSe ficou bom, escolha:\n• *#programar_disparo* ➔ Programar envio anti-ban para toda a lista da loja\n• *#confirmar_disparo ${qtdSug}* ➔ Disparar imediatamente`
      );
    } catch (err) {
      await whatsappAdapter.enviarTextoUniversal(destinoEnvio, `❌ *Erro ao enviar teste:* ${err.message}`);
    }
    return true;
  }

  // --------------------------------------------------------------------------
  // 4.5 #PROGRAMAR_DISPARO / #AGENDAR_DISPARO [qtd|todos] [HH:MM|amanha] [status]
  // --------------------------------------------------------------------------
  if (
    lower === '#programar_disparo' || lower.startsWith('#programar_disparo ') ||
    lower === '#agendar_disparo' || lower.startsWith('#agendar_disparo ') ||
    lower === '#programar' || lower.startsWith('#programar ')
  ) {
    if (!isAutorizado) {
      await whatsappAdapter.enviarTextoUniversal(destinoEnvio, '⛔ *Comando restrito ao Diogo.*');
      return true;
    }

    if (typeof redisService?.definirModoMontagemEncarte === 'function') {
      await redisService.definirModoMontagemEncarte(autor, false).catch(() => {});
    }

    const argProg = t.replace(/^#(programar_disparo|agendar_disparo|programar)\s*/i, '').trim();
    if (/^status$/i.test(argProg)) {
      const progAtual = typeof redisService?.obterCampanhaProgramada === 'function'
        ? await redisService.obterCampanhaProgramada()
        : null;
      if (!progAtual) {
        await whatsappAdapter.enviarTextoUniversal(destinoEnvio, '📭 *Nenhuma campanha programada no momento.*');
        return true;
      }
      const totalPags = obterListaImagensOferta(progAtual).length;
      await whatsappAdapter.enviarTextoUniversal(
        destinoEnvio,
        `🗓️ *STATUS DA PROGRAMAÇÃO*\n` +
          `• Status: *${progAtual.status}*\n` +
          `• Encarte: *${totalPags}* foto(s) | Coorte: *${progAtual.tipoCoorte}*\n` +
          `• Enviados acumulados: *${progAtual.enviadosAcumulados || 0}*${progAtual.metaTotal > 0 ? ` / ${progAtual.metaTotal}` : ' (toda a lista elegível)'}\n` +
          `• Início / retomada: *${progAtual.inicioLabel || 'Próxima janela comercial'}*`
      );
      return true;
    }

    const ofertaAtiva = await obterRascunhoOferta();
    if (!ofertaAtiva || !ofertaAtiva.texto) {
      await whatsappAdapter.enviarTextoUniversal(
        destinoEnvio,
        '⚠️ *Nenhum encarte ou oferta carregado!*\nEnvie primeiro as fotos com *#encarte* ou *#oferta [texto]*.'
      );
      return true;
    }

    const imgsProg = obterListaImagensOferta(ofertaAtiva);
    const semHorario = argProg.replace(/\b\d{1,2}[:h]\d{0,2}\b/gi, '');
    const mQtd = semHorario.match(/\b(\d{2,4})\b/);
    const metaTotal = mQtd ? Math.max(1, parseInt(mQtd[1], 10)) : 0; // 0 = toda a lista elegível em blocos diários anti-ban
    const ag = parsearHorarioProgramadoBRT(argProg);

    const payloadProgramado = {
      id: `PROG-${Date.now()}`,
      status: 'AGENDADA',
      iniciarEmMs: ag.inicioMs,
      inicioLabel: ag.label,
      tipoCoorte: ofertaAtiva.tipoCoorte || 'OFERTA_RELAMPAGO_CHEFE',
      texto: ofertaAtiva.texto,
      imagemBase64: imgsProg[0] || ofertaAtiva.imagemBase64 || null,
      imagensBase64: imgsProg,
      videoUrl: ofertaAtiva.videoUrl || null,
      base64Video: ofertaAtiva.base64Video || null,
      videoObj: ofertaAtiva.videoObj || null,
      metaTotal,
      enviadosAcumulados: 0,
      loteDiarioMax: 250,
      destinoNotificacao: destinoEnvio,
      criadoPor: autor,
      criadoEm: new Date().toISOString(),
    };

    if (typeof redisService?.salvarCampanhaProgramada === 'function') {
      await redisService.salvarCampanhaProgramada(payloadProgramado);
    }
    if (typeof redisService?.definirAbortarCampanha === 'function') {
      await redisService.definirAbortarCampanha(false).catch(() => {});
    }

    await whatsappAdapter.enviarTextoUniversal(
      destinoEnvio,
      `🗓️ *DISPARO DO ENCARTE PROGRAMADO (MODO ANTI-BAN)!*\n\n` +
        `📸 *Páginas:* ${imgsProg.length} ${imgsProg.length === 1 ? 'foto' : 'fotos'}\n` +
        `👥 *Público:* ${metaTotal > 0 ? `Até ${metaTotal} clientes` : 'Toda a lista elegível da loja (sem opt-out)'}\n` +
        `⏰ *Início previsto:* ${ag.label}\n` +
        `🛡️ *Proteção Anti-Ban automática:*\n` +
        `• Janela comercial: *08:30–11:30* e *14:00–17:30* (Seg–Sáb)\n` +
        `• Teto seguro: *250 clientes/dia* (divide em dias/janelas sozinho)\n` +
        `• Cadência: *45s a 90s* entre clientes + pausa 5–8 min a cada 25 envios\n` +
        `• Acompanhe com *#programar_disparo status* | Cancele com *#parar_disparo*`
    );
    return true;
  }

  // --------------------------------------------------------------------------
  // 5. #CONFIRMAR_DISPARO [quantidade] [forcar]
  // --------------------------------------------------------------------------
  if (lower.startsWith('#confirmar_disparo') || lower.startsWith('#confirmardisparo')) {
    if (!isAutorizado) {
      await whatsappAdapter.enviarTextoUniversal(destinoEnvio, '⛔ *Comando restrito ao Diogo.*');
      return true;
    }

    if (typeof redisService?.definirModoMontagemEncarte === 'function') {
      await redisService.definirModoMontagemEncarte(autor, false).catch(() => {});
    }

    const ofertaAtiva = await obterRascunhoOferta();
    if (!ofertaAtiva || !ofertaAtiva.texto) {
      await whatsappAdapter.enviarTextoUniversal(
        destinoEnvio,
        '⚠️ *Nenhuma oferta registrada para disparar!*\nEnvie primeiro *#encarte* (+ fotos), *#oferta [mensagem]* ou *#campanha churrasco*.'
      );
      return true;
    }

    const listaImgsDisp = obterListaImagensOferta(ofertaAtiva);
    const matchQtd = t.match(/\d+/);
    const padraoQtd = Math.min(Math.max(Number(ofertaAtiva.limitePadrao || 50), 1), 400);
    const qtdAlvo = matchQtd ? Math.min(Math.max(parseInt(matchQtd[0], 10), 1), 400) : padraoQtd;
    const forcarHorario = /\b(forcar|forçar|force)\b/i.test(lower);
    const coorteAlvo = ofertaAtiva.tipoCoorte || 'OFERTA_RELAMPAGO_CHEFE';

    await whatsappAdapter.enviarTextoUniversal(
      destinoEnvio,
      `🚀 *DISPARO AUTORIZADO PELO CHEFE!*\n\n` +
        `🏷️ *Coorte:* ${coorteAlvo}${listaImgsDisp.length > 1 ? ` (${listaImgsDisp.length} fotos)` : ''}\n` +
        `🎯 *Meta de envio:* ${qtdAlvo} clientes da base\n` +
        `🕒 *Horário:* ${forcarHorario ? 'Forçado manualmente (teste)' : 'Janela comercial (08h30–11h30 / 14h00–17h30)'}\n` +
        `⏱️ *Cadência:* Jitter inteligente de ${listaImgsDisp.length > 1 ? '45s a 90s' : '35s a 75s'} entre envios\n` +
        `🛑 *Pausa protetiva:* Lotes com pausa a cada 25 envios\n` +
        `🛡️ *Proteção:* Opt-out obrigatório "SAIR" | Para cancelar: *#parar_disparo*`
    );

    // Executa em background sem travar a requisição do webhook
    setImmediate(async () => {
      try {
        if (disparoHumanizadoService && typeof disparoHumanizadoService.executarCampanhaCoorte === 'function') {
          const resultado = await disparoHumanizadoService.executarCampanhaCoorte({
            tipoCoorte: coorteAlvo,
            templateSpintax: ofertaAtiva.texto,
            imagemBase64OuUrl: listaImgsDisp[0] || ofertaAtiva.imagemBase64 || null,
            imagensBase64OuUrl: listaImgsDisp,
            videoBase64OuUrl: ofertaAtiva.videoUrl || ofertaAtiva.base64Video || null,
            videoObj: ofertaAtiva.videoObj || null,
            limiteDisparos: qtdAlvo,
            limiteEnvios: qtdAlvo,
            forcarHorario,
          });
          console.log('[operacoesHibridasDiogo] Campanha concluída:', resultado);

          if (!resultado || resultado.executado === false) {
            const motivo = resultado?.motivo || 'MOTIVO_DESCONHECIDO';
            const msgBloqueio =
              motivo === 'FORA_DA_JANELA_COMERCIAL'
                ? `⏸️ *Disparo não iniciado:* Fora da janela comercial (08:30–11:30 e 14:00–17:30, seg–sáb).\n• Envie *#programar_disparo* para agendar automaticamente na próxima janela\n• Ou para teste imediato: *#confirmar_disparo ${qtdAlvo} forcar*`
                : `⚠️ *Disparo não executado:* ${motivo}`;
            await whatsappAdapter.enviarTextoUniversal(destinoEnvio, msgBloqueio);
            return;
          }

          const enviados = resultado.enviados ?? resultado.totalEnviados ?? 0;
          const falhas = resultado.falhas ?? 0;
          const totalHoje = resultado.totalHoje ?? 0;
          const abortado = Boolean(resultado.abortado);

          if (abortado) {
            await whatsappAdapter.enviarTextoUniversal(
              destinoEnvio,
              `🛑 *Disparo interrompido via #parar_disparo!*\n` +
                `• Coorte: *${resultado.coorte || coorteAlvo}*\n` +
                `• Enviados até a parada: *${enviados}*\n` +
                `• Falhas/Bloqueios: *${falhas}*\n` +
                `• Total acumulado hoje: *${totalHoje}/400*`
            );
            return;
          }

          await whatsappAdapter.enviarTextoUniversal(
            destinoEnvio,
            `🏁 *Disparo concluído!*\n` +
              `• Coorte: *${resultado.coorte || coorteAlvo}*\n` +
              `• Enviados: *${enviados}*\n` +
              `• Falhas/Bloqueios: *${falhas}*\n` +
              `• Total acumulado hoje: *${totalHoje}/400*` +
              (resultado.mensagem ? `\n• Info: ${resultado.mensagem}` : '')
          );
        }
      } catch (err) {
        console.error('[operacoesHibridasDiogo] Erro ao executar campanha:', err);
        await whatsappAdapter
          .enviarTextoUniversal(destinoEnvio, `❌ *Erro ao executar campanha:* ${err.message}`)
          .catch(() => {});
      }
    });

    return true;
  }

  // --------------------------------------------------------------------------
  // 6. #PARAR_DISPARO
  // --------------------------------------------------------------------------
  if (lower === '#parar_disparo' || lower === '#parardisparo' || lower === '#cancelar_disparo') {
    if (!isAutorizado) {
      await whatsappAdapter.enviarTextoUniversal(destinoEnvio, '⛔ *Comando restrito ao Diogo.*');
      return true;
    }

    if (typeof redisService?.definirAbortarCampanha === 'function') {
      await redisService.definirAbortarCampanha(true);
    }
    if (typeof redisService?.definirModoMontagemEncarte === 'function') {
      await redisService.definirModoMontagemEncarte(autor, false).catch(() => {});
    }
    if (typeof redisService?.obterCampanhaProgramada === 'function' && typeof redisService?.salvarCampanhaProgramada === 'function') {
      const prog = await redisService.obterCampanhaProgramada().catch(() => null);
      if (prog && ['AGENDADA', 'PAUSADA_JANELA', 'EM_EXECUCAO'].includes(prog.status)) {
        prog.status = 'CANCELADA';
        await redisService.salvarCampanhaProgramada(prog).catch(() => {});
      }
    }
    await whatsappAdapter.enviarTextoUniversal(
      destinoEnvio,
      '🛑 *Sinal de parada enviado!* O disparo em andamento será abortado imediatamente antes do próximo envio.'
    );
    return true;
  }

  // --------------------------------------------------------------------------
  // 7. #PAUSAR / #ATIVAR (Pausa Global)
  // --------------------------------------------------------------------------
  if (lower === '#pausar' || lower === '#pausar_tudo') {
    if (!isAutorizado) {
      await whatsappAdapter.enviarTextoUniversal(destinoEnvio, '⛔ *Comando restrito ao Diogo.*');
      return true;
    }

    if (typeof redisService?.definirPausaGlobal === 'function') {
      await redisService.definirPausaGlobal(true);
    }
    await whatsappAdapter.enviarTextoUniversal(
      destinoEnvio,
      '⏸️ *Automação PAUSADA GLOBALMENTE.*\nO cumprimento inicial e a escuta receptiva estão desligados até você enviar *#ativar*.'
    );
    return true;
  }

  if (lower === '#ativar') {
    if (!isAutorizado) {
      await whatsappAdapter.enviarTextoUniversal(destinoEnvio, '⛔ *Comando restrito ao Diogo.*');
      return true;
    }

    if (typeof redisService?.definirPausaGlobal === 'function') {
      await redisService.definirPausaGlobal(false);
    }
    await whatsappAdapter.enviarTextoUniversal(
      destinoEnvio,
      '▶️ *Automação ATIVADA GLOBALMENTE!*\nO cumprimento inicial e a escuta receptiva estão operando normalmente.'
    );
    return true;
  }

  // --------------------------------------------------------------------------
  // 8. #METRICAS
  // --------------------------------------------------------------------------
  if (lower === '#metricas' || lower === '#métricas') {
    if (!isAutorizado) {
      await whatsappAdapter.enviarTextoUniversal(destinoEnvio, '⛔ *Comando restrito ao Diogo.*');
      return true;
    }

    const m = await consultarMetricasResumo();
    const fmt = (val) => (val === null || val === undefined ? 'indisponível' : String(val));
    const msgMetricas =
      `📊 *PAINEL DE MÉTRICAS — COISAS DA ROÇA*\n\n` +
      `⚙️ *Estado do Sistema*\n` +
      `• Automação Receptiva: ${m.pausaGlobal ? '⏸️ PAUSADA' : '🟢 ATIVA'}\n` +
      `• Campanhas Automáticas (CRON): ${m.campanhaAuto ? '🟢 ATIVAS' : '⏸️ DESLIGADAS'}\n` +
      `• Disparos de campanha hoje: *${m.disparosHoje}/400*\n\n` +
      `👥 *Base de Clientes (Supabase)*\n` +
      `• Total cadastrados: *${fmt(m.clientesTotal)}*\n` +
      `• Elegíveis (sem opt-out): *${fmt(m.clientesAtivos)}*\n` +
      `• Opt-out (SAIR): *${fmt(m.clientesOptOut)}*\n\n` +
      `🥩 *Pedidos & Impressão Caixa 1*\n` +
      `• Pedidos hoje / total: *${fmt(m.pedidosHoje)}* / *${fmt(m.pedidosTotal)}*\n` +
      `• Fila PENDENTE: *${fmt(m.filaPendentes)}* | IMPRESSOS hoje: *${fmt(m.filaImpressosHoje)}* | ERRO: *${fmt(m.filaErros)}*` +
      (m.errosDb.length > 0 ? `\n\n⚠️ _Aviso DB:_ ${m.errosDb.join(' | ')}` : '');

    await whatsappAdapter.enviarTextoUniversal(destinoEnvio, msgMetricas);
    return true;
  }

  // --------------------------------------------------------------------------
  // 8.5 #FECHAMENTO / #RELATORIO / #VENDAS (Resumo das vendas do dia no celular)
  // --------------------------------------------------------------------------
  if (
    lower === '#fechamento' ||
    lower.startsWith('#fechamento ') ||
    lower === '#relatorio' ||
    lower === '#relatório' ||
    lower === '#vendas'
  ) {
    if (!isAutorizado) {
      await whatsappAdapter.enviarTextoUniversal(destinoEnvio, '⛔ *Comando restrito ao Diogo.*');
      return true;
    }

    const deveImprimirFita = /\b(imprimir|fita|cupom|termica|térmica)\b/i.test(lower);
    await executarFechamentoExpediente({
      destinoWhatsapp: destinoEnvio,
      enviarWhatsapp: true,
      enfileirarFita: deveImprimirFita,
    });
    return true;
  }

  // --------------------------------------------------------------------------
  // 9. #STATUS [legenda] (Stories 24h da Loja)
  // --------------------------------------------------------------------------
  if (lower.startsWith('#status')) {
    if (!isAutorizado) {
      await whatsappAdapter.enviarTextoUniversal(destinoEnvio, '⛔ *Comando restrito ao Diogo.*');
      return true;
    }

    const legenda = t.replace(/^#status\s*/i, '').trim();

    await whatsappAdapter.enviarTextoUniversal(destinoEnvio, '⏳ *Publicando no Status do WhatsApp oficial da loja...*');

    try {
      if (typeof whatsappAdapter.publicarStatusWhatsApp === 'function') {
        const resp = await whatsappAdapter.publicarStatusWhatsApp({
          texto: legenda || 'Oferta especial Coisas da Roça!',
          base64OuUrlImagem: isImage && base64Image ? base64Image : null,
          base64OuUrlVideo: temVideoAnexado ? (videoUrl || base64Video || null) : null,
          videoObj: temVideoAnexado ? (videoObj || null) : null,
        });

        if (resp && resp.ok) {
          const msgOkStatus = temVideoAnexado
            ? '🎬 *Status em vídeo publicado com sucesso no WhatsApp da Loja!*\nJá está visível para todos os contatos salvos por 24 horas.'
            : '📸 *Status publicado com sucesso no WhatsApp da Loja!*\nJá está visível para todos os contatos salvos por 24 horas.';
          await whatsappAdapter.enviarTextoUniversal(destinoEnvio, msgOkStatus);
        } else {
          await whatsappAdapter.enviarTextoUniversal(
            destinoEnvio,
            `⚠️ *Aviso ao publicar Status:* A rota de Status não foi aceita pela instância atual (${resp?.motivo || 'Erro'}). Mas a oferta segue disponível para disparo!`
          );
        }
      } else {
        await whatsappAdapter.enviarTextoUniversal(
          destinoEnvio,
          '⚠️ *Aviso:* Função de publicação de Status indisponível no adaptador WhatsApp.'
        );
      }
    } catch (err) {
      await whatsappAdapter.enviarTextoUniversal(destinoEnvio, `❌ *Erro ao publicar status:* ${err.message}`);
    }
    return true;
  }

  return false;
}

module.exports = {
  isTelefoneComandoAutorizado,
  pareceBlocoResumoEditado,
  processarEdicaoDiretaJussara,
  processarComandoDiogo,
  capturarMidiaAlbumEncarteSeAtivo,
};
