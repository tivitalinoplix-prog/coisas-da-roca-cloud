/**
 * SERVIÇO DE DISPARO HUMANIZADO & ENGENHARIA ANTI-BAN - COISAS DA ROÇA
 * Açougue e Mercearia Artesanal de Macaé/RJ
 *
 * Funcionalidades:
 * 1. Resolução dinâmica de Spintax ({Bom dia|Olá|Oi, tudo bem?})
 * 2. Jitter randômico com delays variáveis de 35s a 75s
 * 3. Pausas automáticas de lote (5 a 8 minutos a cada 25 envios)
 * 4. Trava de janela comercial (08:30-11:30 e 14:00-17:30)
 * 5. Trava diária de teto de disparos (250 a 400/dia) persistida no Redis
 * 6. Proteção absoluta de Opt-Out e Contatos Especiais (motoboys/funcionários/parceiros)
 * 7. Respeito ao MODO_TESTE_EXCLUSIVO e abortamento em tempo real (#parar_disparo)
 */

const fs = require('fs');
const path = require('path');
const { pool } = require('../database');
const whatsappAdapter = require('./whatsappUniversalAdapter');
const redisService = require('./redisService');

// Fallback hardcoded de segurança com os últimos 8 dígitos da equipe, Diogo, motoboys, suporte e VIP B2B
const BLOQUEADOS_FALLBACK_ULTIMOS8 = [
  '97621921', // Balcão ACR (5522997621921)
  '99766763', // Diogo Farah (5522999766763)
  '99554125', // Mara Rocha (5522999554125)
  '99496704', // Mara Marinho (5522999496704)
  '99959331', // Rosilda (5522999959331)
  '98548251', // Rosângela (5522998548251)
  '98315708', // Antônio Açougueiro Didi (5522998315708)
  '98123102', // Zeca (5522998123102)
  '97477271', // Taiza Franco (5522997477271)
  '92762730', // Iasmyn Carvalho (5522992762730)
  '81133427', // Patrick (5522981133427)
  '92449963', // Bruno Funcionário ACR (5522992449963)
  '88154186', // Jussara Balcão (5522988154186)
  '92676855', // Zé Mário Entregador (5522992676855)
  '97935518', // Entregador 5518 (5522997935518)
  '98021154', // Gabriel Souza DAM (5522998021154)
  '91042115', // Gabriel Fome de Churrasco VIP B2B (5522991042115)
  '99884222', // Marciano (5522999884222)
  '97270014', // Casa das Embalagens - Fornecedor (5522997270014)
  '92697043', // Adriano Andrade Queijos - Fornecedor (5522992697043)
];

function obterCaminhosCandidatosContatos() {
  return [
    path.resolve(__dirname, '../../config/contatos_especiais.json'),
    path.resolve(__dirname, '../../../config/contatos_especiais.json'),
    path.resolve(process.cwd(), 'config/contatos_especiais.json'),
    path.resolve(process.cwd(), 'app/config/contatos_especiais.json'),
  ];
}

// Carregar contatos especiais bloqueados para campanhas (suporta estrutura local e container cloud)
function carregarContatosBloqueados() {
  const bloqueadosSet = new Set();

  for (const candidatoPath of obterCaminhosCandidatosContatos()) {
    if (!fs.existsSync(candidatoPath)) continue;
    try {
      const data = JSON.parse(fs.readFileSync(candidatoPath, 'utf-8'));
      for (const [tel, info] of Object.entries(data || {})) {
        if (info && (info.auto_responder === false || info.tipo !== 'TESTE')) {
          const digits = String(tel || '').replace(/\D/g, '');
          if (digits) bloqueadosSet.add(digits);
        }
      }
      break;
    } catch (e) {
      console.warn(`Aviso: erro ao ler ${candidatoPath}:`, e.message);
    }
  }

  for (const u8 of BLOQUEADOS_FALLBACK_ULTIMOS8) {
    const jaTem = Array.from(bloqueadosSet).some((d) => d.length >= 8 && d.slice(-8) === u8);
    if (!jaTem) {
      bloqueadosSet.add(`55229${u8}`);
    }
  }

  return Array.from(bloqueadosSet);
}

