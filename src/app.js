require('dotenv').config();
const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const {
  processarMensagemReceptiva,
  extrairListaComprasClienteVision,
  extrairPedidoEstruturadoEscutadora,
  aplicarCorrecaoPedidoEscutadora,
  formatarResumoPedidoWhatsApp,
  isConfirmacaoNaturalCliente,
  resolverAtalhoEmojiComando,
  decidirAcaoFigurinhaConfirmacao,
  validarEnderecoEntrega,
} = require('./services/atendimentoReceptivoService');
const redisService = require('./services/redisService');
const visaoComandosService = require('./services/visaoComandosService');
const pesagemPixService = require('./services/pesagemPixService');
const { executarFechamentoExpediente } = require('./services/fechamentoExpedienteService');
const { criarRotasGestorWhatsapp } = require('./routes/gestorWhatsappRoutes');

let disparoHumanizadoService = null;
try {
  disparoHumanizadoService = require('./services/disparoHumanizadoService');
} catch (e) {
  console.warn('[app] disparoHumanizadoService.js indisponível:', e.message);
}

let campanhasCatalogo = null;
try {
  campanhasCatalogo = require('./services/campanhasCatalogo');
} catch (e) {
  console.warn('[app] campanhasCatalogo.js indisponível:', e.message);
}

let operacoesHibridasDiogoService = null;
try {
  operacoesHibridasDiogoService = require('./services/operacoesHibridasDiogoService');
} catch (e) {
  console.warn('[app] operacoesHibridasDiogoService.js indisponível:', e.message);
}

let operatorMenuService = null;
try {
  operatorMenuService = require('./services/operatorMenuService');
} catch (e) {
  console.warn('[app] operatorMenuService.js indisponível:', e.message);
}

let db = null;
try {
  db = require('./database');
} catch (e) {
  console.warn('[app] database.js não carregado diretamente:', e.message);
}

let supabaseService = null;
try {
  supabaseService = require('./services/supabaseService');
} catch (e) {
  console.warn('[app] supabaseService.js indisponível:', e.message);
}

let whatsappAdapter = null;
try {
  whatsappAdapter = require('./services/whatsappUniversalAdapter');
} catch (e) {
  console.warn('[app] whatsappUniversalAdapter.js indisponível:', e.message);
}

let geminiService = null;
try {
  geminiService = require('./services/geminiService');
} catch (e) {
  console.warn('[app] geminiService.js indisponível:', e.message);
}

let impressaoTermicaService = null;
try {
  impressaoTermicaService = require('./services/impressaoTermicaService');
} catch (e) {
  console.warn('[app] impressaoTermicaService.js indisponível:', e.message);
}

let produtosService = null;
try {
  produtosService = require('./services/produtosService');
} catch (e) {
  console.warn('[app] produtosService.js indisponível:', e.message);
}

let cronService = null;
try {
  cronService = require('./services/cronService');
  if (process.env.NODE_ENV !== 'test' && cronService && typeof cronService.iniciarRotinasAgendadas === 'function') {
    cronService.iniciarRotinasAgendadas();
  }
} catch (e) {
  console.warn('[app] cronService.js indisponível:', e.message);
}

const cacheImpressoesHumanas = new Map(); // chave -> timestampMs (idempotência de 3 min)
const timersImpressaoAgendada = new Map(); // chave -> { timeoutId, presenceInterval, criadoEm }
const JANELA_IMPRESSAO_SEGURA_MS = Math.max(0, Number(process.env.JANELA_IMPRESSAO_SEGURA_MS || 10000));

function cancelarImpressaoAgendada(chavePrincipal = '', chaveAlternativa = '') {
  let cancelou = false;
  for (const k of [chavePrincipal, chaveAlternativa].filter(Boolean)) {
    const entry = timersImpressaoAgendada.get(k);
    if (entry) {
      if (entry.timeoutId) clearTimeout(entry.timeoutId);
      if (entry.presenceInterval) clearInterval(entry.presenceInterval);
      timersImpressaoAgendada.delete(k);
      cancelou = true;
    }
  }
  return cancelou;
}

function carregarTelefonesEquipeInterna() {
  const brutos = [
    '997621921', // Fixo Balcão ACR
    '999766763', // Diogo Farah
    '999554125', // Mara Rocha
    '999496704', // Mara Marinho
    '999959331', // Rosilda
    '998548251', // Rosângela
    '998315708', // Antônio Açougueiro (Didi)
    '998123102', // Zeca
    '997477271', // Taiza Franco
    '992762730', // Iasmyn Carvalho
    '981133427', // Patrick
    '992449963', // Bruno Funcionário ACR
    '988154186', // Jussara (Balcão)
    '992676855', // Zé Mário (Entregador)
    '997935518', // Entregador 5518
    '998021154', // Gabriel Souza (DAM Suporte)
    '999884222', // Marciano
  ];
  const sufixos = new Set(brutos.map((t) => t.slice(-8)));

  const caminhosConfig = [
    path.resolve(__dirname, '../../config/contatos_especiais.json'),
    path.resolve(__dirname, '../config/contatos_especiais.json'),
  ];
  for (const p of caminhosConfig) {
    try {
      if (fs.existsSync(p)) {
        const cfg = JSON.parse(fs.readFileSync(p, 'utf-8'));
        for (const [tel, dados] of Object.entries(cfg)) {
          if (dados && dados.auto_responder === false) {
            const limpo = String(tel).replace(/\D/g, '');
            if (limpo.length >= 8) sufixos.add(limpo.slice(-8));
          }
        }
        break;
      }
    } catch (_) {}
  }
  return sufixos;
}

const SUFIXOS_EQUIPE_8_DIGITOS = carregarTelefonesEquipeInterna();

/**
 * Verifica pelo sufixo numérico de 8 dígitos (checando chaveCanonica E telefoneReal resolvido de @lid).
 * Nunca bloqueia o número de testes do Txai (98586180) nem o VIP Fome de Churrasco (91042115).
 */
function isContatoEquipePorTelefone(identificador = '', telefoneReal = '') {
  const candidatos = [identificador, telefoneReal].filter(Boolean);
  for (const cand of candidatos) {
    const str = String(cand).trim();
    if (!str) continue;
    // LIDs fixos do Diogo (214516470173898) e da própria Loja (99746387607644) nunca recebem greeting de cliente
    if (str.includes('214516470173898') || str.includes('99746387607644')) return true;
    if (str.startsWith('lid:')) continue;
    const digitos = str.replace(/@.*$/, '').replace(/\D/g, '');
    if (digitos.length < 8 || digitos.length > 13) continue;
    const ultimos8 = digitos.slice(-8);
    if (ultimos8 === '98586180' || ultimos8 === '91042115') continue;
    if (SUFIXOS_EQUIPE_8_DIGITOS.has(ultimos8)) return true;
  }
  return false;
}

function isTelefoneAutorizadoFallback(telefoneOuChave = '') {
  const str = String(telefoneOuChave || '').trim();
  if (!str) return false;
  if (
    str.includes('173679971422247') || // Thiago Vitalino (@lid)
    str.includes('99746387607644')     // Loja (@lid)
  ) {
    return true;
  }
  if (str.startsWith('lid:')) return false;
  const limpo = str.replace(/@.*$/, '').replace(/\D/g, '');
  if (!limpo || limpo.length < 7 || limpo.length > 13) return false;
  return (
    limpo.endsWith('98586180') || // Thiago Vitalino (+55 22 99858-6180)
    limpo.endsWith('7621921') || // Balcão Loja
    limpo.endsWith('97621921')
  );
}

function isUsuarioAutorizadoComando(normalizado, chaveCanonica = '', telefoneReal = '') {
  if (normalizado?.fromMe) return true;
  const checkAutorizado = operacoesHibridasDiogoService && typeof operacoesHibridasDiogoService.isTelefoneComandoAutorizado === 'function'
    ? (operacoesHibridasDiogoService.isTelefoneComandoAutorizado(telefoneReal) || operacoesHibridasDiogoService.isTelefoneComandoAutorizado(chaveCanonica))
    : (isTelefoneAutorizadoFallback(telefoneReal) || isTelefoneAutorizadoFallback(chaveCanonica));
  return Boolean(checkAutorizado);
}

/**
 * Detecta se a atendente humana enviou o Gatilho Natural de Impressão ("Pedido confirmado!", "Pedido anotado!", "Confirmado!")
 * com trava de idempotência de 3 minutos para nunca duplicar cupom na Bematech.
 */
function isGatilhoNaturalImpressaoHumana(texto = '', chaveSessao = '', opcoes = {}) {
  const t = String(texto || '').trim();
  if (!t) return false;
  const pareceResumoComConfirmacao = /resumo do pedido/i.test(t);
  if (t.length > (pareceResumoComConfirmacao ? 2500 : 280)) return false;
  const bateuFrase =
    /\b(pedido\s+confirmado|otimo,?\s*pedido\s+confirmado|ótimo,?\s*pedido\s+confirmado|pedido\s+anotado|pode\s+imprimir|imprimir\s+(?:pedido|comanda|etiqueta))\b/i.test(t) ||
    /^(?:sim,?\s*)?confirmad[oa][!.\s]*$/i.test(t);
  if (!bateuFrase) return false;

  const isEdited = Boolean(opcoes?.isEdited);
  const hashTexto = crypto.createHash('sha1').update(t).digest('hex').slice(0, 10);
  const chaveIdemp = isEdited ? `${chaveSessao}:edit:${hashTexto}` : chaveSessao;

  const agora = Date.now();
  const ultima = cacheImpressoesHumanas.get(chaveIdemp) || 0;
  if (agora - ultima < 3 * 60 * 1000) {
    console.log(`[Idempotência Impressão Humana] Ignorando gatilho repetido em <3min para ${chaveIdemp}`);
    return false;
  }
  cacheImpressoesHumanas.set(chaveIdemp, agora);
  return true;
}

const app = express();
app.use(cors());
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: true, limit: '25mb' }));
app.use('/assets', express.static(path.join(__dirname, 'assets')));
app.get('/sw.js', (req, res) => {
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Service-Worker-Allowed', '/');
  res.sendFile(path.join(__dirname, 'assets', 'sw.js'));
});
app.get(['/', '/gestor', '/gestor/'], (req, res) => {
  res.sendFile(path.join(__dirname, 'assets', 'gestor.html'));
});

const PORT = process.env.PORT || 3000;
const INTERNAL_API_KEY = process.env.INTERNAL_API_KEY || 'coisasdaroca_internal_caixa1_secret_2026';

const logoPath = path.join(__dirname, 'assets', 'logo_coisas_da_roca.jpg');
let logoBase64 = null;
if (fs.existsSync(logoPath)) {
  try {
    logoBase64 = `data:image/jpeg;base64,${fs.readFileSync(logoPath).toString('base64')}`;
  } catch (e) {
    console.warn('[app] Falha ao carregar logo_coisas_da_roca.jpg:', e.message);
  }
}

function autenticarWorkerInterno(req, res, next) {
  if (!INTERNAL_API_KEY) return next();
  const token = req.headers['x-api-key'] || req.query.key;
  if (token !== INTERNAL_API_KEY) {
    return res.status(401).json({ error: 'Não autorizado' });
  }
  next();
}

const mensagensEnviadasPeloBot = new Set();
const timersDebounceLocais = new Map();

let pausaGlobalMemoria = process.env.AUTOMACOES_PAUSADAS !== 'false'; // Ativo quando AUTOMACOES_PAUSADAS=false; senão inicia pausado por segurança

function isAutomacaoPausadaGlobal() {
  return pausaGlobalMemoria || process.env.AUTOMACOES_PAUSADAS === 'true';
}

async function sincronizarPausaGlobal() {
  if (process.env.AUTOMACOES_PAUSADAS === 'true') {
    pausaGlobalMemoria = true;
    return true;
  }
  try {
    if (redisService && typeof redisService.obterPausaGlobal === 'function') {
      pausaGlobalMemoria = Boolean(await redisService.obterPausaGlobal());
    }
  } catch (_) {}
  return isAutomacaoPausadaGlobal();
}

// Sincroniza trava global com o Redis ao iniciar (único timer não-bloqueante)
setTimeout(async () => {
  const pausado = await sincronizarPausaGlobal();
  console.log(`[app] 🔒 Trava Global sincronizada com Redis: ${pausado ? 'PAUSADA' : 'ATIVA'}`);
}, 3000).unref();

const TEMPO_DEBOUNCE_MS = Number(process.env.DEBOUNCE_MS ?? 7000);
const TEMPO_PAUSA_HUMANA_SEG = Number(process.env.PAUSA_HUMANA_MINUTOS || 30) * 60;

function isNumeroTestador(chave = '') {
  if (redisService && typeof redisService.isNumeroTestador === 'function') {
    return redisService.isNumeroTestador(chave);
  }
  const cleanPhone = String(chave || '').replace(/\D/g, '');
  if (!cleanPhone) return false;
  return (
    cleanPhone.includes('998586180') ||
    cleanPhone.includes('173679971422247') ||
    cleanPhone.includes('148863600070757')
  );
}

function isMensagemFornecedorOuRobo(texto = '', pushName = '') {
  const txt = String(texto || '').toLowerCase();
  const nome = String(pushName || '').toLowerCase();

  const termosRobo = [
    'statementcallback', 'bad sql grammar', 'chat_bot', 'java.sql',
    'funcao invalida', 'função inválida', 'opcao invalida', 'opção inválida',
    'atendimento automatico', 'atendimento automático', 'ticket antecipado',
  ];
  for (const t of termosRobo) {
    if (txt.includes(t)) return `Chatbot/Sistema (${t})`;
  }

  const termosFornecedores = [
    'panko', 'dan solucoes', 'dan soluções', 'dam solucoes', 'dam soluções',
    'arte fruti', 'artefruti', 'menino do polvilho', 'macae med', 'macaé med',
    'andre grafica', 'andré gráfica', 'ticket antecipado de reembolso',
  ];
  for (const t of termosFornecedores) {
    if (txt.includes(t)) return `Fornecedor (${t})`;
  }

  const termosCorporativos = ['soluções', 'solucoes', 'distribuidora', 'gráfica', 'grafica', 'ltda', 'eireli'];
  for (const c of termosCorporativos) {
    if (nome.includes(c)) return `Fornecedor Corporativo (${c})`;
  }

  return null;
}

let tabelaMapaLidGarantida = false;

async function garantirTabelaMapaLid() {
  if (tabelaMapaLidGarantida || !db?.pool) return false;
  try {
    await db.pool.query(
      `CREATE TABLE IF NOT EXISTS lid_telefone_map (
         lid VARCHAR(64) PRIMARY KEY,
         telefone VARCHAR(32) NOT NULL,
         nome VARCHAR(120),
         atualizado_em TIMESTAMP DEFAULT NOW()
       );`
    );
    tabelaMapaLidGarantida = true;
    return true;
  } catch {
    return false;
  }
}

function normalizarChaveLid(lidOrStr = '') {
  const s = String(lidOrStr || '').trim();
  if (!s) return '';
  if (/^lid:/i.test(s) || /@lid/i.test(s)) {
    const dig = s.replace(/^lid:/i, '').split('@')[0].replace(/\D/g, '');
    return dig ? `lid:${dig}` : '';
  }
  return '';
}

function normalizarTelefoneBrDigits(raw = '', lojaNum = '') {
  const s = String(raw || '').trim();
  if (!s || /^lid:|@lid|@g\.us/i.test(s)) return null;
  let dig = s.replace(/@s\.whatsapp\.net|@c\.us/gi, '').replace(/\D/g, '');
  if ((dig.length === 10 || dig.length === 11) && !dig.startsWith('55')) {
    dig = `55${dig}`;
  }
  if (dig.length < 12 || dig.length > 13) return null;
  if (lojaNum && dig === String(lojaNum).replace(/\D/g, '')) return null;
  return dig;
}

async function salvarMapaLidPersistente(lidKeyRaw, telefoneReal, nome = '') {
  const lidKey = normalizarChaveLid(lidKeyRaw);
  const telLimpo = normalizarTelefoneBrDigits(telefoneReal);
  if (!lidKey || !telLimpo) return;

  await redisService.salvarMapeamentoLid(lidKey, telLimpo).catch(() => {});
  if (db?.pool) {
    await garantirTabelaMapaLid();
    await db.pool.query(
      `INSERT INTO lid_telefone_map (lid, telefone, nome, atualizado_em)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (lid) DO UPDATE SET
         telefone = EXCLUDED.telefone,
         nome = COALESCE(NULLIF(EXCLUDED.nome, ''), lid_telefone_map.nome),
         atualizado_em = NOW();`,
      [lidKey, telLimpo, nome ? String(nome).slice(0, 120) : null]
    ).catch(() => {});
  }
}