function isContatoBloqueadoCampanha(telefone, contatosBloqueados = null) {
  const cleanPhone = String(telefone || '').replace(/\D/g, '');
  if (!cleanPhone) return false;

  const ultimos8Alvo = cleanPhone.length >= 8 ? cleanPhone.slice(-8) : '';
  if (ultimos8Alvo && BLOQUEADOS_FALLBACK_ULTIMOS8.includes(ultimos8Alvo)) {
    return true;
  }

  const lista = Array.isArray(contatosBloqueados) ? contatosBloqueados : carregarContatosBloqueados();
  for (const item of lista) {
    const bloqueadoDigits = String(item || '').replace(/\D/g, '');
    if (!bloqueadoDigits) continue;
    if (bloqueadoDigits === cleanPhone) return true;
    if (ultimos8Alvo && bloqueadoDigits.length >= 8 && bloqueadoDigits.slice(-8) === ultimos8Alvo) {
      return true;
    }
  }
  return false;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Resolve Spintax: substitui blocos {opcao1|opcao2|opcao3} por uma opção aleatória
 */
function resolverSpintax(texto) {
  if (!texto) return '';
  const regex = /\{([^{}]+)\}/g;
  let resolvido = texto;
  while (regex.test(resolvido)) {
    resolvido = resolvido.replace(regex, (match, opcoes) => {
      const lista = opcoes.split('|');
      return lista[Math.floor(Math.random() * lista.length)];
    });
  }
  return resolvido;
}

function normalizarTelefoneCampanha(raw = '') {
  const s = String(raw || '').trim();
  if (!s || /@lid|@g\.us/i.test(s)) return null;
  let dig = s.replace(/@.*$/, '').replace(/\D/g, '');
  if ((dig.length === 10 || dig.length === 11) && !dig.startsWith('55')) {
    dig = `55${dig}`;
  }
  if (dig.length < 12 || dig.length > 13) return null;
  return dig;
}

/**
 * Calcula o próximo horário válido de janela comercial BRT (Seg-Sáb, 08:30-11:30 e 14:00-17:30).
 */
function calcularProximaJanelaComercialBRT(aPartirDeMs = Date.now()) {
  const inicio = Math.max(Date.now(), Number(aPartirDeMs) || Date.now());
  // Avança minuto a minuto em passos de 5 min (até 4 dias) no fuso BRT (UTC-3)
  for (let addMin = 0; addMin <= 4 * 24 * 60; addMin += 5) {
    const candMs = inicio + addMin * 60 * 1000;
    const d = new Date(candMs);
    const brtMs = candMs - 3 * 60 * 60 * 1000;
    const brt = new Date(brtMs);
    const dia = brt.getUTCDay();
    if (dia === 0) continue; // Domingo fechado
    const minDia = brt.getUTCHours() * 60 + brt.getUTCMinutes();
    const okManha = minDia >= 8 * 60 + 30 && minDia <= 11 * 60 + 25;
    const okTarde = minDia >= 14 * 60 && minDia <= 17 * 60 + 25;
    if (okManha || okTarde) {
      const dd = String(brt.getUTCDate()).padStart(2, '0');
      const mm = String(brt.getUTCMonth() + 1).padStart(2, '0');
      const hh = String(brt.getUTCHours()).padStart(2, '0');
      const mi = String(brt.getUTCMinutes()).padStart(2, '0');
      const hojeBrt = new Date(Date.now() - 3 * 60 * 60 * 1000);
      const ehHoje = brt.getUTCDate() === hojeBrt.getUTCDate() && brt.getUTCMonth() === hojeBrt.getUTCMonth();
      const label = `${ehHoje ? 'Hoje' : `${dd}/${mm}`} às ${hh}:${mi}`;
      return { timestampMs: d.getTime(), label, ehHoje };
    }
  }
  return { timestampMs: inicio + 3600 * 1000, label: 'Próximo dia útil às 08:30', ehHoje: false };
}

/**
 * Sincroniza contatos reais salvos na agenda do WhatsApp da loja para a tabela `clientes`
 * sem sobrescrever opt_out ou ultima_notificacao já registrados.
 */
async function sincronizarContatosLojaParaBanco({ maxPaginas = 12, porPagina = 250 } = {}) {
  if (!pool || typeof pool.query !== 'function' || typeof whatsappAdapter?.listarContatosWAPI !== 'function') {
    return { sincronizados: 0, novos: 0 };
  }
  const contatosBloqueados = carregarContatosBloqueados();
  const vistos = new Set();
  const lote = [];

  for (let p = 1; p <= maxPaginas; p++) {
    const { contacts, totalPages } = await whatsappAdapter.listarContatosWAPI(p, porPagina).catch(() => ({
      contacts: [],
      totalPages: 0,
    }));
    if (!Array.isArray(contacts) || contacts.length === 0) break;
    for (const c of contacts) {
      const tel = normalizarTelefoneCampanha(c?.phone || c?.id || c?.jid || '');
      if (!tel || vistos.has(tel) || isContatoBloqueadoCampanha(tel, contatosBloqueados)) continue;
      vistos.add(tel);
      const nome = String(c?.name || c?.pushName || c?.notify || '').trim().slice(0, 120) || null;
      lote.push({ tel, nome });
    }
    if (p >= totalPages) break;
  }

  let novos = 0;
  for (let i = 0; i < lote.length; i += 100) {
    const sub = lote.slice(i, i + 100);
    const tels = sub.map((x) => x.tel);
    const nomes = sub.map((x) => x.nome || 'Cliente WhatsApp');
    try {
      const r = await pool.query(
        `INSERT INTO clientes (telefone, nome, opt_out, ultima_compra)
         SELECT t, n, false, NULL
         FROM UNNEST($1::text[], $2::text[]) AS u(t, n)
         ON CONFLICT (telefone) DO NOTHING;`,
        [tels, nomes]
      );
      novos += Number(r?.rowCount || 0);
    } catch (_) {}
  }

  return { sincronizados: lote.length, novos };
}

/**
 * Valida se o momento atual está dentro da janela permitida para disparos comerciais
 */
function isJanelaComercialPermitida() {
  const agora = new Date();
  // Horário de Brasília (UTC-3)
  const horaUtc = agora.getUTCHours();
  const minutoUtc = agora.getUTCMinutes();
  const diaSemana = agora.getUTCDay(); // 0 = Domingo, 6 = Sábado

  // Domingo não dispara promoções
  if (diaSemana === 0) return false;

  const horaLocal = (horaUtc - 3 + 24) % 24;
  const minutosTotais = horaLocal * 60 + minutoUtc;

  const inicioManha = 8 * 60 + 30; // 08:30
  const fimManha = 11 * 60 + 30; // 11:30

  const inicioTarde = 14 * 60; // 14:00
  const fimTarde = 17 * 60 + 30; // 17:30

  const dentroManha = minutosTotais >= inicioManha && minutosTotais <= fimManha;
  const dentroTarde = minutosTotais >= inicioTarde && minutosTotais <= fimTarde;

  return dentroManha || dentroTarde;
}

// Contador diário em memória (fallback e leitura síncrona legada)
let contadorDisparosHoje = {
  data: new Date().toDateString(),
  total: 0,
};

function incrementarContadorDiario() {
  const hoje = new Date().toDateString();
  if (contadorDisparosHoje.data !== hoje) {
    contadorDisparosHoje.data = hoje;
    contadorDisparosHoje.total = 0;
  }
  contadorDisparosHoje.total++;
  return contadorDisparosHoje.total;
}

function obterTotalDisparosHoje() {
  const hoje = new Date().toDateString();
  if (contadorDisparosHoje.data !== hoje) {
    contadorDisparosHoje.data = hoje;
    contadorDisparosHoje.total = 0;
  }
  return contadorDisparosHoje.total;
}

async function incrementarContadorDiarioPersistido() {
  const ramTotal = incrementarContadorDiario();
  if (typeof redisService?.incrementarDisparosDiaRedis === 'function') {
    try {
      const redisTotal = Number(await redisService.incrementarDisparosDiaRedis(1)) || 0;
      const sincronizado = Math.max(ramTotal, redisTotal);
      contadorDisparosHoje.total = sincronizado;
      return sincronizado;
    } catch (err) {
      console.warn('[Disparo Humanizado] Falha ao incrementar contador no Redis:', err.message);
    }
  }
  return ramTotal;
}

async function obterTotalDisparosHojePersistido() {
  const ramTotal = obterTotalDisparosHoje();
  if (typeof redisService?.obterDisparosDiaRedis === 'function') {
    try {
      const redisTotal = Number(await redisService.obterDisparosDiaRedis()) || 0;
      const sincronizado = Math.max(ramTotal, redisTotal);
      contadorDisparosHoje.total = sincronizado;
      return sincronizado;
    } catch (err) {
      console.warn('[Disparo Humanizado] Falha ao ler contador do Redis:', err.message);
    }
  }
  return ramTotal;
}

/**
 * Personaliza a mensagem com o primeiro nome do cliente e rodapé de opt-out
 */
function formatarMensagemParaCliente(templateSpintax, nomeCliente) {
  let primeiroNome = 'amigo(a)';
  if (nomeCliente && typeof nomeCliente === 'string') {
    const limpo = nomeCliente.trim().replace(/^(Sr\.|Sra\.|Dona|Seu|Dr\.|Dra\.)\s+/i, '');
    const partes = limpo.split(/\s+/);
    if (partes[0] && partes[0].length >= 2) {
      primeiroNome = partes[0].charAt(0).toUpperCase() + partes[0].slice(1).toLowerCase();
    }
  }

  // 1. Substitui {nome} ANTES do processador de spintax
  const textoPersonalizado = String(templateSpintax || '').replace(/\{nome\}/gi, primeiroNome);

  // 2. Resolve todas as variações de Spintax
  let textoResolvido = resolverSpintax(textoPersonalizado);

  // 3. Rodapé obrigatório de opt-out anti-denúncia
  const rodapeOptOut = '\n\n_(Para não receber mais novidades, responda SAIR)_';
  if (!textoResolvido.includes('SAIR')) {
    textoResolvido += rodapeOptOut;
  }

  return textoResolvido;
}

/**
 * Envia uma mensagem individual respeitando todas as regras de proteção
 */
async function enviarMensagemIndividualHumanizada({
  telefone,
  nome,
  templateSpintax,
  imagemBase64OuUrl = null,
  imagensBase64OuUrl = null,
  videoBase64OuUrl = null,
  videoObj = null,
  origemCampanha = 'GERAL',
}) {
  const cleanPhone = normalizarTelefoneCampanha(telefone) || String(telefone || '').replace(/[^0-9]/g, '');
  if (!cleanPhone || !/^55\d{10,11}$/.test(cleanPhone)) {
    console.log(`🚫 [Disparo Humanizado] Telefone fora do padrão BR ignorado: ${cleanPhone || telefone}`);
    return { sucesso: false, motivo: 'TELEFONE_INVALIDO' };
  }

  // 1. Verificação de Modo de Teste Restrito
  const modoTeste = process.env.MODO_TESTE_EXCLUSIVO === 'true';
  const telefonesTestadores = (process.env.TELEFONES_TESTADORES || '5522998586180')
    .split(',')
    .map((t) => t.trim().replace(/[^0-9]/g, ''));

  if (modoTeste && !telefonesTestadores.some((t) => t && (t === cleanPhone || (t.length >= 8 && cleanPhone.slice(-8) === t.slice(-8))))) {
    console.log(`🔒 [Disparo Humanizado] Disparo para ${cleanPhone} bloqueado por MODO_TESTE_EXCLUSIVO.`);
    return { sucesso: false, motivo: 'MODO_TESTE_ATIVO' };
  }

  // 2. Verificação de Contatos Especiais Bloqueados (motoboys, suporte, parceiros B2B, equipe)
  const contatosBloqueados = carregarContatosBloqueados();
  if (isContatoBloqueadoCampanha(cleanPhone, contatosBloqueados)) {
    console.log(`👤 [Disparo Humanizado] ${cleanPhone} é contato interno/parceiro especial. Disparo bloqueado com sucesso!`);
    return { sucesso: false, motivo: 'CONTATO_ESPECIAL_BLOQUEADO' };
  }

  // 3. Monta texto personalizado com Spintax e lista de páginas do encarte (até 15 fotos)
  const textoFinal = formatarMensagemParaCliente(templateSpintax, nome);
  const listaImagens = (
    Array.isArray(imagensBase64OuUrl) && imagensBase64OuUrl.length > 0
      ? imagensBase64OuUrl
      : (imagemBase64OuUrl ? [imagemBase64OuUrl] : [])
  ).filter(Boolean).slice(0, 15);

  try {
    console.log(`📤 [Disparo Humanizado] Enviando para ${nome || 'Cliente'} (${cleanPhone})${listaImagens.length > 1 ? ` [${listaImagens.length} fotos]` : ''}...`);
    const temVideo = Boolean(videoBase64OuUrl || videoObj);
    let retorno;
    if (temVideo && typeof whatsappAdapter?.enviarVideoUniversal === 'function') {
      retorno = await whatsappAdapter.enviarVideoUniversal(
        cleanPhone,
        videoBase64OuUrl || null,
        textoFinal,
        { videoObj: videoObj || null }
      );
    } else if (listaImagens.length > 0 && typeof whatsappAdapter?.enviarImagemUniversal === 'function') {
      retorno = await whatsappAdapter.enviarImagemUniversal(cleanPhone, listaImagens[0], textoFinal);
      for (let p = 1; p < listaImagens.length; p++) {
        await sleep(1200 + Math.floor(Math.random() * 500));
        await whatsappAdapter.enviarImagemUniversal(cleanPhone, listaImagens[p], '').catch((errPag) => {
          console.warn(`[Disparo Humanizado] Falha na página ${p + 1} para ${cleanPhone}:`, errPag.message);
        });
      }
    } else {
      retorno = await whatsappAdapter.enviarTextoUniversal(cleanPhone, textoFinal);
    }

    await incrementarContadorDiarioPersistido();

    if (typeof redisService?.marcarCampanhaEnviadaCliente === 'function') {
      await redisService.marcarCampanhaEnviadaCliente(cleanPhone, origemCampanha).catch((e) => {
        console.warn('Aviso marcarCampanhaEnviadaCliente:', e.message);
      });
    }

    // Atualiza metadados no Supabase
    if (pool && typeof pool.query === 'function') {
      await pool
        .query(
          `UPDATE clientes 
           SET ultima_notificacao = NOW(),
               total_notificacoes = COALESCE(total_notificacoes, 0) + 1
           WHERE telefone = $1;`,
          [cleanPhone]
        )
        .catch((e) => console.warn('Aviso update cliente:', e.message));

      // Registra na tabela de conversas para histórico
      const tipoMsgHistorico = temVideo ? 'video' : (listaImagens.length > 0 ? 'imagem' : 'texto');
      await pool
        .query(
          `INSERT INTO conversas (cliente_telefone, nome_cliente, mensagem_cliente, tipo_mensagem, resposta_ia, tempo_resposta_ms, criado_em)
           VALUES ($1, $2, $3, $4, $5, 0, NOW());`,
          [cleanPhone, nome, `[CAMPANHA: ${origemCampanha}${listaImagens.length > 1 ? ` ${listaImagens.length}p` : ''}]`, tipoMsgHistorico, textoFinal]
        )
        .catch((e) => console.warn('Aviso insert conversa:', e.message));
    }

    return { sucesso: true, retorno };
  } catch (err) {
    console.error(`❌ [Disparo Humanizado] Falha ao enviar para ${cleanPhone}:`, err.message);
    return { sucesso: false, motivo: err.message };
  }
}

/**
 * Executa uma campanha segmentada para uma Coorte específica
 */
async function executarCampanhaCoorte({
  tipoCoorte, // 'REATIVACAO_D15', 'CHURRASCO_SEXTA', 'DIA_A_DIA', 'AGUA_20L', 'OFERTA_RELAMPAGO_CHEFE', 'ENCARTE_LOJA'
  templateSpintax,
  imagemBase64OuUrl = null,
  imagensBase64OuUrl = null,
  videoBase64OuUrl = null,
  videoObj = null,
  limiteDisparos,
  limiteEnvios,
  forcarHorario = false, // true apenas para testes manuais
  respeitarJanelaEmTempoReal = false,
  tetoDiarioOverride = null,
  intervaloNotificacaoDias = 3,
  onProgressoEnvio = null,
} = {}) {
  const tetoDiarioEfetivo = Math.min(Math.max(Number(tetoDiarioOverride || 400), 1), 400);
  const limiteEfetivo = Math.min(Math.max(Number(limiteDisparos ?? limiteEnvios ?? 250) || 250, 1), 400);
  const listaImagensCampanha = (
    Array.isArray(imagensBase64OuUrl) && imagensBase64OuUrl.length > 0
      ? imagensBase64OuUrl
      : (imagemBase64OuUrl ? [imagemBase64OuUrl] : [])
  ).filter(Boolean).slice(0, 15);

  if (typeof redisService?.definirAbortarCampanha === 'function') {
    await redisService.definirAbortarCampanha(false).catch(() => {});
  }

  const totalHojeInicio = await obterTotalDisparosHojePersistido();

  console.log('======================================================================');
  console.log(`📢 INICIANDO DISPARO HUMANIZADO - COORTE: ${tipoCoorte}`);
  console.log(`🎯 Meta do Lote: ${limiteEfetivo} clientes | Teto Hoje: ${totalHojeInicio}/${tetoDiarioEfetivo}`);
  console.log('======================================================================');

  if (!forcarHorario && !isJanelaComercialPermitida()) {
    console.log('⛔ Fora da janela comercial de atendimento (08:30-11:30 ou 14:00-17:30). Campanha pausada.');
    return { executado: false, motivo: 'FORA_DA_JANELA_COMERCIAL' };
  }

  // 1. Consulta clientes elegíveis no Supabase de acordo com a Coorte (já filtrando bloqueados internos no SQL)
  const ultimos8BloqueadosSql = Array.from(new Set(
    carregarContatosBloqueados()
      .map((d) => String(d || '').replace(/\D/g, ''))
      .filter((d) => d.length >= 8)
      .map((d) => d.slice(-8))
      .concat(BLOQUEADOS_FALLBACK_ULTIMOS8)
  ));
  let querySql = '';
  const queryParams = [limiteEfetivo, ultimos8BloqueadosSql];

  if (tipoCoorte === 'REATIVACAO_D15') {
    querySql = `
      SELECT telefone, nome 
      FROM clientes 
      WHERE COALESCE(opt_out, false) = false 
        AND RIGHT(regexp_replace(telefone, '[^0-9]', '', 'g'), 8) <> ALL($2::text[])
        AND (ultima_compra <= NOW() - INTERVAL '15 days' OR ultima_compra IS NULL)
        AND (ultima_notificacao <= NOW() - INTERVAL '7 days' OR ultima_notificacao IS NULL)
      ORDER BY COALESCE(ultima_notificacao, '2000-01-01'::timestamptz) ASC
      LIMIT $1;
    `;
  } else if (tipoCoorte === 'CHURRASCO_SEXTA') {
    querySql = `
      SELECT telefone, nome 
      FROM clientes 
      WHERE COALESCE(opt_out, false) = false 
        AND RIGHT(regexp_replace(telefone, '[^0-9]', '', 'g'), 8) <> ALL($2::text[])
        AND ('churrasco' = ANY(tags) OR tags IS NULL OR tags = '{}')
        AND (ultima_notificacao <= NOW() - INTERVAL '5 days' OR ultima_notificacao IS NULL)
      ORDER BY COALESCE(ultima_notificacao, '2000-01-01'::timestamptz) ASC
      LIMIT $1;
    `;
  } else if (tipoCoorte === 'AGUA_20L') {
    querySql = `
      SELECT telefone, nome 
      FROM clientes 
      WHERE COALESCE(opt_out, false) = false 
        AND RIGHT(regexp_replace(telefone, '[^0-9]', '', 'g'), 8) <> ALL($2::text[])
        AND ('agua' = ANY(tags) OR tags IS NULL OR tags = '{}')
        AND (ultima_notificacao <= NOW() - INTERVAL '4 days' OR ultima_notificacao IS NULL)
      ORDER BY COALESCE(ultima_notificacao, '2000-01-01'::timestamptz) ASC
      LIMIT $1;
    `;
  } else {
    const dias = Math.max(1, Math.min(30, parseInt(intervaloNotificacaoDias, 10) || 7));
    querySql = `
      SELECT telefone, nome 
      FROM clientes 
      WHERE COALESCE(opt_out, false) = false 
        AND telefone ~ '^55[0-9]{10,11}$'
        AND RIGHT(regexp_replace(telefone, '[^0-9]', '', 'g'), 8) <> ALL($2::text[])
        AND (ultima_notificacao <= NOW() - INTERVAL '${dias} days' OR ultima_notificacao IS NULL)
      ORDER BY ultima_compra DESC NULLS LAST, COALESCE(ultima_notificacao, '2000-01-01'::timestamptz) ASC
      LIMIT $1;
    `;
  }

  const res = await pool.query(querySql, queryParams);
  const clientes = res.rows || [];
  console.log(`📦 Encontrados ${clientes.length} clientes elegíveis para a Coorte ${tipoCoorte}.`);

  if (clientes.length === 0) {
    return {
      executado: true,
      abortado: false,
      coorte: tipoCoorte,
      enviados: 0,
      falhas: 0,
      totalEnviados: 0,
      totalHoje: await obterTotalDisparosHojePersistido(),
      mensagem: 'Nenhum cliente elegível pendente no momento.',
    };
  }

  let enviados = 0;
  let falhas = 0;

  async function checarAbortoCampanha() {
    if (typeof redisService?.verificarAbortarCampanha !== 'function') return null;
    const deveAbortar = await redisService.verificarAbortarCampanha().catch(() => false);
    if (!deveAbortar) return null;
    const totalHojeAborto = await obterTotalDisparosHojePersistido();
    console.log(`🛑 [Disparo Humanizado] Campanha ${tipoCoorte} abortada via #parar_disparo!`);
    return {
      executado: true,
      abortado: true,
      coorte: tipoCoorte,
      enviados,
      falhas,
      totalHoje: totalHojeAborto,
    };
  }

  for (let i = 0; i < clientes.length; i++) {
    if (enviados >= limiteEfetivo) break;
    const c = clientes[i];

    // Trava de abortamento em tempo real (#parar_disparo)
    const resultadoAborto = await checarAbortoCampanha();
    if (resultadoAborto) return resultadoAborto;

    // Trava de janela comercial contínua (pausa limpa ao dar 11:30 ou 17:30 em campanhas programadas)
    if (respeitarJanelaEmTempoReal && !forcarHorario && !isJanelaComercialPermitida()) {
      const totalHojeJanela = await obterTotalDisparosHojePersistido();
      console.log('⏸️ [Disparo Humanizado] Janela comercial encerrada durante o lote. Pausando para próxima janela...');
      return {
        executado: true,
        abortado: false,
        pausadoPorJanela: true,
        motivo: 'JANELA_ENCERRADA',
        coorte: tipoCoorte,
        enviados,
        falhas,
        totalHoje: totalHojeJanela,
      };
    }

    // Trava de segurança: limite diário global
    if ((await obterTotalDisparosHojePersistido()) >= tetoDiarioEfetivo) {
      console.log(`🛑 Limite diário anti-ban (${tetoDiarioEfetivo} envios) atingido. Interrompendo lote de hoje.`);
      const totalHojeTeto = await obterTotalDisparosHojePersistido();
      return {
        executado: true,
        abortado: false,
        pausadoPorTeto: true,
        motivo: 'TETO_DIARIO_ATINGIDO',
        coorte: tipoCoorte,
        enviados,
        falhas,
        totalHoje: totalHojeTeto,
      };
    }

    // A) Envio individual com personalização e mídia opcional (vídeo ou álbum/imagem)
    const resultado = await enviarMensagemIndividualHumanizada({
      telefone: c.telefone,
      nome: c.nome,
      templateSpintax,
      imagemBase64OuUrl: listaImagensCampanha[0] || null,
      imagensBase64OuUrl: listaImagensCampanha,
      videoBase64OuUrl,
      videoObj,
      origemCampanha: tipoCoorte,
    });

    if (resultado.sucesso) {
      enviados++;
      if (typeof onProgressoEnvio === 'function') {
        await Promise.resolve(onProgressoEnvio({ enviados, falhas, cliente: c })).catch(() => {});
      }
      if (enviados >= limiteEfetivo) break;
    } else {
      falhas++;
      if (
        resultado.motivo === 'CONTATO_ESPECIAL_BLOQUEADO' ||
        resultado.motivo === 'MODO_TESTE_ATIVO' ||
        resultado.motivo === 'TELEFONE_INVALIDO'
      ) {
        continue;
      }
    }

    if (i < clientes.length - 1) {
      const abortoAntesPausa = await checarAbortoCampanha();
      if (abortoAntesPausa) return abortoAntesPausa;
    }

    // B) Pausa Longa de Balcão a cada 25 mensagens (entre 5 e 8 minutos)
    if (enviados > 0 && enviados % 25 === 0 && i < clientes.length - 1) {
      const pausaLoteMin = Math.floor(Math.random() * (8 - 5 + 1)) + 5;
      console.log(`☕ [Anti-Ban] Lote de 25 mensagens concluído. Pausa natural de balcão de ${pausaLoteMin} minutos...`);
      await sleep(pausaLoteMin * 60 * 1000);
      continue;
    }

    // C) Jitter Randômico entre envios (45s–90s p/ encarte multi-fotos; 35s–75s p/ 1 foto/texto)
    if (i < clientes.length - 1) {
      const minSeg = listaImagensCampanha.length > 1 ? 45 : 35;
      const maxSeg = listaImagensCampanha.length > 1 ? 90 : 75;
      const delaySegundos = Math.floor(Math.random() * (maxSeg - minSeg + 1)) + minSeg;
      console.log(`⏳ [Anti-Ban] Aguardando ${delaySegundos}s para o próximo cliente (jitter randômico)...`);
      await sleep(delaySegundos * 1000);
    }
  }

  const totalHojeFinal = await obterTotalDisparosHojePersistido();

  console.log('======================================================================');
  console.log(`🎉 CAMPANHA ${tipoCoorte} FINALIZADA!`);
  console.log(`✅ Total Enviados: ${enviados} | ⚠️ Falhas/Bloqueios: ${falhas} | Total Hoje: ${totalHojeFinal}`);
  console.log('======================================================================');

  return {
    executado: true,
    abortado: false,
    coorte: tipoCoorte,
    enviados,
    falhas,
    totalHoje: totalHojeFinal,
  };
}

module.exports = {
  resolverSpintax,
  isJanelaComercialPermitida,
  calcularProximaJanelaComercialBRT,
  normalizarTelefoneCampanha,
  sincronizarContatosLojaParaBanco,
  formatarMensagemParaCliente,
  enviarMensagemIndividualHumanizada,
  executarCampanhaCoorte,
  obterTotalDisparosHoje,
  obterTotalDisparosHojePersistido,
  carregarContatosBloqueados,
  isContatoBloqueadoCampanha,
};