async function buscarTelefoneLidPersistente(lidKeyRaw) {
  const lidKey = normalizarChaveLid(lidKeyRaw);
  if (!lidKey) return null;

  const emRedis = await redisService.obterTelefonePorLid(lidKey).catch(() => null);
  if (emRedis) return emRedis;

  if (db?.pool) {
    try {
      await garantirTabelaMapaLid();
      const r = await db.pool.query(
        'SELECT telefone FROM lid_telefone_map WHERE lid = $1 LIMIT 1',
        [lidKey]
      );
      const tel = r?.rows?.[0]?.telefone || null;
      if (tel) {
        await redisService.salvarMapeamentoLid(lidKey, tel).catch(() => {});
        return tel;
      }
    } catch (_) {}
  }
  return null;
}

function extrairTelefonesDeHistorico(historico = [], lojaNum = '') {
  const encontrados = new Set();
  for (const h of historico || []) {
    const txt = String(h?.content || '');
    const matches = txt.match(/(?:\+?55\s*)?(?:\(?\d{2}\)?\s*)?9\d{4}[-\s]?\d{4}/g) || [];
    for (const m of matches) {
      let dig = m.replace(/\D/g, '');
      if (dig.length === 11 && !dig.startsWith('55')) dig = `55${dig}`;
      if (dig.length === 13 && (!lojaNum || dig !== lojaNum)) encontrados.add(dig);
    }
  }
  return Array.from(encontrados);
}

async function resolverLidViaClientesEWapi(lidKeyRaw, nomeCliente = '', historico = []) {
  const lidKey = normalizarChaveLid(lidKeyRaw);
  if (!lidKey) return null;

  const emCache = await buscarTelefoneLidPersistente(lidKey);
  if (emCache) return emCache;

  if (!whatsappAdapter || typeof whatsappAdapter.verificarTelefoneWAPI !== 'function') return null;

  const lidTarget = `${lidKey.replace(/^lid:/, '')}@lid`;
  const candidatosSet = new Set(extrairTelefonesDeHistorico(historico));

  if (db?.pool) {
    const tokensNome = String(nomeCliente || '')
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-zA-Z0-9\s]/g, ' ')
      .trim()
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !/^(cliente|whatsapp|teste|balcao)$/i.test(w));

    if (tokensNome.length > 0) {
      try {
        const resNome = await db.pool.query(
          `SELECT telefone FROM clientes
           WHERE telefone ~ '^[0-9]{10,13}$'
             AND LOWER(nome) LIKE $1
           ORDER BY ultima_compra DESC NULLS LAST
           LIMIT 12`,
          [`%${tokensNome[0].toLowerCase()}%`]
        );
        for (const r of resNome?.rows || []) {
          const d = normalizarTelefoneBrDigits(r.telefone);
          if (d) candidatosSet.add(d);
        }
      } catch (_) {}
    }

    try {
      const resRecentes = await db.pool.query(
        `SELECT telefone FROM clientes
         WHERE telefone ~ '^[0-9]{10,13}$'
         ORDER BY ultima_compra DESC NULLS LAST
         LIMIT 15`
      );
      for (const r of resRecentes?.rows || []) {
        const d = normalizarTelefoneBrDigits(r.telefone);
        if (d) candidatosSet.add(d);
      }
    } catch (_) {}
  }

  const candidatos = Array.from(candidatosSet).slice(0, 20);
  for (let i = 0; i < candidatos.length; i += 5) {
    const lote = candidatos.slice(i, i + 5);
    const resultados = await Promise.all(
      lote.map((tel) => whatsappAdapter.verificarTelefoneWAPI(tel).catch(() => null))
    );
    for (const r of resultados) {
      if (r?.exists && r?.lid && r?.phoneNumber) {
        const lidRet = normalizarChaveLid(r.lid);
        if (lidRet) {
          await salvarMapaLidPersistente(lidRet, r.phoneNumber, lidRet === lidKey ? nomeCliente : '');
        }
        if (r.lid.toLowerCase() === lidTarget.toLowerCase() || lidRet === lidKey) {
          return r.phoneNumber;
        }
      }
    }
  }
  return null;
}

async function garantirTelefoneRealCliente(telAtual, nomeCliente = '', historico = [], normalizado = null) {
  const lojaNum = String(normalizado?.lojaNum || '').replace(/\D/g, '');
  const direto = normalizarTelefoneBrDigits(telAtual, lojaNum);
  if (direto) return direto;

  const fromNorm = normalizarTelefoneBrDigits(normalizado?.senderPhone, lojaNum);
  if (fromNorm) {
    const lidNorm = normalizarChaveLid(normalizado?.senderLid || normalizado?.sessionKey || telAtual);
    if (lidNorm) await salvarMapaLidPersistente(lidNorm, fromNorm, nomeCliente);
    return fromNorm;
  }

  const lidKey = normalizarChaveLid(telAtual || normalizado?.senderLid || normalizado?.sessionKey);
  if (lidKey) {
    const mapeado = await buscarTelefoneLidPersistente(lidKey);
    if (mapeado) return mapeado;

    const resolvido = await resolverLidViaClientesEWapi(lidKey, nomeCliente, historico).catch(() => null);
    if (resolvido) return resolvido;
  }

  return telAtual || '';
}

async function sincronizarMapaLidsEmSegundoPlano() {
  if (!db?.pool || !whatsappAdapter || typeof whatsappAdapter.verificarTelefoneWAPI !== 'function') return;
  try {
    await garantirTabelaMapaLid();
    const resMapeados = await db.pool.query('SELECT telefone FROM lid_telefone_map').catch(() => ({ rows: [] }));
    const jaMapeados = new Set((resMapeados?.rows || []).map((r) => String(r.telefone || '').replace(/\D/g, '')));

    const telefonesParaChecar = [];
    const seen = new Set();
    const addTel = (raw) => {
      const d = normalizarTelefoneBrDigits(raw);
      if (d && !jaMapeados.has(d) && !seen.has(d)) {
        seen.add(d);
        telefonesParaChecar.push(d);
      }
    };

    const resCli = await db.pool.query(
      `SELECT telefone FROM clientes
       WHERE telefone ~ '^[0-9]{10,13}$'
       ORDER BY ultima_compra DESC NULLS LAST
       LIMIT 600`
    ).catch(() => ({ rows: [] }));
    for (const r of resCli?.rows || []) addTel(r.telefone);

    if (typeof whatsappAdapter.listarContatosWAPI === 'function') {
      for (let p = 1; p <= 4; p++) {
        const { contacts, totalPages } = await whatsappAdapter.listarContatosWAPI(p, 500);
        for (const c of contacts) {
          if (c?.id && !String(c.id).includes('@lid') && !String(c.id).includes('@g.us')) {
            addTel(c.id);
          }
        }
        if (p >= totalPages || telefonesParaChecar.length >= 1200) break;
      }
    }

    let novatos = 0;
    for (let i = 0; i < telefonesParaChecar.length; i += 4) {
      const lote = telefonesParaChecar.slice(i, i + 4);
      const res = await Promise.all(
        lote.map((t) => whatsappAdapter.verificarTelefoneWAPI(t).catch(() => null))
      );
      for (const r of res) {
        if (r?.exists && r?.lid && r?.phoneNumber) {
          await salvarMapaLidPersistente(r.lid, r.phoneNumber);
          novatos++;
        }
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    if (novatos > 0) {
      console.log(`[LID Indexer] ✅ ${novatos} mapeamentos @lid -> telefone indexados em segundo plano.`);
    }
  } catch (err) {
    console.warn('[LID Indexer] Aviso na sincronização em segundo plano:', err.message);
  }
}

async function resolverIdentificadorUnificado(normalizado, body = {}) {
  const sessionKey = normalizado?.sessionKey || '';
  const replyTarget = normalizado?.replyTarget || '';
  const lojaNum = String(normalizado?.lojaNum || '').replace(/\D/g, '');

  const rawSenderId = String(body.sender?.id || '').trim();
  const candidatosTel = [
    normalizado?.senderPhone,
    body.senderPhone,
    body.sender?.phone,
    !/@lid/i.test(rawSenderId) ? rawSenderId : '',
    body.sender?.pn,
    body.sender?.senderPn,
    body.chat?.phone,
    body.chat?.pn,
    body.phone,
  ];

  let telCandidato = null;
  for (const cand of candidatosTel) {
    const dig = normalizarTelefoneBrDigits(cand, normalizado?.fromMe ? lojaNum : '');
    if (dig) {
      telCandidato = dig;
      break;
    }
  }

  const lidCandidatoRaw = String(
    normalizado?.senderLid ||
    body.sender?.senderLid ||
    body.senderLid ||
    (/^\d+@lid$/i.test(rawSenderId) ? rawSenderId : '') ||
    (sessionKey.startsWith('lid:') ? sessionKey : '')
  );
  const lidKey = normalizarChaveLid(lidCandidatoRaw) || null;

  if (lidKey && telCandidato) {
    await salvarMapaLidPersistente(lidKey, telCandidato, normalizado?.pushName || '');
  }

  if (sessionKey.startsWith('lid:')) {
    const telMapeado = await buscarTelefoneLidPersistente(sessionKey);
    if (telMapeado) {
      return {
        chaveCanonica: telMapeado,
        destinoEnvio: replyTarget,
        telefoneReal: telMapeado,
        lidOriginal: sessionKey,
      };
    }
  }

  const chaveCanonica = sessionKey || telCandidato || '';
  const telefoneReal =
    !chaveCanonica.startsWith('lid:') && chaveCanonica.length >= 10 && chaveCanonica.length <= 13
      ? chaveCanonica
      : telCandidato;

  return {
    chaveCanonica,
    destinoEnvio: replyTarget || (telefoneReal ? `${telefoneReal}@s.whatsapp.net` : ''),
    telefoneReal,
    lidOriginal: sessionKey.startsWith('lid:') ? sessionKey : lidKey,
  };
}

function gerarHashTextoBot(texto = '') {
  return crypto.createHash('sha1').update(String(texto || '').trim()).digest('hex');
}

function registrarEnvioBot(chaveCanonica, texto, messageId = null) {
  if (texto) {
    const assinatura = `${chaveCanonica}:${gerarHashTextoBot(texto)}`;
    mensagensEnviadasPeloBot.add(assinatura);
    setTimeout(() => mensagensEnviadasPeloBot.delete(assinatura), 90 * 1000).unref();
  }
  if (messageId) {
    const idKey = `id:${messageId}`;
    mensagensEnviadasPeloBot.add(idKey);
    setTimeout(() => mensagensEnviadasPeloBot.delete(idKey), 90 * 1000).unref();
  }
}

function foiEnviadoPeloBot(chaveCanonica, texto, messageId = null, isEdited = false) {
  if (!isEdited && messageId && mensagensEnviadasPeloBot.has(`id:${messageId}`)) return true;
  if (texto) {
    const assinatura = `${chaveCanonica}:${gerarHashTextoBot(texto)}`;
    if (mensagensEnviadasPeloBot.has(assinatura)) return true;
  }
  return false;
}

async function enviarMensagemWhatsApp(destino, texto, tipoBotoes = null) {
  if (!destino || !texto) return null;

  if (tipoBotoes && whatsappAdapter && typeof whatsappAdapter.enviarBotoesUniversal === 'function') {
    const botoes =
      tipoBotoes === 'PAGAMENTO'
        ? [
            { id: 'pgto_pix', label: 'Pix' },
            { id: 'pgto_cartao', label: 'Cartão na Entrega' },
            { id: 'pgto_dinheiro', label: 'Dinheiro' },
          ]
        : [
            { id: 'conf_sim', label: 'Confirmar Pedido' },
            { id: 'conf_mais', label: 'Adicionar Mais' },
            { id: 'conf_balcao', label: 'Falar com Balcão' },
          ];
    return whatsappAdapter.enviarBotoesUniversal(destino, texto, botoes);
  }

  if (whatsappAdapter && typeof whatsappAdapter.enviarTextoUniversal === 'function') {
    return whatsappAdapter.enviarTextoUniversal(destino, texto);
  }

  return null;
}

async function enviarERegistrarBot(chaveCanonica, destinoEnvio, texto, tipoBotoes = null) {
  if (!destinoEnvio || !texto) return null;
  registrarEnvioBot(chaveCanonica, texto);
  const envioRes = await enviarMensagemWhatsApp(destinoEnvio, texto, tipoBotoes);
  const sentMsgId = envioRes?.messageId || envioRes?.key?.id || envioRes?.id || envioRes?.data?.messageId || null;
  if (sentMsgId) {
    registrarEnvioBot(chaveCanonica, null, sentMsgId);
  }
  return envioRes;
}

async function reagirMensagemSeguro(destinoEnvio, messageId, emoji = '🖨️') {
  if (!destinoEnvio || !messageId) return;
  if (whatsappAdapter && typeof whatsappAdapter.enviarReacaoUniversal === 'function') {
    await whatsappAdapter.enviarReacaoUniversal(destinoEnvio, messageId, emoji).catch(() => {});
  }
}

async function transcreverAudioSeguro(base64Audio, telefone, isFromMe = false) {
  const prefixo = isFromMe ? '[Áudio do balcão]' : '[Áudio do cliente]';
  if (!base64Audio || !geminiService || typeof geminiService.processarAudioComGemini !== 'function') {
    return isFromMe ? `${prefixo}: (áudio recebido)` : '';
  }

  const chaves = [
    process.env.GEMINI_API_KEY,
    process.env.GEMINI_API_KEY_FALLBACK,
    process.env.GOOGLE_API_KEY,
  ].filter((k) => Boolean(k && String(k).trim()));

  for (const apiKey of chaves) {
    try {
      const analise = await geminiService.processarAudioComGemini(base64Audio, telefone, apiKey);
      const transcricao = analise?.transcricao_literal || '';
      if (transcricao) {
        const obs = analise?.observacoes ? ` (Obs áudio: ${analise.observacoes})` : '';
        return `${prefixo}: ${transcricao}${obs}`;
      }
    } catch (err) {
      console.warn('[app] Falha ao transcrever áudio com Gemini:', err.message);
    }
  }

  return isFromMe
    ? `${prefixo}: (não foi possível transcrever automaticamente)`
    : '[Áudio do cliente recebido, mas não foi possível transcrever automaticamente]';
}

async function extrairTextoMidiaInbound(normalizado, chaveCanonica, telefoneReal) {
  const partes = [];
  const textoBase = String(normalizado?.text || '').trim();
  if (textoBase) partes.push(textoBase);

  if (normalizado?.isAudio && normalizado?.base64Audio) {
    const transcricao = await transcreverAudioSeguro(
      normalizado.base64Audio,
      telefoneReal || chaveCanonica,
      Boolean(normalizado.fromMe)
    );
    if (transcricao) partes.push(transcricao);
  }

  if (normalizado?.isImage && !normalizado?.fromMe) {
    try {
      let listaOcr = null;
      if (typeof extrairListaComprasClienteVision === 'function' && normalizado.base64Image) {
        listaOcr = await extrairListaComprasClienteVision(normalizado.base64Image);
      } else if (geminiService && typeof geminiService.lerListaComprasImagem === 'function') {
        const urlImg = normalizado.imageUrl || (normalizado.base64Image ? `data:image/jpeg;base64,${normalizado.base64Image}` : null);
        if (urlImg) {
          listaOcr = await geminiService.lerListaComprasImagem(urlImg);
        }
      }
      if (listaOcr) {
        partes.push(`[Foto de lista de compras enviada pelo cliente]:\n${listaOcr}`);
      }
    } catch (errOcr) {
      console.warn('[app] Falha ao processar OCR de lista de compras:', errOcr.message);
    }
  }

  return partes.join('\n').trim();
}

let colunaEnderecoClientesGarantida = false;

async function garantirColunaEnderecoClientes() {
  if (colunaEnderecoClientesGarantida || !db?.pool) return false;
  try {
    await db.pool.query('ALTER TABLE clientes ADD COLUMN IF NOT EXISTS endereco_padrao TEXT;');
    colunaEnderecoClientesGarantida = true;
    return true;
  } catch {
    return false;
  }
}

function limparDecoracaoEnderecoMemoria(enderecoStr = '') {
  return String(enderecoStr || '')
    .replace(/^\[CONFIRMAR\s+END\.?\]\s*/i, '')
    .replace(/\s*_\(endere[çc]o salvo[^)]*\)_\s*$/i, '')
    .trim();
}

function ehEnderecoDomiciliarReal(enderecoStr = '') {
  const limpo = limparDecoracaoEnderecoMemoria(enderecoStr);
  if (!limpo || limpo === 'A confirmar' || /Verificar conversa/i.test(limpo)) return false;
  if (typeof validarEnderecoEntrega === 'function') {
    const v = validarEnderecoEntrega(limpo, false);
    return Boolean(v && v.valido && v.tipo === 'ENTREGA_DOMICILIO');
  }
  return limpo.length >= 10 && !/balc[aã]o|retira/i.test(limpo);
}

async function salvarEnderecoContatoPersistente(chaves = [], enderecoBruto = '', nomeCliente = '') {
  const endLimpo = limparDecoracaoEnderecoMemoria(enderecoBruto);
  if (!ehEnderecoDomiciliarReal(endLimpo)) return false;

  const listaChaves = Array.from(new Set((Array.isArray(chaves) ? chaves : [chaves]).filter(Boolean)));
  if (typeof redisService.salvarEnderecoCliente === 'function') {
    await redisService.salvarEnderecoCliente(listaChaves, endLimpo).catch(() => {});
  }

  if (db?.pool) {
    await garantirColunaEnderecoClientes();
    const tels = listaChaves
      .map((c) => normalizarTelefoneBrDigits(c))
      .filter((v, i, a) => Boolean(v && a.indexOf(v) === i));

    for (const tel of tels) {
      await db.pool.query(
        `INSERT INTO clientes (telefone, nome, endereco_padrao, ultima_compra, opt_out)
         VALUES ($1, $2, $3, NOW(), false)
         ON CONFLICT (telefone) DO UPDATE SET
           endereco_padrao = EXCLUDED.endereco_padrao,
           nome = COALESCE(NULLIF(EXCLUDED.nome, ''), clientes.nome);`,
        [tel, nomeCliente && !/^Cliente/i.test(nomeCliente) ? nomeCliente : null, endLimpo]
      ).catch(() => {});
    }
  }
  return true;
}

async function obterEnderecoContatoPersistente(chaves = []) {
  const listaChaves = Array.from(new Set((Array.isArray(chaves) ? chaves : [chaves]).filter(Boolean)));
  if (!listaChaves.length) return null;

  if (typeof redisService.obterEnderecoCliente === 'function') {
    const emRedis = await redisService.obterEnderecoCliente(listaChaves).catch(() => null);
    if (emRedis) return limparDecoracaoEnderecoMemoria(emRedis);
  }

  if (db?.pool) {
    try {
      await garantirColunaEnderecoClientes();
      const cands = typeof redisService.expandirChavesGreeting === 'function'
        ? redisService.expandirChavesGreeting(listaChaves).filter((k) => !k.startsWith('lid:'))
        : listaChaves.map((c) => String(c).replace(/\D/g, '')).filter(Boolean);

      if (cands.length > 0) {
        const r = await db.pool.query(
          `SELECT endereco_padrao FROM clientes
           WHERE telefone = ANY($1::text[])
             AND COALESCE(endereco_padrao, '') <> ''
           LIMIT 1;`,
          [cands]
        );
        const endDb = r?.rows?.[0]?.endereco_padrao;
        if (endDb && String(endDb).trim()) {
          const limpo = limparDecoracaoEnderecoMemoria(endDb);
          if (typeof redisService.salvarEnderecoCliente === 'function') {
            await redisService.salvarEnderecoCliente(listaChaves, limpo).catch(() => {});
          }
          return limpo;
        }
      }
    } catch (_) {}
  }
  return null;
}

async function buscarAliasesBidirecionaisLid(chaves = []) {
  if (!db?.pool || typeof db.pool.query !== 'function') return [];
  const entrada = Array.from(new Set((Array.isArray(chaves) ? chaves : [chaves]).filter(Boolean)));
  const lids = entrada.map((c) => normalizarChaveLid(c)).filter(Boolean);
  const tels = entrada
    .map((c) => normalizarTelefoneBrDigits(c))
    .filter(Boolean);
  if (!lids.length && !tels.length) return [];

  try {
    await garantirTabelaMapaLid();
    const r = await db.pool.query(
      `SELECT lid, telefone FROM lid_telefone_map
       WHERE ($1::text[] <> '{}' AND lid = ANY($1::text[]))
          OR ($2::text[] <> '{}' AND telefone = ANY($2::text[]))
       LIMIT 10;`,
      [lids, tels]
    );
    const extras = [];
    for (const row of r?.rows || []) {
      if (row?.lid) extras.push(String(row.lid));
      if (row?.telefone) extras.push(String(row.telefone));
    }
    return extras;
  } catch {
    return [];
  }
}

function obterInicioJanelaPedidoBRT(agoraMs = Date.now()) {
  // Permite pedidos deixados após o fechamento do dia anterior (19:00 BRT)
  // sem misturar pedidos atendidos durante o expediente de ontem.
  const agora = new Date(agoraMs);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(agora);
  const y = Number(parts.find((p) => p.type === 'year')?.value);
  const m = Number(parts.find((p) => p.type === 'month')?.value);
  const d = Number(parts.find((p) => p.type === 'day')?.value);
  // 19:00 BRT (UTC-3) de ontem = 22:00 UTC de ontem
  return Date.UTC(y, m - 1, d - 1, 22, 0, 0, 0);
}

function filtrarHistoricoPedidoAtual(historico = [], ultimoPedidoImpressoEm = 0) {
  if (!Array.isArray(historico) || historico.length === 0) return [];
  const agora = Date.now();
  const JANELA_MAX_MS = 18 * 60 * 60 * 1000;
  const JANELA_EDICAO_POS_IMPRESSAO_MS = 10 * 60 * 1000; // 10 min p/ correções rápidas
  const inicioJanelaBRT = obterInicioJanelaPedidoBRT(agora);

  // 1. Mantém mensagens de hoje (BRT) e encomendas deixadas após o fechamento de ontem (19h BRT),
  // descartando pedidos antigos (> 18h ou do expediente anterior)
  let recentes = historico.filter((t) => {
    const ts = Number(t?.timestamp || 0);
    if (!ts) return true;
    if (agora - ts > JANELA_MAX_MS) return false;
    return ts >= inicioJanelaBRT;
  });

  // 2. Se já houve pedido impresso há mais de 10 minutos e o cliente voltou a conversar, isola apenas a conversa nova
  const tsImp = Number(ultimoPedidoImpressoEm || 0);
  if (tsImp > 0 && (agora - tsImp > JANELA_EDICAO_POS_IMPRESSAO_MS)) {
    const posImpressao = recentes.filter((t) => Number(t?.timestamp || 0) > tsImp);
    if (posImpressao.length > 0) {
      recentes = posImpressao;
    } else {
      return [];
    }
  }

  return recentes;
}

async function buscarHistoricoParaEscutadora(chaveAlvo, chaveLidFallback = null) {
  const chavesBusca = [chaveAlvo, chaveLidFallback].filter((v, i, arr) => Boolean(v && arr.indexOf(v) === i));
  let historico = [];
  let ultimoPedidoImpressoEm = 0;

  for (const chave of chavesBusca) {
    const sess = await redisService.obterSessao(chave);
    if (Number(sess?.ultimoPedidoImpressoEm || 0) > ultimoPedidoImpressoEm) {
      ultimoPedidoImpressoEm = Number(sess.ultimoPedidoImpressoEm);
    }
    if (typeof redisService.obterHistoricoSilencioso === 'function') {
      const h = await redisService.obterHistoricoSilencioso(chave);
      if (Array.isArray(h) && h.length > 0) historico.push(...h);
    }
  }
  if (historico.length > 1) {
    historico.sort((a, b) => Number(a.timestamp || 0) - Number(b.timestamp || 0));
  }
  if (historico.length === 0) {
    for (const chave of chavesBusca) {
      const sessao = await redisService.obterSessao(chave);
      if (Array.isArray(sessao?.historico) && sessao.historico.length > 0) {
        historico = sessao.historico;
        break;
      }
    }
  }
  if ((!Array.isArray(historico) || historico.length === 0) && db?.pool) {
    try {
      const cleanDigits = String(chaveAlvo || '').replace(/\D/g, '');
      const res = await db.pool.query(
        `SELECT nome_cliente, mensagem_cliente, resposta_ia, criado_em
         FROM conversas
         WHERE (cliente_telefone = $1 OR cliente_telefone = $2 OR cliente_telefone = $3)
           AND criado_em >= NOW() - INTERVAL '18 hours'
           AND criado_em >= (((date_trunc('day', NOW() AT TIME ZONE 'America/Sao_Paulo') - INTERVAL '5 hours') AT TIME ZONE 'America/Sao_Paulo'))
         ORDER BY criado_em ASC
         LIMIT 20`,
        [String(chaveAlvo), cleanDigits || String(chaveAlvo), String(chaveLidFallback || chaveAlvo)]
      );
      if (Array.isArray(res.rows) && res.rows.length > 0) {
        historico = res.rows.map((r) => ({
          role: 'user',
          content: r.mensagem_cliente || '',
          nomeAutor: r.nome_cliente || 'Cliente',
          timestamp: new Date(r.criado_em).getTime(),
        })).filter((t) => t.content);
      }
    } catch (_) {}
  }
  return filtrarHistoricoPedidoAtual(Array.isArray(historico) ? historico : [], ultimoPedidoImpressoEm);
}

async function ehFigurinhaPedidoConfirmadoWebhook(normalizado) {
  if (!normalizado?.isSticker) return false;
  const sha = normalizado.stickerSha256;

  if (sha && typeof redisService.isHashFigurinhaConfirmacao === 'function') {
    const jaSalva = await redisService.isHashFigurinhaConfirmacao(sha);
    if (jaSalva) return true;
  }

  if (/pedido\s+confirmado|confirmar\s+pedido|coisas\s+da\s+ro[çc]a/i.test(String(normalizado.stickerAccessibilityLabel || ''))) {
    if (sha && typeof redisService.salvarHashFigurinhaConfirmacao === 'function') {
      await redisService.salvarHashFigurinhaConfirmacao(sha);
    }
    return true;
  }

  let b64 = normalizado.base64Sticker || null;
  if (!b64 && normalizado.stickerObj && whatsappAdapter && typeof whatsappAdapter.baixarMidiaWAPI === 'function') {
    b64 = await whatsappAdapter.baixarMidiaWAPI(normalizado.stickerObj, 'sticker');
  }
  if (!b64 || !geminiService || typeof geminiService.verificarFigurinhaPedidoConfirmado !== 'function') {
    return false;
  }

  const reconhecida = await geminiService.verificarFigurinhaPedidoConfirmado(
    b64,
    normalizado.stickerMimeType || 'image/webp'
  );
  if (reconhecida && sha && typeof redisService.salvarHashFigurinhaConfirmacao === 'function') {
    await redisService.salvarHashFigurinhaConfirmacao(sha);
  }
  return Boolean(reconhecida);
}

async function resolverAlvoComandoEscutadora(textoComando, chaveCanonica, telefoneReal, normalizado) {
  const partes = String(textoComando || '').trim().split(/\s+/);
  const possivelTel = partes[1] ? partes[1].replace(/\D/g, '') : '';

  if (possivelTel && possivelTel.length >= 8 && possivelTel.length <= 13) {
    const candidatos = possivelTel.length <= 11 && !possivelTel.startsWith('55')
      ? [`55${possivelTel}`, possivelTel]
      : [possivelTel];
    for (const cand of candidatos) {
      const hist = await buscarHistoricoParaEscutadora(cand);
      if (hist.length > 0) {
        return { chaveAlvo: cand, telAlvo: cand, argRestante: partes.slice(2).join(' ').trim() };
      }
    }
    return {
      chaveAlvo: candidatos[0],
      telAlvo: candidatos[0],
      argRestante: partes.slice(2).join(' ').trim(),
    };
  }

  return {
    chaveAlvo: chaveCanonica,
    telAlvo: telefoneReal || chaveCanonica,
    argRestante: partes.slice(1).join(' ').trim(),
  };
}

/**
 * Opção A: gera prévia limpa (`> *Resumo do Pedido*`) sem inventar preços e salva pendente no Redis.
 */
async function gerarESalvarPreviaResumo({ texto, destinoEnvio, normalizado, chaveCanonica, telefoneReal, reacao = '📋' }) {
  const { chaveAlvo, telAlvo } = await resolverAlvoComandoEscutadora(texto, chaveCanonica, telefoneReal, normalizado);
  const historico = await buscarHistoricoParaEscutadora(chaveAlvo, normalizado?.sessionKey);
  const sessao = await redisService.obterSessao(chaveAlvo) || (normalizado?.sessionKey ? await redisService.obterSessao(normalizado.sessionKey) : null);
  const nomeCliente = sessao?.clienteNome || normalizado?.pushName || 'Cliente WhatsApp';
  const telResolvido = await garantirTelefoneRealCliente(telAlvo, nomeCliente, historico, normalizado);

  if (!historico.length) {
    if (normalizado?.isChatPropriaLoja || isTelefoneAutorizadoFallback(telefoneReal || chaveCanonica)) {
      await enviarERegistrarBot(
        chaveCanonica,
        destinoEnvio,
        '⚠️ Ainda não há mensagens registradas pela Escutadora nesta conversa. Envie *#etiqueta [itens | entrega | pagamento]* para gerar a comanda.'
      );
    } else {
      await reagirMensagemSeguro(destinoEnvio, normalizado?.messageId, '❓');
    }
    return null;
  }

  const extraido = await extrairPedidoEstruturadoEscutadora(historico, {
    clienteNome: nomeCliente,
    clienteTelefone: telAlvo,
  });

  if (!extraido || !Array.isArray(extraido.itens) || extraido.itens.length === 0) {
    if (normalizado?.isChatPropriaLoja || isTelefoneAutorizadoFallback(telefoneReal || chaveCanonica)) {
      await enviarERegistrarBot(
        chaveCanonica,
        destinoEnvio,
        '⚠️ Não identifiquei itens fechados nessa conversa ainda. Use *#etiqueta [itens | entrega | pagamento]*.'
      );
    } else {
      await reagirMensagemSeguro(destinoEnvio, normalizado?.messageId, '❓');
    }
    return null;
  }

  const chavesContato = [chaveAlvo, telResolvido, telAlvo, normalizado?.sessionKey].filter(Boolean);
  let enderecoResumo = extraido.enderecoEntrega || 'A confirmar';
  let enderecoPendenteConfirmacao = false;

  if (enderecoResumo && enderecoResumo !== 'A confirmar') {
    if (ehEnderecoDomiciliarReal(enderecoResumo)) {
      await salvarEnderecoContatoPersistente(chavesContato, enderecoResumo, extraido.clienteNome || nomeCliente);
    }
  } else {
    const endSalvo = await obterEnderecoContatoPersistente(chavesContato);
    if (endSalvo) {
      enderecoResumo = endSalvo;
      enderecoPendenteConfirmacao = true;
    }
  }

  const dadosPrevia = {
    pedidoId: `RES-${Math.floor(1000 + Math.random() * 9000)}`,
    clienteNome: extraido.clienteNome || nomeCliente,
    clienteTelefone: telResolvido || telAlvo,
    enderecoEntrega: enderecoResumo,
    enderecoPendenteConfirmacao,
    formaPagamento: extraido.formaPagamento || 'A confirmar',
    observacoesGerais: extraido.observacoesGerais || '',
    itens: extraido.itens,
    criadoEm: Date.now(),
    historicoLen: historico.length,
  };

  if (typeof redisService.salvarPreviaResumoPendente === 'function') {
    await redisService.salvarPreviaResumoPendente(chaveAlvo, dadosPrevia);
  }

  const msgResumo = formatarResumoPedidoWhatsApp(dadosPrevia);
  await enviarERegistrarBot(chaveCanonica, destinoEnvio, msgResumo);
  await reagirMensagemSeguro(destinoEnvio, normalizado?.messageId, reacao);
  return { dadosPrevia, chaveAlvo, telAlvo: telResolvido || telAlvo };
}

async function executarComandoResumo(texto, destinoEnvio, normalizado, chaveCanonica, telefoneReal) {
  await gerarESalvarPreviaResumo({
    texto,
    destinoEnvio,
    normalizado,
    chaveCanonica,
    telefoneReal,
    reacao: '📋',
  });
  return true;
}

function agendarTimerImpressaoComPontinhos({
  chaveAlvo,
  telAlvo,
  destinoEnvio,
  normalizado,
  prefixoPedidoId = 'BAL',
  dadosPrevia,
}) {
  cancelarImpressaoAgendada(chaveAlvo, normalizado?.sessionKey);

  if (whatsappAdapter?.enviarPresencaUniversal) {
    whatsappAdapter.enviarPresencaUniversal(destinoEnvio, 'composing').catch(() => {});
  }

  const presenceInterval = setInterval(() => {
    if (whatsappAdapter?.enviarPresencaUniversal) {
      whatsappAdapter.enviarPresencaUniversal(destinoEnvio, 'composing').catch(() => {});
    }
  }, 3500);
  if (typeof presenceInterval.unref === 'function') presenceInterval.unref();

  const timeoutId = setTimeout(async () => {
    clearInterval(presenceInterval);
    timersImpressaoAgendada.delete(chaveAlvo);
    try {
      await executarImpressaoEscutadora({
        chaveAlvo,
        telAlvo,
        destinoEnvio,
        normalizado,
        prefixoPedidoId,
        pedidoExtraidoPronto: dadosPrevia,
        pularAutoResumo: true,
      });
    } catch (err) {
      console.error('[app] Erro ao executar impressao apos janela:', err.message);
      await reagirMensagemSeguro(destinoEnvio, normalizado?.messageId, '⚠️');
    }
  }, JANELA_IMPRESSAO_SEGURA_MS);
  if (typeof timeoutId.unref === 'function') timeoutId.unref();

  timersImpressaoAgendada.set(chaveAlvo, {
    timeoutId,
    presenceInterval,
    criadoEm: Date.now(),
  });
}

/**
 * Fluxo unificado (Figurinha "Pedido Confirmado" e 🖨️ / #imprimir sem texto):
 * 1) Sobe o Resumo imediatamente + reage ⏳ + mantém "digitando..." (pontinhos)
 * 2) Aguarda janela de 10s (se houver ✏️ ou ❌, corrige/cancela antes de gastar papel)
 * 3) Imprime automaticamente na Bematech ao fim dos 10s sem precisar de 2º comando.
 */
async function executarImpressaoComResumoEJanela({
  chaveAlvo,
  telAlvo,
  destinoEnvio,
  normalizado,
  prefixoPedidoId = 'BAL',
}) {
  cancelarImpressaoAgendada(chaveAlvo, normalizado?.sessionKey);
  await reagirMensagemSeguro(destinoEnvio, normalizado?.messageId, '⏳');
  if (whatsappAdapter?.enviarPresencaUniversal) {
    whatsappAdapter.enviarPresencaUniversal(destinoEnvio, 'composing').catch(() => {});
  }

  let dadosPrevia = await obterPreviaResumoPendenteUnificada(chaveAlvo, normalizado?.sessionKey);
  const historicoAtual = await buscarHistoricoParaEscutadora(chaveAlvo, normalizado?.sessionKey);
  const temNovosTurnos = Boolean(
    dadosPrevia &&
    historicoAtual.some((h) => {
      const c = String(h?.content || '').trim();
      return c && !c.startsWith('#') && !isGatilhoNaturalPuroSemItens(c) && Number(h.timestamp || 0) > Number(dadosPrevia.criadoEm || 0);
    })
  );

  if (!dadosPrevia || !Array.isArray(dadosPrevia.itens) || dadosPrevia.itens.length === 0 || temNovosTurnos) {
    const gerado = await gerarESalvarPreviaResumo({
      texto: '#resumo',
      destinoEnvio,
      normalizado,
      chaveCanonica: chaveAlvo,
      telefoneReal: telAlvo,
      reacao: '⏳',
    });
    if (!gerado) return true;
    dadosPrevia = gerado.dadosPrevia;
  } else {
    // Prévia já existia: sobe novamente se ainda não foi exibida nos últimos 30s
    if (Date.now() - Number(dadosPrevia.criadoEm || 0) > 30000) {
      const msgResumo = formatarResumoPedidoWhatsApp(dadosPrevia);
      await enviarERegistrarBot(chaveAlvo, destinoEnvio, msgResumo);
    }
  }

  agendarTimerImpressaoComPontinhos({
    chaveAlvo,
    telAlvo: dadosPrevia?.clienteTelefone || telAlvo,
    destinoEnvio,
    normalizado,
    prefixoPedidoId,
    dadosPrevia,
  });
  return true;
}

function isGatilhoNaturalPuroSemItens(texto = '') {
  const t = String(texto || '').trim();
  if (!t) return false;
  const semGatilho = t
    .replace(/^(?:[oó]timo,?\s*)?(?:pedido\s+(?:confirmado|anotado))/i, '')
    .replace(/(?:j[aá]\s+vou\s+separar(?:\s+por\s+aqui)?|no\s+balc[aã]o|enviado\s+para\s+o\s+balc[aã]o|obrigad[oa]|valeu)/gi, '')
    .replace(/[\s!.,:;?\-\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]+/gu, '')
    .trim();
  return semGatilho.length === 0;
}

async function obterPreviaResumoPendenteUnificada(chaveAlvo, sessionKey = '') {
  if (typeof redisService.obterPreviaResumoPendente !== 'function') return null;
  let previa = await redisService.obterPreviaResumoPendente(chaveAlvo).catch(() => null);
  if (!previa && sessionKey && sessionKey !== chaveAlvo) {
    previa = await redisService.obterPreviaResumoPendente(sessionKey).catch(() => null);
  }
  return previa || null;
}

async function executarComandoCorrigir(texto, destinoEnvio, normalizado, chaveCanonica, telefoneReal) {
  const instrucao = String(texto || '').replace(/^#corrigir\s*/i, '').trim();
  const sessao = await redisService.obterSessao(chaveCanonica).catch(() => null);
  const nomeBase = sessao?.clienteNome || normalizado?.pushName || 'Cliente Balcao';
  const chavesContato = [chaveCanonica, telefoneReal, normalizado?.sessionKey].filter(Boolean);

  if (!instrucao) {
    await reagirMensagemSeguro(destinoEnvio, normalizado?.messageId, '✏️');
    if (normalizado?.isChatPropriaLoja || isTelefoneAutorizadoFallback(telefoneReal || chaveCanonica)) {
      await enviarERegistrarBot(
        chaveCanonica,
        destinoEnvio,
        '✏️ *Como corrigir rápido:* digite *✏️* seguido da alteração.\nEx.: _✏️ tira o coxão mole_ | _✏️ pagamento pix_ | _✏️ endereço Rua X, 40_'
      );
    }
    return true;
  }

  const haviaJanelaAgendada = cancelarImpressaoAgendada(chaveCanonica, normalizado?.sessionKey);
  const previa = await obterPreviaResumoPendenteUnificada(chaveCanonica, normalizado?.sessionKey);
  if (previa && Array.isArray(previa.itens) && previa.itens.length > 0) {
    const corrigido = await aplicarCorrecaoPedidoEscutadora(previa, instrucao);
    if (!corrigido.itens || corrigido.itens.length === 0) {
      if (typeof redisService.limparPreviaResumoPendente === 'function') {
        await redisService.limparPreviaResumoPendente(chaveCanonica);
        if (normalizado?.sessionKey && normalizado.sessionKey !== chaveCanonica) {
          await redisService.limparPreviaResumoPendente(normalizado.sessionKey);
        }
      }
      await reagirMensagemSeguro(destinoEnvio, normalizado?.messageId, '❌');
      await enviarERegistrarBot(chaveCanonica, destinoEnvio, '❌ *Todos os itens foram removidos do resumo.*');
      return true;
    }

    const previaAtualizada = {
      ...previa,
      ...corrigido,
      criadoEm: Date.now(),
      editadoPorJussara: true,
    };
    if (typeof redisService.salvarPreviaResumoPendente === 'function') {
      await redisService.salvarPreviaResumoPendente(chaveCanonica, previaAtualizada);
    }
    const msgResumo = formatarResumoPedidoWhatsApp(previaAtualizada);
    await enviarERegistrarBot(chaveCanonica, destinoEnvio, msgResumo);
    await reagirMensagemSeguro(destinoEnvio, normalizado?.messageId, '✏️');
    if (haviaJanelaAgendada) {
      agendarTimerImpressaoComPontinhos({
        chaveAlvo: chaveCanonica,
        telAlvo: previaAtualizada.clienteTelefone || telefoneReal || chaveCanonica,
        destinoEnvio,
        normalizado,
        prefixoPedidoId: 'BAL',
        dadosPrevia: previaAtualizada,
      });
    }
    return true;
  }

  const ultimoImpresso = typeof redisService.obterUltimoPedidoImpressoCliente === 'function'
    ? await redisService.obterUltimoPedidoImpressoCliente(chavesContato).catch(() => null)
    : null;

  if (ultimoImpresso && Array.isArray(ultimoImpresso.itens) && ultimoImpresso.itens.length > 0) {
    const corrigido = await aplicarCorrecaoPedidoEscutadora(ultimoImpresso, instrucao);
    if (!corrigido.itens || corrigido.itens.length === 0) {
      return executarComandoCancelar('#cancelar', destinoEnvio, normalizado, chaveCanonica, telefoneReal);
    }

    await executarImpressaoEscutadora({
      chaveAlvo: chaveCanonica,
      telAlvo: telefoneReal || chaveCanonica,
      destinoEnvio,
      normalizado,
      prefixoPedidoId: 'BAL',
      pedidoExtraidoPronto: {
        ...corrigido,
        clienteNome: corrigido.clienteNome || ultimoImpresso.clienteNome || nomeBase,
        editadoPorJussara: true,
      },
      correcaoDePedidoId: ultimoImpresso.pedidoId,
    });

    const msgCorrigida = formatarResumoPedidoWhatsApp(corrigido, {
      impressoDireto: true,
      codigoExibicao: `${ultimoImpresso.pedidoId} CORRIGIDO`,
    });
    await enviarERegistrarBot(chaveCanonica, destinoEnvio, msgCorrigida);
    await reagirMensagemSeguro(destinoEnvio, normalizado?.messageId, '✏️');
    return true;
  }

  await reagirMensagemSeguro(destinoEnvio, normalizado?.messageId, '❓');
  return true;
}

async function executarComandoCancelar(texto, destinoEnvio, normalizado, chaveCanonica, telefoneReal) {
  const chavesContato = [chaveCanonica, telefoneReal, normalizado?.sessionKey].filter(Boolean);
  const cancelouJanelaAntesImprimir = cancelarImpressaoAgendada(chaveCanonica, normalizado?.sessionKey);

  if (typeof redisService.limparPreviaResumoPendente === 'function') {
    await redisService.limparPreviaResumoPendente(chaveCanonica).catch(() => {});
    if (normalizado?.sessionKey && normalizado.sessionKey !== chaveCanonica) {
      await redisService.limparPreviaResumoPendente(normalizado.sessionKey).catch(() => {});
    }
  }

  if (cancelouJanelaAntesImprimir) {
    await reagirMensagemSeguro(destinoEnvio, normalizado?.messageId, '❌');
    await enviarERegistrarBot(
      chaveCanonica,
      destinoEnvio,
      '❌ *Impressão cancelada antes de sair na impressora.*'
    );
    return true;
  }

  const ultimoImpresso = typeof redisService.obterUltimoPedidoImpressoCliente === 'function'
    ? await redisService.obterUltimoPedidoImpressoCliente(chavesContato).catch(() => null)
    : null;

  if (ultimoImpresso?.pedidoId) {
    if (supabaseService && typeof supabaseService.cancelarPedidoPorCodigo === 'function') {
      await supabaseService.cancelarPedidoPorCodigo({
        codigoPedido: ultimoImpresso.pedidoId,
        clienteTelefone: telefoneReal || chaveCanonica,
      }).catch(() => {});
    }
    if (impressaoTermicaService && typeof impressaoTermicaService.enfileirarCancelamentoPedido === 'function') {
      await impressaoTermicaService.enfileirarCancelamentoPedido({
        pedidoId: ultimoImpresso.pedidoId,
        clienteNome: ultimoImpresso.clienteNome || normalizado?.pushName || 'Cliente Balcao',
        clienteTelefone: ultimoImpresso.clienteTelefone || telefoneReal || chaveCanonica,
      }).catch((e) => console.error('[app] Erro ao enfileirar cancelamento:', e.message));
    }
    if (typeof redisService.limparUltimoPedidoImpressoCliente === 'function') {
      await redisService.limparUltimoPedidoImpressoCliente(chavesContato).catch(() => {});
    }
    await reagirMensagemSeguro(destinoEnvio, normalizado?.messageId, '❌');
    if (normalizado?.isChatPropriaLoja) {
      await enviarERegistrarBot(
        chaveCanonica,
        destinoEnvio,
        `❌ *Pedido #${ultimoImpresso.pedidoId} cancelado e aviso enviado para a impressora.*`
      );
    }
    return true;
  }

  await reagirMensagemSeguro(destinoEnvio, normalizado?.messageId, '❌');
  return true;
}

/**
 * Opção C (`#etiqueta [texto]` / `#imprimir [texto]`) ou Disparo Direto (`Pedido confirmado!` / `#imprimir` sem texto).
 */
async function executarImpressaoEscutadora({
  chaveAlvo,
  telAlvo,
  destinoEnvio,
  normalizado,
  payloadExplicito = '',
  prefixoPedidoId = 'BAL',
  pedidoExtraidoPronto = null,
  correcaoDePedidoId = null,
  pularAutoResumo = false,
}) {
  if (!impressaoTermicaService || typeof impressaoTermicaService.enfileirarImpressaoPedido !== 'function') {
    return false;
  }

  const sessao = await redisService.obterSessao(chaveAlvo) || (normalizado?.sessionKey ? await redisService.obterSessao(normalizado.sessionKey) : null);
  let previa = typeof redisService.obterPreviaResumoPendente === 'function'
    ? await redisService.obterPreviaResumoPendente(chaveAlvo)
    : null;
  if (!previa && normalizado?.sessionKey && normalizado.sessionKey !== chaveAlvo && typeof redisService.obterPreviaResumoPendente === 'function') {
    previa = await redisService.obterPreviaResumoPendente(normalizado.sessionKey);
  }
  const nomeBase = pedidoExtraidoPronto?.clienteNome || previa?.clienteNome || sessao?.clienteNome || normalizado?.pushName || 'Cliente Balcao';

  const historico = await buscarHistoricoParaEscutadora(chaveAlvo, normalizado?.sessionKey);
  const telefoneContatoResolvido = await garantirTelefoneRealCliente(
    previa?.clienteTelefone && !String(previa.clienteTelefone).startsWith('lid:') ? previa.clienteTelefone : telAlvo,
    nomeBase,
    historico,
    normalizado
  );

  let pedidoExtraido = pedidoExtraidoPronto;
  let usouPreviaSemAlteracoes = false;

  if (!pedidoExtraido && payloadExplicito) {
    // Opção C: prioridade absoluta ao texto explícito digitado/corrigido pela Jussara
    pedidoExtraido = await extrairPedidoEstruturadoEscutadora(payloadExplicito, {
      isEtiquetaExplicita: true,
      textoExplicito: payloadExplicito,
      clienteNome: nomeBase,
      clienteTelefone: telefoneContatoResolvido || telAlvo,
      enderecoEntrega: previa?.enderecoEntrega && previa.enderecoEntrega !== 'A confirmar' ? limparDecoracaoEnderecoMemoria(previa.enderecoEntrega) : '',
      formaPagamento: previa?.formaPagamento && previa.formaPagamento !== 'A confirmar' ? previa.formaPagamento : '',
    });
  } else if (!pedidoExtraido) {
    // Disparo direto: usa prévia pendente do #resumo se não houver alterações posteriores; senão re-extrai
    if (previa && Array.isArray(previa.itens) && previa.itens.length > 0) {
      const novosTurnos = historico.filter((h) => {
        const conteudo = String(h.content || '').trim();
        if (!conteudo || conteudo.startsWith('#')) return false;
        if (isGatilhoNaturalPuroSemItens(conteudo)) return false;
        return Number(h.timestamp || 0) > Number(previa.criadoEm || 0);
      });
      if (novosTurnos.length === 0) {
        pedidoExtraido = previa;
        usouPreviaSemAlteracoes = true;
      } else {
        pedidoExtraido = await extrairPedidoEstruturadoEscutadora(historico, {
          previaAnterior: previa,
          clienteNome: nomeBase,
          clienteTelefone: telefoneContatoResolvido || telAlvo,
        });
      }
    } else if (historico.length > 0) {
      pedidoExtraido = await extrairPedidoEstruturadoEscutadora(historico, {
        clienteNome: nomeBase,
        clienteTelefone: telefoneContatoResolvido || telAlvo,
      });
    }
  } else if (pedidoExtraidoPronto && prefixoPedidoId === 'CLI') {
    usouPreviaSemAlteracoes = true;
  }

  const chavesContato = [chaveAlvo, telefoneContatoResolvido, telAlvo, normalizado?.sessionKey].filter(Boolean);
  let enderecoExtraido = limparDecoracaoEnderecoMemoria(pedidoExtraido?.enderecoEntrega || '');
  let enderecoPendenteConfirmacao = Boolean(pedidoExtraido?.enderecoPendenteConfirmacao);

  // Se o cliente confirmou naturalmente o #resumo, o endereço sugerido passa a estar confirmado!
  if (prefixoPedidoId === 'CLI' && enderecoExtraido && enderecoExtraido !== 'A confirmar') {
    enderecoPendenteConfirmacao = false;
  }

  if (enderecoExtraido && enderecoExtraido !== 'A confirmar') {
    if (!enderecoPendenteConfirmacao && ehEnderecoDomiciliarReal(enderecoExtraido)) {
      await salvarEnderecoContatoPersistente(chavesContato, enderecoExtraido, pedidoExtraido?.clienteNome || nomeBase);
    }
  } else {
    const endSalvo = await obterEnderecoContatoPersistente(chavesContato);
    if (endSalvo) {
      enderecoExtraido = endSalvo;
      enderecoPendenteConfirmacao = true;
    }
  }

  const itensFinais = Array.isArray(pedidoExtraido?.itens) && pedidoExtraido.itens.length > 0
    ? pedidoExtraido.itens
    : [
        {
          descricao: payloadExplicito || 'PEDIDO CONFIRMADO NO ATENDIMENTO HUMANO',
          quantidade: '1',
          unidade: 'UN',
          preparo: 'Separar conforme combinado no WhatsApp',
        },
      ];

  const ultimoPedidoId = String(sessao?.ultimoPedidoId || '');
  const ultimoPedidoEm = Number(sessao?.ultimoPedidoImpressoEm || 0);
  if (!payloadExplicito && prefixoPedidoId === 'BAL' && ultimoPedidoEm > 0 && (Date.now() - ultimoPedidoEm) < 15 * 60 * 1000 && ultimoPedidoId.startsWith('CLI-')) {
    const turnosNovosPosImpressao = historico.filter((h) => {
      const conteudo = String(h?.content || '').trim();
      if (!conteudo || conteudo.startsWith('#') || isGatilhoNaturalPuroSemItens(conteudo)) return false;
      return h.role !== 'attendant' && Number(h.timestamp || 0) > ultimoPedidoEm;
    });
    if (turnosNovosPosImpressao.length === 0) {
      console.log(`[Escutadora] Impressao duplicada evitada (#${ultimoPedidoId} recente ja impresso para ${chaveAlvo}).`);
      return true;
    }
  }

  const pedidoId = `${prefixoPedidoId}-${Math.floor(1000 + Math.random() * 9000)}`;
  const enderecoEtiqueta = enderecoExtraido && enderecoExtraido !== 'A confirmar'
    ? enderecoExtraido
    : 'Entrega / Balcao (Verificar conversa)';

  const pedidoParaImpressao = {
    pedidoId,
    correcaoDePedidoId: correcaoDePedidoId || undefined,
    clienteNome: pedidoExtraido?.clienteNome || nomeBase,
    clienteTelefone: telefoneContatoResolvido || telAlvo,
    enderecoEntrega: enderecoEtiqueta,
    formaPagamento: pedidoExtraido?.formaPagamento && pedidoExtraido.formaPagamento !== 'A confirmar'
      ? pedidoExtraido.formaPagamento
      : 'Confirmado no Balcao',
    observacoesGerais: pedidoExtraido?.observacoesGerais || '',
    itens: itensFinais,
  };

  await impressaoTermicaService.enfileirarImpressaoPedido(pedidoParaImpressao);

  if (typeof redisService.limparPreviaResumoPendente === 'function') {
    await redisService.limparPreviaResumoPendente(chaveAlvo);
    if (normalizado?.sessionKey && normalizado.sessionKey !== chaveAlvo) {
      await redisService.limparPreviaResumoPendente(normalizado.sessionKey);
    }
  }
  if (typeof redisService.marcarPedidoImpressoNaSessao === 'function') {
    await redisService.marcarPedidoImpressoNaSessao(chavesContato, pedidoId, Date.now()).catch(() => {});
  }
  if (!/^TESTE-/i.test(pedidoId) && typeof redisService.salvarUltimoPedidoImpressoCliente === 'function') {
    await redisService.salvarUltimoPedidoImpressoCliente(chavesContato, {
      ...pedidoParaImpressao,
      enderecoEntrega: enderecoExtraido && enderecoExtraido !== 'A confirmar' ? enderecoExtraido : pedidoParaImpressao.enderecoEntrega,
      enderecoPendenteConfirmacao,
      impressoEm: Date.now(),
    }, 1800).catch(() => {});
  }

  // Persiste o pedido real na tabela `pedidos` para o fechamento das 19h30 e histórico gerencial
  if (!/^TESTE-/i.test(pedidoId) && supabaseService) {
    const isPesavel = typeof impressaoTermicaService.isItemPesavelKg === 'function'
      ? (it) => impressaoTermicaService.isItemPesavelKg(it)
      : () => true;
    const itensAcougue = itensFinais.filter((it) => isPesavel(it));
    const itensMercearia = itensFinais.filter((it) => !isPesavel(it));
    const valorInformado = itensFinais.reduce((acc, it) => acc + (Number(it.precoInformado) || 0), 0);
    if (correcaoDePedidoId && typeof supabaseService.atualizarPedidoPorCodigo === 'function') {
      supabaseService.atualizarPedidoPorCodigo({
        codigoPedido: correcaoDePedidoId,
        clienteTelefone: telefoneContatoResolvido || telAlvo,
        itensAcougue,
        itensMercearia,
        formaPagamento: pedidoParaImpressao.formaPagamento,
        valorEstimado: valorInformado > 0 ? valorInformado : null,
        respostaIA: `[COMANDA #${pedidoId}] (CORRECAO #${correcaoDePedidoId}) ${enderecoEtiqueta}`,
      }).catch(() => {});
    } else if (typeof supabaseService.registrarPedido === 'function') {
      supabaseService.registrarPedido({
        clienteTelefone: telefoneContatoResolvido || telAlvo,
        itensAcougue,
        itensMercearia,
        formaPagamento: pedidoParaImpressao.formaPagamento,
        valorEstimado: valorInformado > 0 ? valorInformado : null,
        respostaIA: `[COMANDA #${pedidoId}] ${enderecoEtiqueta}`,
      }).catch(() => {});
    }
  }

  if (typeof redisService.salvarPedidoAguardandoPesagem === 'function') {
    await redisService.salvarPedidoAguardandoPesagem(pedidoId, {
      codigoPedido: pedidoId,
      clienteNome: pedidoParaImpressao.clienteNome,
      clienteTelefone: destinoEnvio || telAlvo,
      formaPagamento: pedidoParaImpressao.formaPagamento,
      itens: itensFinais,
    }).catch(() => {});
  }

  await reagirMensagemSeguro(destinoEnvio, normalizado?.messageId, '🖨️');

  if (normalizado?.isChatPropriaLoja) {
    await enviarERegistrarBot(
      chaveAlvo,
      destinoEnvio,
      `🖨️ *Comanda #${pedidoId} enviada para a impressora do Caixa 1!* (${itensFinais.length} ${itensFinais.length === 1 ? 'item' : 'itens'})`
    );
  } else if (
    !pularAutoResumo &&
    normalizado?.fromMe &&
    !payloadExplicito &&
    !pedidoExtraidoPronto?.editadoPorJussara &&
    !usouPreviaSemAlteracoes
  ) {
    // Auto-Resumo: quando Jussara imprime direto (ex: figurinha "Pedido Confirmado") sem ter pedido #resumo antes
    const msgAutoResumo = formatarResumoPedidoWhatsApp(
      {
        ...pedidoParaImpressao,
        enderecoEntrega: enderecoExtraido && enderecoExtraido !== 'A confirmar' ? enderecoExtraido : 'A confirmar',
        enderecoPendenteConfirmacao,
      },
      { impressoDireto: true, codigoExibicao: pedidoId }
    );
    await enviarERegistrarBot(chaveAlvo, destinoEnvio, msgAutoResumo);
  }

  console.log(`[app] ✅ Comanda ${pedidoId} enfileirada (${itensFinais.length} itens) para ${chaveAlvo}.`);
  return true;
}

async function jaCumprimentouHojeNoBanco(chaves = []) {
  if (!db?.pool || typeof db.pool.query !== 'function') return false;
  const lista =
    typeof redisService.expandirChavesGreeting === 'function'
      ? redisService.expandirChavesGreeting(chaves)
      : Array.from(new Set((Array.isArray(chaves) ? chaves : [chaves]).filter(Boolean).map((c) => String(c).trim())));
  if (lista.length === 0) return false;
  try {
    const r = await db.pool.query(
      `SELECT 1 FROM conversas
       WHERE cliente_telefone = ANY($1::text[])
         AND (criado_em AT TIME ZONE 'America/Sao_Paulo')::date = (NOW() AT TIME ZONE 'America/Sao_Paulo')::date
         AND COALESCE(resposta_ia, '') <> ''
         AND resposta_ia NOT LIKE '[ESCUTADORA%'
       LIMIT 1;`,
      [lista]
    );
    return Boolean(r?.rows && r.rows.length > 0);
  } catch (err) {
    console.warn('[app] Aviso ao checar greeting no banco:', err.message);
    return false;
  }
}

/**
 * Executa o turno consolidado (APENAS 1º cumprimento + logo por dia BRT; ZERO Gemini para cliente, ZERO pedido autônomo).
 */
async function executarTurnoConsolidado(chaveCanonica) {
  timersDebounceLocais.delete(chaveCanonica);

  const obteveLock = await redisService.adquirirLock(chaveCanonica, 30);
  if (!obteveLock) {
    const t = setTimeout(() => executarTurnoConsolidado(chaveCanonica), 1500);
    timersDebounceLocais.set(chaveCanonica, t);
    return;
  }

  try {
    const mensagensLote = await redisService.consumirBufferMensagens(chaveCanonica);
    if (!mensagensLote.length) return;

    if (await sincronizarPausaGlobal()) return;
    if (await redisService.estaEmPausa(chaveCanonica)) return;

    const inicioMs = Date.now();
    const ultimoMeta = mensagensLote[mensagensLote.length - 1];
    const textoConsolidado = mensagensLote.map((m) => m.texto).filter(Boolean).join('\n');
    const { destinoEnvio, telefoneReal, nomeCliente, isAudio, lidOriginal } = ultimoMeta;

    if (!textoConsolidado) return;

    // Coleta todas as chaves candidatas do cliente (incluindo mapeamento @lid -> telefone atualizado durante o debounce)
    const chavesGreetingSet = new Set([chaveCanonica, telefoneReal, lidOriginal].filter(Boolean));
    for (const m of mensagensLote) {
      if (m.telefoneReal) chavesGreetingSet.add(m.telefoneReal);
      if (m.lidOriginal) chavesGreetingSet.add(m.lidOriginal);
      if (Array.isArray(m.chavesGreeting)) {
        for (const c of m.chavesGreeting) {
          if (c) chavesGreetingSet.add(c);
        }
      }
    }
    const lidParaResolver = normalizarChaveLid(lidOriginal || chaveCanonica);
    if (lidParaResolver) {
      const telMapeadoAgora = await buscarTelefoneLidPersistente(lidParaResolver).catch(() => null);
      if (telMapeadoAgora) chavesGreetingSet.add(telMapeadoAgora);
    }
    const aliasesDb = await buscarAliasesBidirecionaisLid(Array.from(chavesGreetingSet));
    for (const al of aliasesDb) {
      if (al) chavesGreetingSet.add(al);
    }
    const chavesGreeting = Array.from(chavesGreetingSet);

    // Re-checa greeting (Redis/RAM + fallback PostgreSQL) imediatamente antes de processar/enviar
    let jaCumprimentouAntes = typeof redisService.verificarGreeting === 'function'
      ? await redisService.verificarGreeting(chavesGreeting)
      : false;
    if (!jaCumprimentouAntes) {
      jaCumprimentouAntes = await jaCumprimentouHojeNoBanco(chavesGreeting);
      if (jaCumprimentouAntes && typeof redisService.registrarGreeting === 'function') {
        await redisService.registrarGreeting(chavesGreeting).catch(() => {});
      }
    }

    const sessaoAtiva = await redisService.obterSessao(chaveCanonica);
    if (nomeCliente && !sessaoAtiva.clienteNome) {
      sessaoAtiva.clienteNome = nomeCliente;
    }

    // Evita mandar saudação de boas-vindas no meio de uma conversa/pedido já em andamento hoje
    if (!jaCumprimentouAntes) {
      const agoraMs = Date.now();
      const hojeBRT = new Date(agoraMs).toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
      const hist = Array.isArray(sessaoAtiva.historico) ? sessaoAtiva.historico : [];
      const temInteracaoAnteriorHoje = hist.some((h) => {
        if (!h || !h.timestamp) return false;
        const d = new Date(h.timestamp);
        if (Number.isNaN(d.getTime())) return false;
        const mesmoDia = d.toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }) === hojeBRT;
        const ehAnterior = (agoraMs - d.getTime()) > 60 * 1000;
        return mesmoDia && ehAnterior;
      });
      if (temInteracaoAnteriorHoje) {
        jaCumprimentouAntes = true;
        if (typeof redisService.registrarGreeting === 'function') {
          await redisService.registrarGreeting(chavesGreeting).catch(() => {});
        }
      }
    }

    const resultado = await processarMensagemReceptiva(textoConsolidado, sessaoAtiva, {
      nomeCliente: nomeCliente || sessaoAtiva.clienteNome || '',
      telefoneReal,
      chaveCanonica,
      lidOriginal: lidOriginal || '',
      chavesGreeting,
      jaCumprimentou24h: jaCumprimentouAntes ? true : undefined,
    });

    if (await sincronizarPausaGlobal()) return;
    if (await redisService.estaEmPausa(chaveCanonica)) return;

    const sessaoParaSalvar = {
      ...sessaoAtiva,
      ...(resultado.sessaoAtualizada || {}),
      historico: Array.isArray(sessaoAtiva.historico) ? [...sessaoAtiva.historico] : [],
    };

    if (resultado.resposta) {
      if (whatsappAdapter?.enviarPresencaUniversal) {
        whatsappAdapter.enviarPresencaUniversal(destinoEnvio, 'composing').catch(() => {});
      }

      const publicBase = (process.env.PUBLIC_URL || 'https://coisasdaroca-core-production.up.railway.app').replace(/\/$/, '');
      const logoFallbackUrl = `${publicBase}/assets/logo_coisas_da_roca.jpg`;
      if (resultado.enviarLogo && (logoBase64 || logoFallbackUrl) && whatsappAdapter?.enviarImagemUniversal) {
        registrarEnvioBot(chaveCanonica, resultado.resposta);
        const envioImg = await whatsappAdapter.enviarImagemUniversal(
          destinoEnvio,
          logoBase64 || logoFallbackUrl,
          resultado.resposta,
          { fallbackUrl: logoFallbackUrl }
        );
        const sentImgId = envioImg?.messageId || envioImg?.key?.id || envioImg?.id || envioImg?.data?.messageId || null;
        if (sentImgId) {
          registrarEnvioBot(chaveCanonica, null, sentImgId);
        }
      } else {
        await enviarERegistrarBot(chaveCanonica, destinoEnvio, resultado.resposta, resultado.tipoBotoes);
      }
    }

    await redisService.salvarSessao(chaveCanonica, sessaoParaSalvar);

    const payloadRegistro = {
      clienteTelefone: telefoneReal || chaveCanonica,
      nomeCliente: nomeCliente || sessaoAtiva.clienteNome || null,
      mensagemCliente: textoConsolidado,
      tipoMensagem: isAudio ? 'audio' : 'texto',
      respostaIA: resultado.resposta || '[ESCUTADORA_SILENCIOSA]',
      tempoRespostaMs: Date.now() - inicioMs,
    };

    if (supabaseService && typeof supabaseService.registrarConversa === 'function') {
      supabaseService.registrarConversa(payloadRegistro).catch(() => {});
    } else if (db && typeof db.registrarConversa === 'function') {
      db.registrarConversa(payloadRegistro).catch(() => {});
    }
  } finally {
    await redisService.liberarLock(chaveCanonica);
  }
}

async function tratarComandoOperacional(texto, destinoEnvio, normalizado = null, chaveCanonica = '', telefoneReal = '') {
  if (operacoesHibridasDiogoService && typeof operacoesHibridasDiogoService.processarComandoDiogo === 'function') {
    const tratadoDiogo = await operacoesHibridasDiogoService.processarComandoDiogo({
      texto,
      destinoEnvio,
      remetenteTelefone: telefoneReal || chaveCanonica,
      sessionKey: normalizado?.sessionKey || '',
      isImage: normalizado?.isImage || false,
      base64Image: normalizado?.base64Image || null,
      isVideo: Boolean(normalizado?.isVideo),
      videoUrl: normalizado?.videoUrl || null,
      base64Video: normalizado?.base64Video || null,
      videoObj: normalizado?.videoObj || null,
      videoMimeType: normalizado?.videoMimeType || null,
      fromMe: normalizado?.fromMe || false,
      isEdited: Boolean(normalizado?.isEdited),
      messageId: normalizado?.messageId || null,
      pushName: normalizado?.pushName || '',
    });
    if (tratadoDiogo) return true;
  }

  const lower = String(texto || '').toLowerCase().trim();

  // Fallback global de pausa/ativação caso módulo do Diogo esteja indisponível
  if (lower === '#pausar') {
    pausaGlobalMemoria = true;
    if (redisService.definirPausaGlobal) await redisService.definirPausaGlobal(true);
    await enviarERegistrarBot(chaveCanonica, destinoEnvio, '⏸️ *Automação pausada globalmente.* Nenhum cliente receberá respostas automáticas.');
    return true;
  }

  if (lower === '#ativar') {
    pausaGlobalMemoria = false;
    if (redisService.definirPausaGlobal) await redisService.definirPausaGlobal(false);
    await enviarERegistrarBot(chaveCanonica, destinoEnvio, '▶️ *Modo Cumprimento + Escutadora v3.1 ativado!*');
    return true;
  }

  if (lower === '#bot' || lower === '#ligar' || lower === '#despausar' || lower.startsWith('#despausar ')) {
    const { chaveAlvo } = await resolverAlvoComandoEscutadora(texto, chaveCanonica, telefoneReal, normalizado);
    await redisService.removerPausa(chaveAlvo);
    await enviarERegistrarBot(chaveCanonica, destinoEnvio, `🤖 *Pausa da conversa ${chaveAlvo} removida com sucesso.*`);
    return true;
  }

  // Opção A: #resumo [telefone opcional]
  if (lower === '#resumo' || lower.startsWith('#resumo ')) {
    return executarComandoResumo(texto, destinoEnvio, normalizado, chaveCanonica, telefoneReal);
  }

  // Correção rápida de resumo/comanda (#corrigir [ajuste] ou ✏️ [ajuste])
  if (lower === '#corrigir' || lower.startsWith('#corrigir ')) {
    return executarComandoCorrigir(texto, destinoEnvio, normalizado, chaveCanonica, telefoneReal);
  }

  // Cancelamento rápido de prévia ou comanda impressa (#cancelar ou ❌)
  if (lower === '#cancelar' || lower.startsWith('#cancelar ')) {
    return executarComandoCancelar(texto, destinoEnvio, normalizado, chaveCanonica, telefoneReal);
  }

  // Opção C / Impressão direta: #etiqueta [texto] | #imprimir [texto] | #comanda [texto]
  if (
    lower === '#etiqueta' || lower.startsWith('#etiqueta ') ||
    lower === '#imprimir' || lower.startsWith('#imprimir ') ||
    lower === '#comanda' || lower.startsWith('#comanda ')
  ) {
    const payloadManual = String(texto).replace(/^#(etiqueta|imprimir|comanda)\s*/i, '').trim();
    try {
      if (!payloadManual && !normalizado?.isChatPropriaLoja) {
        return await executarImpressaoComResumoEJanela({
          chaveAlvo: chaveCanonica,
          telAlvo: telefoneReal || chaveCanonica,
          destinoEnvio,
          normalizado,
          prefixoPedidoId: 'BAL',
        });
      }
      return await executarImpressaoEscutadora({
        chaveAlvo: chaveCanonica,
        telAlvo: telefoneReal || chaveCanonica,
        destinoEnvio,
        normalizado,
        payloadExplicito: payloadManual,
        prefixoPedidoId: payloadManual ? 'ETQ' : 'BAL',
      });
    } catch (eImp) {
      console.error('[app] Erro ao enfileirar etiqueta/comanda:', eImp.message);
      await reagirMensagemSeguro(destinoEnvio, normalizado?.messageId, '⚠️');
      return true;
    }
  }

  if (lower.startsWith('#falta ') || lower.startsWith('#esgotado ')) {
    const itens = texto.replace(/^#(falta|esgotado)\s+/i, '').split(/[,;\n]+/).map((s) => s.trim()).filter(Boolean);
    for (const item of itens) await redisService.adicionarFalta(item);
    await enviarERegistrarBot(chaveCanonica, destinoEnvio, `🚨 *Esgotado no balcão:*\n${itens.map((i) => `• ${i}`).join('\n')}`);
    return true;
  }

  if (lower.startsWith('#tem ') || lower.startsWith('#chegou ') || lower.startsWith('#disponivel ') || lower.startsWith('#disponível ')) {
    const itens = texto.replace(/^#(tem|chegou|dispon[ií]vel)\s+/i, '').split(/[,;\n]+/).map((s) => s.trim()).filter(Boolean);
    for (const item of itens) await redisService.removerFalta(item);
    await enviarERegistrarBot(chaveCanonica, destinoEnvio, `✅ *Liberado no balcão:*\n${itens.map((i) => `• ${i}`).join('\n')}`);
    return true;
  }

  if (lower.startsWith('#preco ') || lower.startsWith('#preço ')) {
    const resto = texto.replace(/^#pre[cç]o\s+/i, '').trim();
    const match = resto.match(/^(.*)\s+([0-9]+(?:[.,][0-9]{1,2})?)$/);
    if (match) {
      const nomeItem = match[1].trim();
      const valor = Number(match[2].replace(',', '.'));
      await redisService.salvarPrecoOverride(nomeItem, valor);
      await enviarERegistrarBot(
        chaveCanonica,
        destinoEnvio,
        `🏷️ *Preço atualizado hoje:*\n• *${nomeItem}*: R$ ${valor.toFixed(2).replace('.', ',')}`
      );
      return true;
    }
  }

  if (lower === '#falta' || lower === '#esgotados' || lower === '#estoque') {
    const lista = await redisService.listarFaltas();
    const msg = lista.length > 0
      ? `📋 *ITENS EM FALTA HOJE:*\n${lista.map((i) => `• ${i}`).join('\n')}\n\n_Para liberar: #disponivel [corte]_`
      : '✅ *Nenhum item em falta no balcão hoje!*';
    await enviarERegistrarBot(chaveCanonica, destinoEnvio, msg);
    return true;
  }

  if (lower === '#fechamento' || lower === '#relatorio' || lower === '#relatório') {
    await executarFechamentoExpediente({
      destinoWhatsapp: destinoEnvio,
      enviarWhatsapp: true,
      enfileirarFita: false,
    });
    return true;
  }

  return false;
}

app.post(['/webhook', '/webhook/whatsapp', '/api/webhook'], async (req, res) => {
  res.status(200).json({ ok: true });

  try {
    const body = req.body || {};

    let normalizado = null;
    if (whatsappAdapter && typeof whatsappAdapter.normalizarPayloadWebhook === 'function') {
      normalizado = await whatsappAdapter.normalizarPayloadWebhook(body);
    }
    if (!normalizado) return;

    const isEdited = Boolean(normalizado.isEdited);
    const chaveDedup = isEdited
      ? `edit:${normalizado.editedMessageId || normalizado.messageId || normalizado.sessionKey || 'msg'}:${gerarHashTextoBot(normalizado.text || '').slice(0, 12)}`
      : normalizado.messageId;
    if (chaveDedup) {
      const duplicada = await redisService.verificarEDeduplicarMensagem(chaveDedup);
      if (duplicada) return;
    }

    const { chaveCanonica, destinoEnvio, telefoneReal, lidOriginal } = await resolverIdentificadorUnificado(
      normalizado,
      body
    );
    if (!chaveCanonica) return;

    // Pré-aquecimento silencioso quando chegar @lid sem telefone ainda mapeado (não bloqueia o webhook)
    if (String(chaveCanonica).startsWith('lid:') && !telefoneReal && normalizado.pushName) {
      resolverLidViaClientesEWapi(chaveCanonica, normalizado.pushName, []).catch(() => {});
    }

    const textoRecebido = String(normalizado.text || '').trim();

    if (foiEnviadoPeloBot(chaveCanonica, textoRecebido, normalizado.messageId, isEdited)) {
      return;
    }

    // 0. Painel Interativo por Botões/Listas (#menu, #painel, cliques de botão e respostas pendentes)
    if (operatorMenuService && typeof operatorMenuService.processarEventoOperador === 'function') {
      const autorizadoMenu = isUsuarioAutorizadoComando(normalizado, chaveCanonica, telefoneReal);
      if (autorizadoMenu) {
        const menuAdapter = operatorMenuService.createWapiMenuAdapter(whatsappAdapter, (resEnvio) => {
          const sentId = resEnvio?.messageId || resEnvio?.id || resEnvio?.key?.id || null;
          if (sentId) registrarEnvioBot(chaveCanonica, '', sentId);
        });
        const resMenu = await operatorMenuService.processarEventoOperador({
          chaveCanonica,
          destinoEnvio,
          texto: textoRecebido,
          interactiveId: normalizado?.interactiveId || null,
          autorizado: true,
          redisService,
          adapter: menuAdapter,
          handlers: {
            marcarFalta: async (item) => redisService.adicionarFalta(item),
            liberarProduto: async (item) => redisService.removerFalta(item),
            reiniciarChat: async () => redisService.limparSessao(chaveCanonica),
            executarComandoLegado: async (cmdTexto) =>
              tratarComandoOperacional(cmdTexto, destinoEnvio, normalizado, chaveCanonica, telefoneReal),
          },
        });
        if (resMenu?.handled) {
          await sincronizarPausaGlobal();
          return;
        }
      }
    }

    // 1. Comandos '#' e atalhos por emoji (📋 = #resumo, 🖨️ = #imprimir) executados ANTES da trava global
    const comandoResolvido = textoRecebido.startsWith('#')
      ? textoRecebido
      : resolverAtalhoEmojiComando(textoRecebido);

    if (comandoResolvido) {
      const autorizado = isUsuarioAutorizadoComando(normalizado, chaveCanonica, telefoneReal);
      if (!autorizado) {
        if (textoRecebido.startsWith('#')) {
          console.log(`[app] 🛡️ Comando '#' bloqueado para remetente não autorizado (${chaveCanonica} / ${telefoneReal}).`);
          return;
        }
      } else {
        const okCmd = await tratarComandoOperacional(comandoResolvido, destinoEnvio, normalizado, chaveCanonica, telefoneReal);
        await sincronizarPausaGlobal();
        if (okCmd) return;
      }
    }

    // 1.5 Captura automática das páginas seguintes de álbum #encarte (fotos 2..N enviadas sem legenda)
    if (
      !textoRecebido.startsWith('#') &&
      (normalizado?.isImage || normalizado?.isVideo) &&
      operacoesHibridasDiogoService &&
      typeof operacoesHibridasDiogoService.capturarMidiaAlbumEncarteSeAtivo === 'function'
    ) {
      const capAlbum = await operacoesHibridasDiogoService.capturarMidiaAlbumEncarteSeAtivo({
        remetenteTelefone: telefoneReal || chaveCanonica,
        destinoEnvio,
        sessionKey: normalizado?.sessionKey || '',
        isImage: Boolean(normalizado?.isImage),
        base64Image: normalizado?.base64Image || null,
        isVideo: Boolean(normalizado?.isVideo),
        videoUrl: normalizado?.videoUrl || null,
        base64Video: normalizado?.base64Video || null,
        videoObj: normalizado?.videoObj || null,
        videoMimeType: normalizado?.videoMimeType || null,
        messageId: normalizado?.messageId || null,
        fromMe: Boolean(normalizado?.fromMe),
      }).catch(() => ({ capturado: false }));
      if (capAlbum?.capturado) return;
    }

    // 2. Sincroniza trava global com Redis antes do fluxo receptivo / escutadora
    const pausadoGlobal = await sincronizarPausaGlobal();
    const isTestador = isNumeroTestador(chaveCanonica) || isNumeroTestador(telefoneReal);

    if (pausadoGlobal) {
      // Quando pausado globalmente, permite apenas escuta/edição/gatilho de teste fromMe em chat do testador
      if (normalizado.fromMe && isTestador && !normalizado.isChatPropriaLoja) {
        if (normalizado.isSticker && await ehFigurinhaPedidoConfirmadoWebhook(normalizado)) {
          const chaveStkTeste = `sticker_janela:${chaveCanonica}`;
          const ultStkTeste = cacheImpressoesHumanas.get(chaveStkTeste) || 0;
          if (Date.now() - ultStkTeste > 4000) {
            cacheImpressoesHumanas.set(chaveStkTeste, Date.now());
            await executarImpressaoComResumoEJanela({
              chaveAlvo: chaveCanonica,
              telAlvo: telefoneReal || chaveCanonica,
              destinoEnvio,
              normalizado,
              prefixoPedidoId: 'BAL',
            }).catch((e) => console.error('[app] Erro no gatilho figurinha (teste):', e.message));
          }
          return;
        }
        const textoFromMe = await extrairTextoMidiaInbound(normalizado, chaveCanonica, telefoneReal);
        if (
          textoFromMe &&
          operacoesHibridasDiogoService &&
          typeof operacoesHibridasDiogoService.processarEdicaoDiretaJussara === 'function'
        ) {
          const resEdTeste = await operacoesHibridasDiogoService.processarEdicaoDiretaJussara({
            texto: textoFromMe,
            chaveCanonica,
            telAlvo: telefoneReal || chaveCanonica,
            destinoEnvio,
            messageId: normalizado.messageId,
            pushName: normalizado.pushName || 'Testador',
            fromMe: true,
            isEdited,
            isChatPropriaLoja: Boolean(normalizado.isChatPropriaLoja),
            executarImpressaoCallback: async (opts) =>
              executarImpressaoEscutadora({
                ...opts,
                normalizado,
              }),
          });
          if (resEdTeste?.interceptado) return;
        }
        if (textoFromMe && typeof redisService.adicionarTurnoHistoricoSilencioso === 'function') {
          await redisService.adicionarTurnoHistoricoSilencioso(chaveCanonica, {
            role: 'attendant',
            content: textoFromMe,
            nomeAutor: 'Balcão',
            tipo: normalizado.isAudio ? 'audio' : 'texto',
            timestamp: Date.now(),
          });
        }
        if (textoFromMe && isGatilhoNaturalImpressaoHumana(textoFromMe, chaveCanonica, { isEdited })) {
          await executarImpressaoEscutadora({
            chaveAlvo: chaveCanonica,
            telAlvo: telefoneReal || chaveCanonica,
            destinoEnvio,
            normalizado,
            prefixoPedidoId: 'BAL',
          }).catch((e) => console.error('[app] Erro no gatilho natural (teste):', e.message));
        }
        return;
      }

      console.log(`[app] ⏸️ AUTOMAÇÃO PAUSADA GLOBALMENTE. Mensagem de ${telefoneReal || chaveCanonica} ignorada.`);
      return;
    }

    // 3. Chat da própria loja (visão administrativa + cadastro automático de figurinha)
    if (normalizado.isChatPropriaLoja) {
      if (normalizado.isSticker && await ehFigurinhaPedidoConfirmadoWebhook(normalizado)) {
        await reagirMensagemSeguro(destinoEnvio, normalizado.messageId, '✅');
        await enviarERegistrarBot(
          chaveCanonica,
          destinoEnvio,
          '✅ *Figurinha "Pedido Confirmado" reconhecida e salva!*\nBasta enviá-la na conversa de qualquer cliente para imprimir a comanda no Caixa 1.'
        );
        return;
      }
      if (normalizado.isImage && normalizado.base64Image) {
        const msgCalibracao = await visaoComandosService.iniciarCalibracaoPorFoto(
          chaveCanonica,
          normalizado.base64Image,
          textoRecebido
        );
        await enviarERegistrarBot(chaveCanonica, destinoEnvio, msgCalibracao);
        return;
      }
      if (textoRecebido) {
        const respConfirmacao = await visaoComandosService.processarConfirmacaoVision(
          chaveCanonica,
          textoRecebido
        );
        if (respConfirmacao) {
          await enviarERegistrarBot(chaveCanonica, destinoEnvio, respConfirmacao);
          return;
        }
      }
      return;
    }

    // 4. Mensagens enviadas pelo balcão (fromMe): figurinha Pedido Confirmado + edição direta + Escutadora + gatilho natural
    if (normalizado.fromMe) {
      if (isContatoEquipePorTelefone(chaveCanonica, telefoneReal)) {
        return;
      }

      if (normalizado.isSticker && await ehFigurinhaPedidoConfirmadoWebhook(normalizado)) {
        const chaveSticker = `sticker_janela:${chaveCanonica}`;
        const ultimoStk = cacheImpressoesHumanas.get(chaveSticker) || 0;
        if (Date.now() - ultimoStk > 4000) {
          cacheImpressoesHumanas.set(chaveSticker, Date.now());
          console.log(`[app] ⏳ Figurinha "Pedido Confirmado" (fromMe) para ${chaveCanonica}: subindo resumo e aguardando 10s para imprimir...`);
          await executarImpressaoComResumoEJanela({
            chaveAlvo: chaveCanonica,
            telAlvo: telefoneReal || chaveCanonica,
            destinoEnvio,
            normalizado,
            prefixoPedidoId: 'BAL',
          }).catch((eImp) => console.error('[app] Erro ao enfileirar via figurinha:', eImp.message));
        }
        return;
      }

      const textoFromMe = await extrairTextoMidiaInbound(normalizado, chaveCanonica, telefoneReal);
      if (
        textoFromMe &&
        operacoesHibridasDiogoService &&
        typeof operacoesHibridasDiogoService.processarEdicaoDiretaJussara === 'function'
      ) {
        const resEdicao = await operacoesHibridasDiogoService.processarEdicaoDiretaJussara({
          texto: textoFromMe,
          chaveCanonica,
          telAlvo: telefoneReal || chaveCanonica,
          destinoEnvio,
          messageId: normalizado.messageId,
          pushName: normalizado.pushName || 'Cliente Balcao',
          fromMe: true,
          isEdited,
          isChatPropriaLoja: Boolean(normalizado.isChatPropriaLoja),
          executarImpressaoCallback: async (opts) =>
            executarImpressaoEscutadora({
              ...opts,
              normalizado,
            }),
        });
        if (resEdicao?.interceptado) return;
      }

      if (textoFromMe && typeof redisService.adicionarTurnoHistoricoSilencioso === 'function') {
        await redisService.adicionarTurnoHistoricoSilencioso(chaveCanonica, {
          role: 'attendant',
          content: textoFromMe,
          nomeAutor: 'Balcão',
          tipo: normalizado.isAudio ? 'audio' : 'texto',
          timestamp: Date.now(),
        });
      }

      if (textoFromMe && isGatilhoNaturalImpressaoHumana(textoFromMe, chaveCanonica, { isEdited })) {
        try {
          await executarImpressaoEscutadora({
            chaveAlvo: chaveCanonica,
            telAlvo: telefoneReal || chaveCanonica,
            destinoEnvio,
            normalizado,
            prefixoPedidoId: 'BAL',
          });
        } catch (eImp) {
          console.error('[app] Erro ao enfileirar comanda via gatilho natural:', eImp.message);
        }
        return;
      }

      if (!isTestador) {
        await redisService.ativarPausa(chaveCanonica, TEMPO_PAUSA_HUMANA_SEG);
        console.log(`[app] Intervenção humana registrada na Escutadora para ${chaveCanonica}.`);
      }
      return;
    }

    // 5. Proteção estrita da equipe por telefone (checando chaveCanonica E telefoneReal resolvido de @lid)
    if (isContatoEquipePorTelefone(chaveCanonica, telefoneReal)) {
      console.log(`[app] 👥 Contato de EQUIPE detectado (${chaveCanonica} / ${telefoneReal}). Cumprimento/Escutadora ignorados.`);
      return;
    }

    // 6. Interceptador determinístico de OPT-OUT (SAIR / PARAR)
    const textoLimpoOpt = textoRecebido.trim();
    const isOptOut = /^(sair|parar|opt[\s-]?out|me tira da lista|n[aã]o quero receber(?:\s+.*)?|remover da lista|remover meu n[uú]mero|cancelar(?:\s+(?:lista|mensagens|novidades|promo[cç][oõ]es|envios|notifica[cç][oõ]es))?)[!.\s]*$/i.test(textoLimpoOpt);
    if (isOptOut) {
      console.log(`[app] 🛑 Solicitação de OPT-OUT detectada para ${chaveCanonica} (${normalizado.pushName}).`);
      try {
        if (supabaseService && typeof supabaseService.marcarOptOut === 'function') {
          await supabaseService.marcarOptOut(telefoneReal || chaveCanonica);
        } else if (db?.pool) {
          await db.pool.query(
            'UPDATE clientes SET opt_out = true WHERE telefone = $1 OR telefone = $2 OR telefone = $3',
            [telefoneReal || '', chaveCanonica, chaveCanonica.replace(/\D/g, '')]
          );
        }
      } catch (eOpt) {
        console.warn('[app] Falha ao gravar opt-out no banco:', eOpt.message);
      }
      const msgOptOut = 'Tudo bem! Seu número foi removido da nossa lista de novidades e promoções. Se precisar de carnes frescas ou pedidos no futuro, é só chamar por aqui. Um abraço do Coisas da Roça! 👍';
      await enviarERegistrarBot(chaveCanonica, destinoEnvio, msgOptOut);
      return;
    }

    // 7. Bloqueio de fornecedores corporativos e robôs externos
    const motivoBloqueio = isMensagemFornecedorOuRobo(textoRecebido, normalizado.pushName);
    if (motivoBloqueio) {
      await redisService.ativarPausa(chaveCanonica, 3600);
      return;
    }

    // 8. Ingestão silenciosa na IA Escutadora (texto / áudio / foto de lista / figurinha após #resumo)
    if (normalizado.isSticker) {
      const previaCliStk = typeof redisService.obterPreviaResumoPendente === 'function'
        ? await redisService.obterPreviaResumoPendente(chaveCanonica).catch(() => null)
        : null;
      if (previaCliStk?.itens?.length > 0 && await ehFigurinhaPedidoConfirmadoWebhook(normalizado)) {
        const ultimaConf = cacheImpressoesHumanas.get(`cli:${chaveCanonica}`) || 0;
        if (Date.now() - ultimaConf > 15 * 1000) {
          cacheImpressoesHumanas.set(`cli:${chaveCanonica}`, Date.now());
          await executarImpressaoEscutadora({
            chaveAlvo: chaveCanonica,
            telAlvo: telefoneReal || chaveCanonica,
            destinoEnvio,
            normalizado,
            prefixoPedidoId: 'CLI',
            pedidoExtraidoPronto: previaCliStk,
          }).catch((e) => console.error('[app] Erro figurinha cliente:', e.message));
        }
      }
      return;
    }

    const textoFinal = await extrairTextoMidiaInbound(normalizado, chaveCanonica, telefoneReal);
    if (!textoFinal) return;

    if (typeof redisService.adicionarTurnoHistoricoSilencioso === 'function') {
      await redisService.adicionarTurnoHistoricoSilencioso(chaveCanonica, {
        role: 'user',
        content: textoFinal,
        nomeAutor: normalizado.pushName || 'Cliente',
        tipo: normalizado.isAudio ? 'audio' : (normalizado.isImage ? 'imagem' : 'texto'),
        timestamp: Date.now(),
      });
    }

    // 8.5 Confirmação natural do cliente após #resumo (se houver prévia pendente no Redis -> imprime automaticamente sem precisar de #etiqueta)
    const previaPendenteCliente = typeof redisService.obterPreviaResumoPendente === 'function'
      ? await redisService.obterPreviaResumoPendente(chaveCanonica).catch(() => null)
      : null;
    if (
      previaPendenteCliente &&
      Array.isArray(previaPendenteCliente.itens) &&
      previaPendenteCliente.itens.length > 0 &&
      typeof isConfirmacaoNaturalCliente === 'function' &&
      isConfirmacaoNaturalCliente(textoFinal)
    ) {
      const ultimaConf = cacheImpressoesHumanas.get(`cli:${chaveCanonica}`) || 0;
      if (Date.now() - ultimaConf > 3 * 60 * 1000) {
        cacheImpressoesHumanas.set(`cli:${chaveCanonica}`, Date.now());
        try {
          await executarImpressaoEscutadora({
            chaveAlvo: chaveCanonica,
            telAlvo: telefoneReal || chaveCanonica,
            destinoEnvio,
            normalizado,
            prefixoPedidoId: 'CLI',
            pedidoExtraidoPronto: previaPendenteCliente,
          });
          console.log(`[app] 🖨️ Confirmação natural do cliente imprimiu comanda para ${chaveCanonica}.`);
        } catch (eCliImp) {
          console.error('[app] Erro ao imprimir após confirmação do cliente:', eCliImp.message);
        }
        if (supabaseService && typeof supabaseService.registrarConversa === 'function') {
          supabaseService.registrarConversa({
            clienteTelefone: telefoneReal || chaveCanonica,
            nomeCliente: normalizado.pushName || null,
            mensagemCliente: textoFinal,
            tipoMensagem: normalizado.isAudio ? 'audio' : 'texto',
            respostaIA: '[ESCUTADORA_CONFIRMACAO_CLIENTE]',
            tempoRespostaMs: 0,
          }).catch(() => {});
        }
        return;
      }
    }

    // 9. Verifica se ainda precisa enviar o 1º cumprimento do dia BRT (caso contrário, fica 100% silencioso)
    const chavesGreeting = Array.from(
      new Set([chaveCanonica, telefoneReal, lidOriginal, normalizado?.sessionKey, normalizado?.senderPhone].filter(Boolean))
    );
    const emPausaChat = await redisService.estaEmPausa(chaveCanonica);
    let jaCumprimentou = typeof redisService.verificarGreeting === 'function'
      ? await redisService.verificarGreeting(chavesGreeting)
      : false;
    if (!jaCumprimentou) {
      jaCumprimentou = await jaCumprimentouHojeNoBanco(chavesGreeting);
    }
    if (jaCumprimentou && typeof redisService.registrarGreeting === 'function') {
      redisService.registrarGreeting(chavesGreeting).catch(() => {});
    }
    const campanhaRecente = typeof redisService.obterCampanhaEnviadaCliente === 'function'
      ? await redisService.obterCampanhaEnviadaCliente(telefoneReal || chaveCanonica)
      : null;

    if (emPausaChat || jaCumprimentou || campanhaRecente) {
      if (supabaseService && typeof supabaseService.registrarConversa === 'function') {
        supabaseService.registrarConversa({
          clienteTelefone: telefoneReal || chaveCanonica,
          nomeCliente: normalizado.pushName || null,
          mensagemCliente: textoFinal,
          tipoMensagem: normalizado.isAudio ? 'audio' : 'texto',
          respostaIA: '[ESCUTADORA_SILENCIOSA]',
          tempoRespostaMs: 0,
        }).catch(() => {});
      }
      return;
    }

    if (normalizado.messageId && whatsappAdapter?.marcarMensagemComoLida) {
      setTimeout(() => {
        whatsappAdapter.marcarMensagemComoLida(destinoEnvio, normalizado.messageId).catch(() => {});
      }, 1500).unref();
    }

    await redisService.adicionarBufferMensagem(chaveCanonica, {
      texto: textoFinal,
      destinoEnvio,
      telefoneReal,
      lidOriginal: lidOriginal || '',
      chavesGreeting,
      nomeCliente: normalizado.pushName || '',
      isAudio: Boolean(normalizado.isAudio),
    });

    if (timersDebounceLocais.has(chaveCanonica)) {
      clearTimeout(timersDebounceLocais.get(chaveCanonica));
    }

    const timer = setTimeout(() => {
      executarTurnoConsolidado(chaveCanonica).catch((err) => {
        console.error(`[app] Erro ao processar turno de ${chaveCanonica}:`, err);
      });
    }, TEMPO_DEBOUNCE_MS);
    timersDebounceLocais.set(chaveCanonica, timer);
  } catch (err) {
    console.error('[app] Erro inesperado no webhook:', err);
  }
});

const pollersImpressaoAtivos = new Map();
let ultimoHeartbeatImpressaoSalvoMs = 0;

function registrarPollerImpressao(req) {
  const ipRaw = req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'desconhecido';
  const ip = String(ipRaw).split(',')[0].trim();
  const host = String(req.headers['x-worker-host'] || 'LEGADO_SEM_HOST').trim();
  const printer = String(req.headers['x-worker-printer'] || 'NAO_INFORMADA').trim();
  const pid = String(req.headers['x-worker-pid'] || '-').trim();
  const version = String(req.headers['x-worker-version'] || '1.0').trim();
  const ua = String(req.headers['user-agent'] || '').slice(0, 60);
  const chave = `${ip}|${host}|${pid}`;
  const agoraMs = Date.now();
  let temWorkerModernoAtivo = false;
  for (const info of pollersImpressaoAtivos.values()) {
    if (info.version && info.version !== '1.0' && agoraMs - info.ultimoPollMs <= 60 * 1000) {
      temWorkerModernoAtivo = true;
      break;
    }
  }
  pollersImpressaoAtivos.set(chave, {
    ip,
    host,
    printer,
    pid,
    version,
    ua,
    ultimoPollAt: new Date(agoraMs).toISOString(),
    ultimoPollMs: agoraMs,
  });
  if (
    (version !== '1.0' || !temWorkerModernoAtivo) &&
    agoraMs - ultimoHeartbeatImpressaoSalvoMs >= 30 * 1000 &&
    redisService &&
    typeof redisService.registrarHeartbeatImpressao === 'function'
  ) {
    ultimoHeartbeatImpressaoSalvoMs = agoraMs;
    redisService.registrarHeartbeatImpressao({ ip, host, printer, version }).catch(() => {});
  }
  return { ip, host, printer, pid, version };
}

function obterPollersAtivos() {
  const agora = Date.now();
  const ativos = [];
  for (const [k, info] of pollersImpressaoAtivos.entries()) {
    if (agora - info.ultimoPollMs <= 2 * 60 * 1000) {
      ativos.push(info);
    } else {
      pollersImpressaoAtivos.delete(k);
    }
  }
  ativos.sort((a, b) => b.ultimoPollMs - a.ultimoPollMs);
  return ativos;
}

app.get('/api/impressao/pollers', autenticarWorkerInterno, (req, res) => {
  const ativos = obterPollersAtivos();
  res.json({ total: ativos.length, pollers: ativos });
});

app.get('/api/impressao/proximo', autenticarWorkerInterno, async (req, res) => {
  try {
    const metaWorker = registrarPollerImpressao(req);
    if (process.env.AUTOMACOES_PAUSADAS === 'true' || process.env.BLOQUEAR_FILA_IMPRESSAO === 'true') {
      return res.json({ job: null, servidorPausado: true });
    }
    if (!req.headers['x-worker-version'] || metaWorker.version === '1.0') {
      return res.json({ job: null, legadoBloqueado: true });
    }
    const agoraMs = Date.now();
    let temWorkerModernoAtivo = false;
    for (const info of pollersImpressaoAtivos.values()) {
      if (info.version && info.version !== '1.0' && agoraMs - info.ultimoPollMs <= 60 * 1000) {
        temWorkerModernoAtivo = true;
        break;
      }
    }
    if (impressaoTermicaService && typeof impressaoTermicaService.buscarProximoPedidoFila === 'function') {
      const versaoNum = parseFloat(String(metaWorker.version || '0')) || 0;
      const job = await impressaoTermicaService.buscarProximoPedidoFila({
        incluirTeste48: versaoNum >= 3.5 || !temWorkerModernoAtivo,
      });
      if (job) {
        console.log(`[Impressao Proximo] Job ${job.id} (#${job.pedido_id}) entregue -> host=${metaWorker.host} ip=${metaWorker.ip} printer=${metaWorker.printer} v=${metaWorker.version}`);
      }
      return res.json({ job });
    }
    res.json({ job: null });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/impressao/teste', autenticarWorkerInterno, async (req, res) => {
  try {
    if (!impressaoTermicaService || typeof impressaoTermicaService.enfileirarImpressaoPedido !== 'function') {
      return res.status(500).json({ error: 'impressaoTermicaService indisponível' });
    }
    const body = req.body || {};
    const telTeste = await garantirTelefoneRealCliente(
      body.clienteTelefone || '5522998586180',
      body.clienteNome || 'Thiago Vitalino',
      []
    );
    const job = await impressaoTermicaService.enfileirarImpressaoPedido({
      pedidoId: body.pedidoId || `TESTE-48-${Math.floor(100 + Math.random() * 900)}`,
      clienteNome: body.clienteNome || 'Thiago Vitalino (Teste 42 Col)',
      clienteTelefone: telTeste || '5522998586180',
      enderecoEntrega: body.enderecoEntrega || 'Rua Yolanda Cardoso, 88 - Centro',
      formaPagamento: body.formaPagamento || 'Pix',
      observacoesGerais: body.observacoesGerais || '',
      itens: Array.isArray(body.itens) && body.itens.length > 0 ? body.itens : [
        { descricao: 'Patinho Bovino', quantidade: '1.5', unidade: 'KG', preparo: 'moido 2x' },
        { descricao: 'Alcatra Bovina', quantidade: '1', unidade: 'KG', preparo: 'em bife fino' },
        { descricao: 'Agua Areia Branca 20L', quantidade: '1', unidade: 'UN', preparo: 'Galao' },
        { descricao: 'Sal Grosso Parrilla', quantidade: '1', unidade: 'UN', preparo: '' },
      ],
    });
    console.log(`[app] 🧪 Reimpressão de teste enfileirada: #${job.pedido_id}`);
    return res.json({ ok: true, job });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.get('/api/impressao/fila', autenticarWorkerInterno, async (req, res) => {
  try {
    if (!db || !db.pool) {
      return res.status(503).json({ error: 'Pool PostgreSQL indisponível' });
    }
    const limite = Math.min(Math.max(parseInt(req.query.limit || '10', 10) || 10, 1), 50);
    const result = await db.pool.query(
      `SELECT id, pedido_id, cliente_telefone, cliente_nome, tipo_comanda,
              status, erro_mensagem, tentativas, criado_em, atualizado_em, impresso_em
       FROM public.fila_impressao
       ORDER BY criado_em DESC
       LIMIT $1;`,
      [limite]
    );
    return res.json({ total: result.rows.length, itens: result.rows });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/impressao/status', autenticarWorkerInterno, async (req, res) => {
  const { id, status, erro, adiadoPorPdv } = req.body || {};
  const host = String(req.headers['x-worker-host'] || 'LEGADO_SEM_HOST').trim();
  const printer = String(req.headers['x-worker-printer'] || 'NAO_INFORMADA').trim();
  console.log(`[Impressao Status] id=${id} status=${status} host=${host} printer=${printer} erro=${erro || '-'}`);
  try {
    if (impressaoTermicaService) {
      if (status === 'IMPRESSO' && typeof impressaoTermicaService.confirmarImpressaoJob === 'function') {
        const jobConfirmado = await impressaoTermicaService.confirmarImpressaoJob(id);
        try {
          const pausadoGlobal = await sincronizarPausaGlobal();
          const telCliente = jobConfirmado?.cliente_telefone || jobConfirmado?.contato || req.body?.cliente_telefone || req.body?.contato;
          const podeNotificar = Boolean(
            telCliente &&
            String(telCliente).toUpperCase() !== 'LOJA' &&
            (!pausadoGlobal || isNumeroTestador(telCliente))
          );
          if (podeNotificar && typeof enviarMensagemWhatsApp === 'function') {
            await enviarMensagemWhatsApp(
              telCliente,
              '> 🥩 *Status do Pedido:* Sua comanda acabou de sair na impressora do nosso balcão e o açougueiro já começou a separar seus cortes! Assim que passar na balança, te enviamos o cupom por aqui.'
            );
          }
        } catch (eNotif) {
          console.warn('[app] Aviso de impressão não enviado no WhatsApp:', eNotif.message);
        }
      } else if (status === 'PENDENTE' && db && db.pool) {
        if (adiadoPorPdv || (erro && String(erro).startsWith('BUSY:'))) {
          await db.pool.query(
            "UPDATE public.fila_impressao SET status = 'PENDENTE', atualizado_em = NOW(), erro_mensagem = $2 WHERE id = $1;",
            [id, erro || 'Adiado por ocupação do PDV']
          );
        } else {
          await db.pool.query(
            "UPDATE public.fila_impressao SET status = 'PENDENTE', atualizado_em = NOW(), erro_mensagem = $2, tentativas = COALESCE(tentativas, 0) + 1 WHERE id = $1;",
            [id, erro || 'Falha de impressão']
          );
        }
      } else if (status === 'ERRO' && db && db.pool) {
        await db.pool.query(
          "UPDATE public.fila_impressao SET status = 'ERRO', atualizado_em = NOW(), erro_mensagem = $2 WHERE id = $1;",
          [id, erro || 'Erro fatal']
        );
      }
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/pesagem/ean13', autenticarWorkerInterno, async (req, res) => {
  try {
    const { barcode, codigoPedido, telefoneCliente } = req.body || {};
    const resultado = await pesagemPixService.processarEtiquetaPesagemEan13({
      barcode,
      codigoPedido,
      telefoneCliente,
    });
    res.json(resultado);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/expediente/fechamento', autenticarWorkerInterno, async (req, res) => {
  try {
    const resumo = await executarFechamentoExpediente();
    res.json(resumo);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/instalar-caixa1', (req, res) => {
  const scriptInstalador = `# Instalador Automatico Caixa 1 - Coisas da Roca
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
Write-Host "Iniciando instalacao/atualizacao do Worker Bematech no Caixa 1..." -ForegroundColor Cyan

# Encerra eventuais workers duplicados/antigos antes de atualizar
Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
  $_.Name -match '^pwsh|^powershell' -and $_.CommandLine -match 'worker_impressao_caixa1'
} | ForEach-Object {
  try { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
}

$pasta = "C:\\CoisasDaRoca"
if (!(Test-Path $pasta)) { New-Item -ItemType Directory -Path $pasta -Force | Out-Null }

$urlWorker = "https://coisasdaroca-core.onrender.com/worker-caixa1.ps1"
$destinoWorker = "$pasta\\worker_impressao_caixa1.ps1"

Write-Host "Baixando script atualizado do worker..." -ForegroundColor Yellow
Invoke-WebRequest -Uri $urlWorker -OutFile $destinoWorker -UseBasicParsing

$vbsContent = 'CreateObject("Wscript.Shell").Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ""C:\\CoisasDaRoca\\worker_impressao_caixa1.ps1""", 0, False'
$destinoVbs = "$pasta\\iniciar_worker_caixa1_invisivel.vbs"
Set-Content -Path $destinoVbs -Value $vbsContent -Encoding ASCII

$startup = [Environment]::GetFolderPath('Startup')
Copy-Item $destinoVbs "$startup\\iniciar_worker_caixa1_invisivel.vbs" -Force

Write-Host "Iniciando worker unico em segundo plano..." -ForegroundColor Yellow
Start-Process "wscript.exe" "$destinoVbs"
Start-Sleep -Seconds 2
if (Test-Path "$pasta\\worker.log") {
  Write-Host "Ultimas linhas de C:\\CoisasDaRoca\\worker.log:" -ForegroundColor Cyan
  Get-Content "$pasta\\worker.log" -Tail 6
}

Write-Host ""
Write-Host "=================================================================" -ForegroundColor Green
Write-Host " [SUCESSO] Worker da Bematech MP-100S TH instalado no Caixa 1!" -ForegroundColor Green
Write-Host " O worker ja esta rodando em segundo plano e vai iniciar" -ForegroundColor Green
Write-Host " automaticamente sempre que o computador for ligado." -ForegroundColor Green
Write-Host "=================================================================" -ForegroundColor Green
`;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  return res.send(scriptInstalador);
});

app.get('/worker-caixa1.ps1', (req, res) => {
  const candidatos = [
    path.resolve(__dirname, '../../scripts/worker_impressao_caixa1.ps1'),
    path.resolve(__dirname, '../scripts/worker_impressao_caixa1.ps1'),
    path.resolve(__dirname, './worker_impressao_caixa1.ps1'),
    path.resolve(__dirname, '../worker_impressao_caixa1.ps1'),
    path.resolve(__dirname, 'worker_impressao_caixa1.ps1'),
  ];
  const workerFile = candidatos.find((p) => fs.existsSync(p));
  if (workerFile) {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    return res.sendFile(workerFile);
  }
  return res.status(404).send('# Arquivo worker_impressao_caixa1.ps1 não encontrado no servidor');
});

app.post('/api/produtos/sync', autenticarWorkerInterno, async (req, res) => {
  try {
    const { produtos } = req.body || {};
    if (!produtos || !Array.isArray(produtos)) {
      return res.status(400).json({ error: 'Array "produtos" é obrigatório no corpo da requisição.' });
    }
    if (!produtosService || typeof produtosService.atualizarCatalogoSgm !== 'function') {
      return res.status(500).json({ error: 'produtosService indisponível no servidor' });
    }
    const resultado = await produtosService.atualizarCatalogoSgm(produtos);
    console.log(`[API /api/produtos/sync] Sincronização concluída: ${resultado.totalRecebidos} produtos recebidos, ${resultado.atualizadosDb} atualizados no Supabase.`);
    return res.status(200).json(resultado);
  } catch (err) {
    console.error('[API /api/produtos/sync] Erro ao sincronizar catálogo:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

app.get('/api/produtos/catalogo', autenticarWorkerInterno, (req, res) => {
  try {
    if (!produtosService) return res.status(500).json({ error: 'produtosService indisponível' });
    const lista = produtosService.carregarCatalogo(true);
    return res.status(200).json({
      total: lista.length,
      primeirosItens: lista.slice(0, 10),
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/conversa/despausar', autenticarWorkerInterno, async (req, res) => {
  const { telefone } = req.body || {};
  if (telefone) {
    const limpo = String(telefone).trim();
    await redisService.removerPausa(limpo);
    await redisService.removerPausa(limpo.replace(/\D/g, ''));
    return res.json({ ok: true, mensagem: `Conversa ${limpo} despausada com sucesso.` });
  }
  res.status(400).json({ error: 'Telefone obrigatório' });
});

app.post('/api/conversa/religar-tudo', autenticarWorkerInterno, async (req, res) => {
  try {
    pausaGlobalMemoria = false;
    if (redisService.definirPausaGlobal) await redisService.definirPausaGlobal(false);
    let totalPausas = 0;
    const redis = redisService.obterClienteRedis ? redisService.obterClienteRedis() : null;
    if (redis && typeof redis.keys === 'function') {
      const chaves = await redis.keys('pausa:*');
      if (chaves && chaves.length > 0) {
        await redis.del(...chaves);
        totalPausas = chaves.length;
      }
    }
    console.log(`[app] 🟢 Automação religada para todas as conversas! Pausas limpas: ${totalPausas}`);
    return res.json({
      ok: true,
      mensagem: `Automação religada com sucesso! ${totalPausas} pausas removidas do Redis.`,
      pausasRemovidas: totalPausas,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/sessao/reset', autenticarWorkerInterno, async (req, res) => {
  const { telefone } = req.body || {};
  if (telefone) {
    const limpo = String(telefone).trim();
    const cleanDigits = limpo.replace(/\D/g, '');
    await redisService.limparSessao(limpo);
    if (cleanDigits && cleanDigits !== limpo) {
      await redisService.limparSessao(cleanDigits);
    }
    await redisService.removerPausa(limpo);
    if (cleanDigits && cleanDigits !== limpo) {
      await redisService.removerPausa(cleanDigits);
    }
    if (typeof redisService.limparPreviaResumoPendente === 'function') {
      await redisService.limparPreviaResumoPendente(limpo);
      if (cleanDigits && cleanDigits !== limpo) {
        await redisService.limparPreviaResumoPendente(cleanDigits);
      }
    }
    return res.json({ ok: true, mensagem: `Sessão e pausa de ${limpo} resetadas com sucesso.` });
  }
  res.status(400).json({ error: 'Telefone obrigatório' });
});

app.get('/api/automacao/status', async (req, res) => {
  const pausado = await sincronizarPausaGlobal();
  const campanhasAutoAtivas = typeof redisService.obterModoCampanhaAuto === 'function'
    ? await redisService.obterModoCampanhaAuto()
    : false;
  res.json({
    pausado,
    campanhasAutoAtivas,
    modoOperacao: 'GREETING_ESCUTADORA_V3',
    motivo: process.env.AUTOMACOES_PAUSADAS === 'true' ? 'Variavel AUTOMACOES_PAUSADAS' : (pausado ? 'Pausa Manual / Boot Seguro' : 'Ativo'),
    timestamp: new Date().toISOString(),
  });
});

app.post('/api/automacao/pausar', autenticarWorkerInterno, async (req, res) => {
  pausaGlobalMemoria = true;
  if (redisService.definirPausaGlobal) await redisService.definirPausaGlobal(true);
  console.log('⏸️ [app] Automação PAUSADA GLOBALMENTE via endpoint /api/automacao/pausar');
  res.json({ ok: true, pausado: true, mensagem: 'Automação de atendimento pausada globalmente.' });
});

app.post('/api/automacao/ativar', autenticarWorkerInterno, async (req, res) => {
  pausaGlobalMemoria = false;
  if (redisService.definirPausaGlobal) await redisService.definirPausaGlobal(false);
  console.log('▶️ [app] Automação ATIVADA GLOBALMENTE via endpoint /api/automacao/ativar');
  res.json({ ok: true, pausado: false, mensagem: 'Automação de atendimento ativada com sucesso.' });
});

app.use('/api/gestor', criarRotasGestorWhatsapp({
  db,
  redisService,
  whatsappAdapter,
  disparoHumanizadoService,
  produtosService,
  executarFechamentoExpediente,
  sincronizarPausaGlobal,
  setPausaGlobal: async (pausado) => {
    pausaGlobalMemoria = Boolean(pausado);
    if (redisService.definirPausaGlobal) {
      await redisService.definirPausaGlobal(pausaGlobalMemoria);
    }
  },
  obterPollersAtivos,
  campanhasCatalogo,
}));

app.get('/health', async (req, res) => {
  const automacaoPausada = await sincronizarPausaGlobal();
  const campanhasAutoAtivas = typeof redisService.obterModoCampanhaAuto === 'function'
    ? await redisService.obterModoCampanhaAuto()
    : false;
  res.status(200).json({
    status: 'online',
    loja: process.env.NOME_LOJA || 'Açougue e Mercearia Coisas da Roça',
    modoOperacao: 'GREETING_ESCUTADORA_V3',
    redisConectado: redisService.isRedisConectado(),
    automacaoPausada,
    campanhasAutoAtivas,
    timestamp: new Date().toISOString(),
  });
});

if (require.main === module) {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`[Coisas da Roça] Servidor de atendimento rodando 24/7 em http://0.0.0.0:${PORT}`);
    setTimeout(() => {
      sincronizarMapaLidsEmSegundoPlano().catch(() => {});
    }, 15000).unref();
  });
}

app.resolverAtalhoEmojiComando = resolverAtalhoEmojiComando;
app.decidirAcaoFigurinhaConfirmacao = decidirAcaoFigurinhaConfirmacao;

module.exports = app;
