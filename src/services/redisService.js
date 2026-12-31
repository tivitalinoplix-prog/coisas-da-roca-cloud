const Redis = require('ioredis');

const REDIS_URL = process.env.REDIS_URL || process.env.REDIS_PRIVATE_URL || '';

const TTL_SESSAO_SEG = 36 * 60 * 60; // 36 horas (cobre pedidos feitos à noite)
const TTL_BUFFER_SEG = 60; // 60 segundos
const TTL_PAUSA_PADRAO_SEG = Number(process.env.PAUSA_HUMANA_MINUTOS || 30) * 60; // 30 minutos
const TTL_DEDUP_SEG = 5 * 60; // 5 minutos
const TTL_FALTAS_SEG = 24 * 60 * 60; // 24 horas
const TTL_LID_MAP_SEG = 30 * 24 * 60 * 60; // 30 dias
const TTL_VISION_PENDENTE_SEG = 10 * 60; // 10 minutos
const TTL_PEDIDO_ATIVO_SEG = 24 * 60 * 60; // 24 horas
const TTL_LOCK_SEG = 30; // 30 segundos
const TTL_GREETING_SEG = 26 * 60 * 60; // 26 horas (cobre dia civil BRT com margem)
const TTL_OFERTA_RELAMPAGO_SEG = 12 * 60 * 60; // 12 horas
const TTL_CAMPANHA_PROGRAMADA_SEG = 7 * 24 * 60 * 60; // 7 dias
const TTL_ENCARTE_MONTAGEM_SEG = 10 * 60; // 10 minutos para enviar várias fotos do encarte
const TTL_DISPAROS_DIA_SEG = 48 * 60 * 60; // 48 horas
const TTL_ABORTAR_CAMPANHA_SEG = 60 * 60; // 1 hora
const TTL_CAMPANHA_CLIENTE_SEG = 24 * 60 * 60; // 24 horas
const TTL_RESUMO_PENDENTE_SEG = 24 * 60 * 60; // 24 horas
const TTL_ENDERECO_CLIENTE_SEG = 90 * 24 * 60 * 60; // 90 dias
const HISTORICO_MAX_TURNOS = 40;

let redisClient = null;
let redisConectado = false;

const memSessoes = new Map();
const memBuffers = new Map();
const memPausas = new Map();
const memDedup = new Map();
const memFaltas = new Set();
const memPrecosOverride = new Map();
const memLidMap = new Map();
const memVisionPendente = new Map();
const memPedidosAtivos = new Map();
const memLocks = new Map();
const memGreetings = new Map();
const memDisparosDia = new Map();
const memCacheJson = new Map();
let memAbortarCampanha = { valor: false, expiraEm: 0, persistidoRedis: false };
let memCampanhasAutoAtivas = false; // Padrão de segurança: campanhas automáticas DESLIGADAS no boot

if (REDIS_URL) {
  try {
    redisClient = new Redis(REDIS_URL, {
      maxRetriesPerRequest: 2,
      enableReadyCheck: true,
      retryStrategy(times) {
        return Math.min(times * 500, 5000);
      },
      tls: REDIS_URL.startsWith('rediss://') ? { rejectUnauthorized: false } : undefined,
    });

    redisClient.on('ready', () => {
      redisConectado = true;
      console.log('[Redis] Conectado e pronto para operação.');
    });

    redisClient.on('error', (err) => {
      redisConectado = false;
      console.warn('[Redis] Erro de conexão (usando fallback seguro):', err.message);
    });

    redisClient.on('close', () => {
      redisConectado = false;
    });
  } catch (err) {
    console.warn('[Redis] Falha ao inicializar ioredis:', err.message);
    redisClient = null;
  }
} else {
  console.warn('[Redis] REDIS_URL não definida. Operando em fallback em memória até configurar o Redis.');
}

function isRedisConectado() {
  return Boolean(redisClient && redisConectado);
}

function clonarValor(val) {
  if (val && typeof val === 'object') {
    try {
      return JSON.parse(JSON.stringify(val));
    } catch (_) {
      return val;
    }
  }
  return val;
}

function normalizarDigitosTelefone(telefone) {
  return String(telefone || '').replace(/\D/g, '');
}

function obterDataHojeBRT() {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const get = (type) => parts.find((p) => p.type === type)?.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

async function salvarJsonComTtl(key, valor, ttlSeg, logLabel) {
  let persistidoRedis = false;

  if (isRedisConectado()) {
    try {
      const serializado = typeof valor === 'string' ? valor : JSON.stringify(valor);
      await redisClient.set(key, serializado, 'EX', ttlSeg);
      persistidoRedis = true;
    } catch (err) {
      console.warn(`[Redis] Erro ao salvar ${logLabel}:`, err.message);
    }
  }

  memCacheJson.set(key, {
    dados: clonarValor(valor),
    expiraEm: Date.now() + ttlSeg * 1000,
    persistidoRedis,
  });
  return true;
}

async function obterJsonComTtl(key, logLabel) {
  const local = memCacheJson.get(key);

  if (isRedisConectado()) {
    try {
      const raw = await redisClient.get(key);
      if (raw) {
        try {
          return JSON.parse(raw);
        } catch (_) {
          return raw;
        }
      }
      if (!local || local.persistidoRedis) {
        memCacheJson.delete(key);
        return null;
      }
    } catch (err) {
      console.warn(`[Redis] Erro ao ler ${logLabel}:`, err.message);
    }
  }

  if (local && local.expiraEm > Date.now()) {
    return clonarValor(local.dados);
  }
  memCacheJson.delete(key);
  return null;
}

async function removerChaveJson(key, logLabel) {
  memCacheJson.delete(key);

  if (isRedisConectado()) {
    try {
      await redisClient.del(key);
    } catch (err) {
      console.warn(`[Redis] Erro ao limpar ${logLabel}:`, err.message);
    }
  }
}

function criarSessaoVazia() {
  return {
    clienteNome: '',
    itens: [],
    endereco: '',
    bairro: '',
    forma_pagamento: '',
    troco_para: null,
    etapa: 'INICIO',
    boasVindasEnviada: false,
    ultimoPedidoImpressoEm: 0,
    ultimoPedidoId: '',
    historico: [],
    atualizadoEm: new Date().toISOString(),
  };
}

async function adquirirLock(chave, ttlSeg = TTL_LOCK_SEG) {
  if (!chave) return true;
  const key = `lock:${chave}`;

  if (isRedisConectado()) {
    try {
      const ok = await redisClient.set(key, '1', 'EX', ttlSeg, 'NX');
      return ok === 'OK';
    } catch (err) {
      console.warn('[Redis] Erro ao adquirir lock:', err.message);
    }
  }

  const agora = Date.now();
  const exp = memLocks.get(key) || 0;
  if (exp > agora) return false;
  memLocks.set(key, agora + ttlSeg * 1000);
  return true;
}

async function liberarLock(chave) {
  if (!chave) return;
  const key = `lock:${chave}`;
  memLocks.delete(key);

  if (isRedisConectado()) {
    try {
      await redisClient.del(key);
    } catch (err) {
      console.warn('[Redis] Erro ao liberar lock:', err.message);
    }
  }
}

async function obterSessao(chave) {
  if (!chave) return criarSessaoVazia();
  const key = `sessao:${chave}`;

  if (isRedisConectado()) {
    try {
      const raw = await redisClient.get(key);
      if (raw) {
        return { ...criarSessaoVazia(), ...JSON.parse(raw) };
      }
    } catch (err) {
      console.warn('[Redis] Erro ao ler sessão:', err.message);
    }
  }

  const local = memSessoes.get(key);
  if (local && local.expiraEm > Date.now()) {
    return { ...criarSessaoVazia(), ...local.dados };
  }
  return criarSessaoVazia();
}

async function salvarSessao(chave, sessao) {
  if (!chave || !sessao) return;
  const key = `sessao:${chave}`;
  const payload = {
    ...criarSessaoVazia(),
    ...sessao,
    historico: Array.isArray(sessao.historico) ? sessao.historico.slice(-HISTORICO_MAX_TURNOS) : [],
    atualizadoEm: new Date().toISOString(),
  };

  memSessoes.set(key, { dados: payload, expiraEm: Date.now() + TTL_SESSAO_SEG * 1000 });

  if (isRedisConectado()) {
    try {
      await redisClient.set(key, JSON.stringify(payload), 'EX', TTL_SESSAO_SEG);
    } catch (err) {
      console.warn('[Redis] Erro ao salvar sessão:', err.message);
    }
  }
}

async function limparSessao(chave) {
  if (!chave) return;
  const key = `sessao:${chave}`;
  memSessoes.delete(key);

  if (isRedisConectado()) {
    try {
      await redisClient.del(key);
    } catch (err) {
      console.warn('[Redis] Erro ao limpar sessão:', err.message);
    }
  }
}

async function adicionarTurnoHistoricoSilencioso(chave, turno = {}) {
  if (!chave || !turno || typeof turno !== 'object') return [];
  const {
    role = 'user',
    content = '',
    nomeAutor = '',
    tipo = 'texto',
    timestamp = Date.now(),
  } = turno;

  const conteudoStr = String(content ?? '').trim();
  const sessao = await obterSessao(chave);
  const historicoAtual = Array.isArray(sessao.historico) ? [...sessao.historico] : [];

  if (!conteudoStr) {
    return historicoAtual.slice(-HISTORICO_MAX_TURNOS);
  }

  historicoAtual.push({
    role,
    content: conteudoStr,
    nomeAutor: nomeAutor ? String(nomeAutor) : '',
    tipo: tipo ? String(tipo) : 'texto',
    timestamp: timestamp || Date.now(),
  });

  sessao.historico = historicoAtual.slice(-HISTORICO_MAX_TURNOS);
  if (nomeAutor && role === 'user' && !sessao.clienteNome) {
    sessao.clienteNome = String(nomeAutor);
  }
  await salvarSessao(chave, sessao);
  return sessao.historico;
}

async function obterHistoricoSilencioso(chave) {
  if (!chave) return [];
  const sessao = await obterSessao(chave);
  return Array.isArray(sessao.historico) ? sessao.historico : [];
}

async function salvarPreviaResumoPendente(chave, dadosPedidoJson) {
  if (!chave || !dadosPedidoJson) return false;
  let dados = dadosPedidoJson;
  if (typeof dadosPedidoJson === 'string') {
    try {
      dados = JSON.parse(dadosPedidoJson);
    } catch (_) {
      dados = dadosPedidoJson;
    }
  }
  return salvarJsonComTtl(
    `resumo_pendente:${chave}`,
    dados,
    TTL_RESUMO_PENDENTE_SEG,
    'resumo_pendente'
  );
}

async function obterPreviaResumoPendente(chave) {
  if (!chave) return null;
  return obterJsonComTtl(`resumo_pendente:${chave}`, 'resumo_pendente');
}

async function limparPreviaResumoPendente(chave) {
  if (!chave) return;
  await removerChaveJson(`resumo_pendente:${chave}`, 'resumo_pendente');
}

async function salvarUltimoPedidoImpressoCliente(chavesOuUnica, dadosPedido, ttlSeg = 1800) {
  if (!dadosPedido || typeof dadosPedido !== 'object') return false;
  const ids = expandirChavesGreeting(chavesOuUnica);
  if (!ids.length) return false;
  const ttl = Math.max(60, Number(ttlSeg) || 1800);
  for (const id of ids) {
    await salvarJsonComTtl(`ultimo_pedido_impresso:${id}`, dadosPedido, ttl, 'ultimo_pedido_impresso');
  }
  return true;
}

async function obterUltimoPedidoImpressoCliente(chavesOuUnica) {
  const ids = expandirChavesGreeting(chavesOuUnica);
  for (const id of ids) {
    const salvo = await obterJsonComTtl(`ultimo_pedido_impresso:${id}`, 'ultimo_pedido_impresso');
    if (salvo && typeof salvo === 'object') return salvo;
  }
  return null;
}

async function limparUltimoPedidoImpressoCliente(chavesOuUnica) {
  const ids = expandirChavesGreeting(chavesOuUnica);
  for (const id of ids) {
    await removerChaveJson(`ultimo_pedido_impresso:${id}`, 'ultimo_pedido_impresso');
  }
}

async function marcarPedidoImpressoNaSessao(chavesOuUnica, pedidoId = '', timestamp = Date.now()) {
  const lista = Array.from(
    new Set((Array.isArray(chavesOuUnica) ? chavesOuUnica : [chavesOuUnica]).filter(Boolean).map((c) => String(c).trim()))
  );
  for (const chave of lista) {
    const sessao = await obterSessao(chave);
    sessao.ultimoPedidoImpressoEm = Number(timestamp) || Date.now();
    if (pedidoId) sessao.ultimoPedidoId = String(pedidoId);
    await salvarSessao(chave, sessao);
  }
}

async function salvarEnderecoCliente(chavesOuUnica, endereco) {
  const endLimpo = String(endereco || '').trim();
  if (!endLimpo || endLimpo.length < 6) return false;
  const ids = expandirChavesGreeting(chavesOuUnica);
  if (!ids.length) return false;

  const payload = {
    endereco: endLimpo,
    atualizadoEm: new Date().toISOString(),
  };
  for (const id of ids) {
    await salvarJsonComTtl(`endereco_cliente:${id}`, payload, TTL_ENDERECO_CLIENTE_SEG, 'endereco_cliente');
  }
  return true;
}

async function obterEnderecoCliente(chavesOuUnica) {
  const ids = expandirChavesGreeting(chavesOuUnica);
  for (const id of ids) {
    const salvo = await obterJsonComTtl(`endereco_cliente:${id}`, 'endereco_cliente');
    const end = typeof salvo === 'string' ? salvo : salvo?.endereco;
    if (end && String(end).trim().length >= 6) {
      return String(end).trim();
    }
  }
  return null;
}

function expandirChavesGreeting(chavesOuUnica) {
  const entrada = Array.isArray(chavesOuUnica) ? chavesOuUnica : [chavesOuUnica];
  const ids = new Set();

  for (const raw of entrada) {
    const str = String(raw || '').trim();
    if (!str) continue;

    if (/^lid:/i.test(str) || /@lid$/i.test(str)) {
      const digLid = str.replace(/^lid:/i, '').split('@')[0].replace(/\D/g, '');
      if (digLid) ids.add(`lid:${digLid}`);
      continue;
    }

    const semDominio = str.replace(/@.*$/, '');
    const digitos = semDominio.replace(/\D/g, '');
    if (digitos.length >= 10) {
      ids.add(digitos);
      if ((digitos.length === 10 || digitos.length === 11) && !digitos.startsWith('55')) {
        ids.add(`55${digitos}`);
      } else if ((digitos.length === 12 || digitos.length === 13) && digitos.startsWith('55')) {
        ids.add(digitos.slice(2));
      }
    } else if (semDominio.trim()) {
      ids.add(semDominio.trim().toLowerCase());
    }
  }

  return Array.from(ids);
}

async function registrarGreeting(chavesOuUnica, ttlSeg = TTL_GREETING_SEG) {
  const ids = expandirChavesGreeting(chavesOuUnica);
  if (ids.length === 0) return false;
  const dataBRT = obterDataHojeBRT();
  const ttl = Math.max(1, Number(ttlSeg) || TTL_GREETING_SEG);
  const expiraEm = Date.now() + ttl * 1000;

  for (const id of ids) {
    const key = `greeting:${dataBRT}:${id}`;
    let persistidoRedis = false;

    if (isRedisConectado()) {
      try {
        await redisClient.set(key, '1', 'EX', ttl);
        persistidoRedis = true;
      } catch (err) {
        console.warn('[Redis] Erro ao registrar greeting:', err.message);
      }
    }

    memGreetings.set(key, {
      expiraEm,
      persistidoRedis,
    });
  }
  return true;
}

async function verificarGreeting(chavesOuUnica) {
  const ids = expandirChavesGreeting(chavesOuUnica);
  if (ids.length === 0) return false;
  const dataBRT = obterDataHojeBRT();
  const agora = Date.now();

  for (const id of ids) {
    const chavesCandidatas = [`greeting:${dataBRT}:${id}`, `greeting:${id}`];
    for (const key of chavesCandidatas) {
      const local = memGreetings.get(key);

      if (isRedisConectado()) {
        try {
          const val = await redisClient.get(key);
          if (val === '1') return true;
          if (!local || local.persistidoRedis) {
            memGreetings.delete(key);
            continue;
          }
        } catch (err) {
          console.warn('[Redis] Erro ao verificar greeting:', err.message);
        }
      }

      if (local && local.expiraEm > agora) return true;
      memGreetings.delete(key);
    }
  }

  return false;
}

async function reservarGreetingAtomico(chavesOuUnica, ttlSeg = TTL_GREETING_SEG) {
  const ids = expandirChavesGreeting(chavesOuUnica);
  if (ids.length === 0) return true;
  const dataBRT = obterDataHojeBRT();
  const ttl = Math.max(1, Number(ttlSeg) || TTL_GREETING_SEG);
  const agora = Date.now();
  const expiraEm = agora + ttl * 1000;
  const keys = ids.map((id) => `greeting:${dataBRT}:${id}`);

  // 1. Trava síncrona em memória ANTES de qualquer await (elimina race condition no mesmo processo)
  for (const id of ids) {
    const kDia = `greeting:${dataBRT}:${id}`;
    const kLeg = `greeting:${id}`;
    const locDia = memGreetings.get(kDia);
    const locLeg = memGreetings.get(kLeg);
    if ((locDia && locDia.expiraEm > agora) || (locLeg && locLeg.expiraEm > agora)) {
      return false;
    }
  }
  for (const key of keys) {
    memGreetings.set(key, { expiraEm, persistidoRedis: false });
  }

  // 2. Reserva atômica SET NX no Redis (elimina race condition entre múltiplas réplicas)
  if (isRedisConectado()) {
    let jaExistia = false;
    for (const key of keys) {
      try {
        const res = await redisClient.set(key, '1', 'EX', ttl, 'NX');
        if (res === null) {
          jaExistia = true;
        }
        memGreetings.set(key, { expiraEm, persistidoRedis: true });
      } catch (err) {
        console.warn('[Redis] Erro ao reservar greeting atômico:', err.message);
      }
    }
    if (jaExistia) {
      // Sincroniza todas as chaves aliased no Redis para bloquear futuros aliases
      for (const key of keys) {
        redisClient.set(key, '1', 'EX', ttl).catch(() => {});
      }
      return false;
    }
  }

  return true;
}

async function salvarOfertaRelampago(ofertaObj) {
  if (!ofertaObj || typeof ofertaObj !== 'object') return false;
  const copiaSegura = { ...ofertaObj };
  // Proteção Redis: evita gravar base64 de vídeo gigante (>4MB) se já temos videoUrl ou videoObj para refresh
  if (
    typeof copiaSegura.base64Video === 'string' &&
    copiaSegura.base64Video.length > 4 * 1024 * 1024 &&
    (copiaSegura.videoUrl || copiaSegura.videoObj)
  ) {
    copiaSegura.base64Video = null;
  }
  return salvarJsonComTtl(
    'config:oferta_relampago',
    copiaSegura,
    TTL_OFERTA_RELAMPAGO_SEG,
    'oferta_relampago'
  );
}

async function obterOfertaRelampago() {
  return obterJsonComTtl('config:oferta_relampago', 'oferta_relampago');
}

async function salvarCampanhaProgramada(campanhaObj) {
  if (!campanhaObj || typeof campanhaObj !== 'object') return false;
  return salvarJsonComTtl(
    'config:campanha_programada',
    campanhaObj,
    TTL_CAMPANHA_PROGRAMADA_SEG,
    'campanha_programada'
  );
}

async function obterCampanhaProgramada() {
  return obterJsonComTtl('config:campanha_programada', 'campanha_programada');
}

async function limparCampanhaProgramada() {
  memCacheJson.delete('campanha_programada');
  if (isRedisConectado()) {
    try {
      await redisClient.del('config:campanha_programada');
    } catch (_) {}
  }
  return true;
}

async function definirModoMontagemEncarte(autorKey, ativo = true, ttlSeg = TTL_ENCARTE_MONTAGEM_SEG) {
  const chave = `encarte_montagem:${String(autorKey || 'default').trim()}`;
  const redisKey = `config:${chave}`;
  if (!ativo) {
    memCacheJson.delete(chave);
    if (isRedisConectado()) {
      try {
        await redisClient.del(redisKey);
      } catch (_) {}
    }
    return false;
  }
  return salvarJsonComTtl(redisKey, { ativo: true, atualizadoEm: Date.now() }, ttlSeg, chave);
}

async function isModoMontagemEncarteAtivo(autorKey) {
  const chave = `encarte_montagem:${String(autorKey || 'default').trim()}`;
  const redisKey = `config:${chave}`;
  const reg = await obterJsonComTtl(redisKey, chave);
  return Boolean(reg && reg.ativo);
}

async function adquirirLockCampanhaProgramada(ttlSeg = 3600) {
  return adquirirLock('__campanha_programada__', ttlSeg);
}

async function liberarLockCampanhaProgramada() {
  return liberarLock('__campanha_programada__');
}

let ultimoWriteHeartbeatRedisMs = 0;
const INTERVALO_SYNC_HEARTBEAT_REDIS_MS = 5 * 60 * 1000; // 1x a cada 5 min no Redis (monitor checa de 5 em 5; alerta só após 20 min sem sinal)

async function registrarHeartbeatImpressao(meta = {}) {
  const agora = Date.now();
  const payload = {
    host: String(meta.host || 'DESKTOP-CAIXA'),
    printer: String(meta.printer || 'MP-100S TH'),
    version: String(meta.version || ''),
    ip: String(meta.ip || ''),
    ultimoPingMs: agora,
    ultimoPingIso: new Date(agora).toISOString(),
  };
  // Sempre atualiza memória local (zero custo e imune a limite do Upstash)
  memCacheJson.set('monitor:impressora_heartbeat', {
    dados: clonarValor(payload),
    expiraEm: agora + 24 * 60 * 60 * 1000,
    persistidoRedis: false,
  });
  if (agora - ultimoWriteHeartbeatRedisMs >= INTERVALO_SYNC_HEARTBEAT_REDIS_MS) {
    ultimoWriteHeartbeatRedisMs = agora;
    return salvarJsonComTtl('monitor:impressora_heartbeat', payload, 24 * 60 * 60, 'impressora_heartbeat');
  }
  return true;
}

async function obterHeartbeatImpressao() {
  const local = memCacheJson.get('monitor:impressora_heartbeat');
  if (local && local.expiraEm > Date.now() && local.dados) {
    return clonarValor(local.dados);
  }
  return obterJsonComTtl('monitor:impressora_heartbeat', 'impressora_heartbeat');
}

async function salvarEstadoAlertaImpressora(estado = {}) {
  return salvarJsonComTtl('monitor:impressora_alerta', estado, 24 * 60 * 60, 'impressora_alerta');
}

async function obterEstadoAlertaImpressora() {
  return obterJsonComTtl('monitor:impressora_alerta', 'impressora_alerta');
}

async function incrementarDisparosDiaRedis(qtd = 1) {
  const key = `disparos_dia:${obterDataHojeBRT()}`;
  const parsed = Number(qtd);
  const inc = Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0;

  const agora = Date.now();
  const local = memDisparosDia.get(key);
  const baseLocal = local && local.expiraEm > agora ? local.total : 0;

  if (isRedisConectado()) {
    try {
      const novoTotal = inc > 0
        ? Number(await redisClient.incrby(key, inc))
        : Number((await redisClient.get(key)) || 0);
      await redisClient.expire(key, TTL_DISPAROS_DIA_SEG);
      const totalSeguro = Number.isFinite(novoTotal) ? novoTotal : baseLocal + inc;
      memDisparosDia.set(key, {
        total: totalSeguro,
        expiraEm: agora + TTL_DISPAROS_DIA_SEG * 1000,
        persistidoRedis: true,
      });
      return totalSeguro;
    } catch (err) {
      console.warn('[Redis] Erro ao incrementar disparos_dia:', err.message);
    }
  }

  const novoLocal = baseLocal + inc;
  memDisparosDia.set(key, {
    total: novoLocal,
    expiraEm: agora + TTL_DISPAROS_DIA_SEG * 1000,
    persistidoRedis: false,
  });
  return novoLocal;
}

async function obterDisparosDiaRedis() {
  const key = `disparos_dia:${obterDataHojeBRT()}`;
  const local = memDisparosDia.get(key);

  if (isRedisConectado()) {
    try {
      const val = await redisClient.get(key);
      if (val !== null && val !== undefined) {
        const num = Number(val);
        return Number.isFinite(num) && num >= 0 ? num : 0;
      }
      if (!local || local.persistidoRedis) {
        memDisparosDia.delete(key);
        return 0;
      }
    } catch (err) {
      console.warn('[Redis] Erro ao ler disparos_dia:', err.message);
    }
  }

  if (local && local.expiraEm > Date.now()) {
    return Number(local.total) || 0;
  }
  memDisparosDia.delete(key);
  return 0;
}

async function definirAbortarCampanha(abortar) {
  const ativo = Boolean(abortar);
  let persistidoRedis = false;

  if (isRedisConectado()) {
    try {
      if (ativo) {
        await redisClient.set('campanha:abortar', '1', 'EX', TTL_ABORTAR_CAMPANHA_SEG);
      } else {
        await redisClient.del('campanha:abortar');
      }
      persistidoRedis = true;
    } catch (err) {
      console.warn('[Redis] Erro ao definir campanha:abortar:', err.message);
    }
  }

  memAbortarCampanha = ativo
    ? { valor: true, expiraEm: Date.now() + TTL_ABORTAR_CAMPANHA_SEG * 1000, persistidoRedis }
    : { valor: false, expiraEm: 0, persistidoRedis };

  return ativo;
}

async function verificarAbortarCampanha() {
  if (isRedisConectado()) {
    try {
      const val = await redisClient.get('campanha:abortar');
      if (val === '1' || val === 'true') return true;
      if (!memAbortarCampanha.valor || memAbortarCampanha.persistidoRedis) {
        memAbortarCampanha = { valor: false, expiraEm: 0, persistidoRedis: true };
        return false;
      }
    } catch (err) {
      console.warn('[Redis] Erro ao verificar campanha:abortar:', err.message);
    }
  }

  if (memAbortarCampanha.valor && memAbortarCampanha.expiraEm > Date.now()) {
    return true;
  }
  memAbortarCampanha = { valor: false, expiraEm: 0, persistidoRedis: false };
  return false;
}

async function definirModoCampanhaAuto(ativo) {
  const desejado = process.env.CAMPANHAS_AUTO_ATIVAS === 'false' ? false : Boolean(ativo);
  memCampanhasAutoAtivas = desejado;
  const valor = desejado ? '1' : '0';

  if (isRedisConectado()) {
    try {
      await redisClient.set('config:campanhas_auto_ativas', valor);
    } catch (err) {
      console.warn('[Redis] Erro ao salvar config:campanhas_auto_ativas:', err.message);
    }
  }
  return memCampanhasAutoAtivas;
}

async function obterModoCampanhaAuto() {
  if (process.env.CAMPANHAS_AUTO_ATIVAS === 'false') return false;
  if (isRedisConectado()) {
    try {
      const val = await redisClient.get('config:campanhas_auto_ativas');
      if (val === '1' || val === 'true') {
        memCampanhasAutoAtivas = true;
        return true;
      }
      memCampanhasAutoAtivas = false;
      return false;
    } catch (err) {
      console.warn('[Redis] Erro ao ler config:campanhas_auto_ativas:', err.message);
    }
  }
  return memCampanhasAutoAtivas;
}

async function marcarCampanhaEnviadaCliente(telefone, tipoCoorte = 'GERAL') {
  const cleanDigits = normalizarDigitosTelefone(telefone);
  if (!cleanDigits) return false;
  const payload = {
    telefone: cleanDigits,
    tipoCoorte: String(tipoCoorte || 'GERAL'),
    enviadoEm: new Date().toISOString(),
  };
  return salvarJsonComTtl(
    `campanha_cliente:${cleanDigits}`,
    payload,
    TTL_CAMPANHA_CLIENTE_SEG,
    'campanha_cliente'
  );
}

async function obterCampanhaEnviadaCliente(telefone) {
  const cleanDigits = normalizarDigitosTelefone(telefone);
  if (!cleanDigits) return null;
  return obterJsonComTtl(`campanha_cliente:${cleanDigits}`, 'campanha_cliente');
}

async function adicionarBufferMensagem(chave, payloadMsg) {
  if (!chave || !payloadMsg) return;
  const key = `buffer:${chave}`;
  const serializado = JSON.stringify(payloadMsg);

  if (isRedisConectado()) {
    try {
      await redisClient.rpush(key, serializado);
      await redisClient.expire(key, TTL_BUFFER_SEG);
      return;
    } catch (err) {
      console.warn('[Redis] Erro ao adicionar no buffer:', err.message);
    }
  }

  const lista = memBuffers.get(key) || [];
  lista.push(payloadMsg);
  memBuffers.set(key, lista);
}

async function consumirBufferMensagens(chave) {
  if (!chave) return [];
  const key = `buffer:${chave}`;

  if (isRedisConectado()) {
    try {
      const multi = redisClient.multi();
      multi.lrange(key, 0, -1);
      multi.del(key);
      const resultados = await multi.exec();
      const itensBrutos = resultados?.[0]?.[1] || [];
      if (Array.isArray(itensBrutos) && itensBrutos.length > 0) {
        return itensBrutos.map((s) => JSON.parse(s));
      }
    } catch (err) {
      console.warn('[Redis] Erro ao consumir buffer:', err.message);
    }
  }

  const local = memBuffers.get(key) || [];
  memBuffers.delete(key);
  return local;
}

function isNumeroTestador(chave = '') {
  const cleanPhone = String(chave || '').replace(/\D/g, '');
  if (!cleanPhone) return false;
  if (
    cleanPhone.includes('998586180') ||
    cleanPhone.includes('173679971422247') ||
    cleanPhone.includes('148863600070757')
  ) {
    return true;
  }
  const envTestadores = String(process.env.TELEFONES_TESTADORES || '')
    .split(',')
    .map((s) => s.replace(/\D/g, ''))
    .filter(Boolean);
  return envTestadores.some((t) => cleanPhone.includes(t) || t.includes(cleanPhone));
}

async function ativarPausa(chave, segundos = TTL_PAUSA_PADRAO_SEG) {
  if (!chave || isNumeroTestador(chave)) return;
  const key = `pausa:${chave}`;
  const ttl = Math.max(60, Number(segundos) || TTL_PAUSA_PADRAO_SEG);

  memPausas.set(key, Date.now() + ttl * 1000);

  if (isRedisConectado()) {
    try {
      await redisClient.set(key, '1', 'EX', ttl);
    } catch (err) {
      console.warn('[Redis] Erro ao ativar pausa:', err.message);
    }
  }
}

async function estaEmPausa(chave) {
  if (!chave || isNumeroTestador(chave)) return false;
  const key = `pausa:${chave}`;

  if (isRedisConectado()) {
    try {
      const val = await redisClient.get(key);
      if (val === '1') return true;
      return false;
    } catch (err) {
      console.warn('[Redis] Erro ao checar pausa:', err.message);
    }
  }

  const expira = memPausas.get(key) || 0;
  if (expira > Date.now()) return true;
  memPausas.delete(key);
  return false;
}

async function removerPausa(chave) {
  if (!chave) return;
  const key = `pausa:${chave}`;
  memPausas.delete(key);

  if (isRedisConectado()) {
    try {
      await redisClient.del(key);
    } catch (err) {
      console.warn('[Redis] Erro ao remover pausa:', err.message);
    }
  }
}

async function verificarEDeduplicarMensagem(messageId, ttlSeg = TTL_DEDUP_SEG) {
  if (!messageId) return false;
  const key = `dedup:${messageId}`;

  if (isRedisConectado()) {
    try {
      const res = await redisClient.set(key, '1', 'EX', ttlSeg, 'NX');
      return res === null;
    } catch (err) {
      console.warn('[Redis] Erro na deduplicação:', err.message);
    }
  }

  const agora = Date.now();
  const exp = memDedup.get(key);
  if (exp && exp > agora) return true;
  memDedup.set(key, agora + ttlSeg * 1000);
  return false;
}

async function adicionarFalta(item) {
  const limpo = String(item || '').trim();
  if (!limpo) return;
  memFaltas.add(limpo);

  if (isRedisConectado()) {
    try {
      await redisClient.sadd('faltas_balcao', limpo);
      await redisClient.expire('faltas_balcao', TTL_FALTAS_SEG);
    } catch (err) {
      console.warn('[Redis] Erro ao adicionar falta:', err.message);
    }
  }
}

async function removerFalta(item) {
  const alvo = String(item || '').trim().toLowerCase();
  if (!alvo) return;

  for (const x of Array.from(memFaltas)) {
    if (x.toLowerCase().includes(alvo) || alvo.includes(x.toLowerCase())) {
      memFaltas.delete(x);
    }
  }

  if (isRedisConectado()) {
    try {
      const atuais = await redisClient.smembers('faltas_balcao');
      for (const x of atuais) {
        const xl = String(x).toLowerCase();
        if (xl === alvo || xl.includes(alvo) || alvo.includes(xl)) {
          await redisClient.srem('faltas_balcao', x);
        }
      }
    } catch (err) {
      console.warn('[Redis] Erro ao remover falta:', err.message);
    }
  }
}

async function listarFaltas() {
  if (isRedisConectado()) {
    try {
      const itens = await redisClient.smembers('faltas_balcao');
      return itens || [];
    } catch (err) {
      console.warn('[Redis] Erro ao listar faltas:', err.message);
    }
  }
  return Array.from(memFaltas);
}

async function salvarPrecoOverride(itemNome, precoValor) {
  const chave = String(itemNome || '').trim().toUpperCase();
  const preco = Number(String(precoValor).replace(',', '.'));
  if (!chave || !(preco > 0)) return false;

  memPrecosOverride.set(chave, preco);

  if (isRedisConectado()) {
    try {
      await redisClient.hset('precos_override', chave, String(preco));
      await redisClient.expire('precos_override', TTL_FALTAS_SEG);
    } catch (err) {
      console.warn('[Redis] Erro ao salvar override de preço:', err.message);
    }
  }
  return true;
}

async function listarPrecosOverride() {
  if (isRedisConectado()) {
    try {
      const raw = await redisClient.hgetall('precos_override');
      const out = {};
      for (const [k, v] of Object.entries(raw || {})) {
        out[k] = Number(v);
      }
      return out;
    } catch (err) {
      console.warn('[Redis] Erro ao listar overrides de preço:', err.message);
    }
  }

  const out = {};
  for (const [k, v] of memPrecosOverride.entries()) {
    out[k] = v;
  }
  return out;
}

async function salvarVisionPendente(telefone, payloadVision) {
  if (!telefone || !payloadVision) return;
  const key = `vision_pendente:${telefone}`;
  memVisionPendente.set(key, {
    dados: payloadVision,
    expiraEm: Date.now() + TTL_VISION_PENDENTE_SEG * 1000,
  });

  if (isRedisConectado()) {
    try {
      await redisClient.set(key, JSON.stringify(payloadVision), 'EX', TTL_VISION_PENDENTE_SEG);
    } catch (err) {
      console.warn('[Redis] Erro ao salvar vision_pendente:', err.message);
    }
  }
}

async function obterVisionPendente(telefone) {
  if (!telefone) return null;
  const key = `vision_pendente:${telefone}`;

  if (isRedisConectado()) {
    try {
      const raw = await redisClient.get(key);
      if (raw) return JSON.parse(raw);
    } catch (err) {
      console.warn('[Redis] Erro ao ler vision_pendente:', err.message);
    }
  }

  const local = memVisionPendente.get(key);
  if (local && local.expiraEm > Date.now()) return local.dados;
  memVisionPendente.delete(key);
  return null;
}

async function limparVisionPendente(telefone) {
  if (!telefone) return;
  const key = `vision_pendente:${telefone}`;
  memVisionPendente.delete(key);

  if (isRedisConectado()) {
    try {
      await redisClient.del(key);
    } catch (err) {
      console.warn('[Redis] Erro ao limpar vision_pendente:', err.message);
    }
  }
}

async function salvarPedidoAguardandoPesagem(codigoPedido, dadosPedido) {
  if (!codigoPedido || !dadosPedido) return;
  const codigoLimpo = String(codigoPedido).replace(/^PED-/i, '').trim();
  const key = `pedido_ativo:${codigoLimpo}`;

  memPedidosAtivos.set(key, {
    dados: dadosPedido,
    expiraEm: Date.now() + TTL_PEDIDO_ATIVO_SEG * 1000,
  });
  memPedidosAtivos.set('pedido_ativo:ULTIMO', {
    dados: dadosPedido,
    expiraEm: Date.now() + TTL_PEDIDO_ATIVO_SEG * 1000,
  });

  if (isRedisConectado()) {
    try {
      const str = JSON.stringify(dadosPedido);
      await redisClient.set(key, str, 'EX', TTL_PEDIDO_ATIVO_SEG);
      await redisClient.set('pedido_ativo:ULTIMO', str, 'EX', TTL_PEDIDO_ATIVO_SEG);
    } catch (err) {
      console.warn('[Redis] Erro ao salvar pedido_ativo:', err.message);
    }
  }
}

async function buscarPedidoAguardandoPesagem(codigoPedido = null) {
  const codigoLimpo = codigoPedido ? String(codigoPedido).replace(/^PED-/i, '').trim() : 'ULTIMO';
  const key = `pedido_ativo:${codigoLimpo}`;

  if (isRedisConectado()) {
    try {
      const raw = await redisClient.get(key);
      if (raw) return JSON.parse(raw);
    } catch (err) {
      console.warn('[Redis] Erro ao buscar pedido_ativo:', err.message);
    }
  }

  const local = memPedidosAtivos.get(key);
  if (local && local.expiraEm > Date.now()) return local.dados;
  return null;
}

async function salvarMapeamentoLid(lidKey, telefoneReal) {
  if (!lidKey || !telefoneReal) return;
  const key = `lid_map:${lidKey}`;
  memLidMap.set(key, telefoneReal);

  if (isRedisConectado()) {
    try {
      await redisClient.set(key, telefoneReal, 'EX', TTL_LID_MAP_SEG);
    } catch (err) {
      console.warn('[Redis] Erro ao salvar mapeamento @lid:', err.message);
    }
  }
}

async function obterTelefonePorLid(lidKey) {
  if (!lidKey) return null;
  const key = `lid_map:${lidKey}`;

  if (isRedisConectado()) {
    try {
      const tel = await redisClient.get(key);
      if (tel) return tel;
    } catch (err) {
      console.warn('[Redis] Erro ao buscar mapeamento @lid:', err.message);
    }
  }
  return memLidMap.get(key) || null;
}

const memStickerConfirmacaoHashes = new Set();

async function salvarHashFigurinhaConfirmacao(sha256) {
  const hashLimpo = String(sha256 || '').trim();
  if (!hashLimpo) return false;
  memStickerConfirmacaoHashes.add(hashLimpo);

  if (isRedisConectado()) {
    try {
      await redisClient.sadd('stickers:pedido_confirmado_sha256', hashLimpo);
    } catch (err) {
      console.warn('[Redis] Erro ao salvar hash de figurinha:', err.message);
    }
  }
  return true;
}

async function isHashFigurinhaConfirmacao(sha256) {
  const hashLimpo = String(sha256 || '').trim();
  if (!hashLimpo) return false;
  if (memStickerConfirmacaoHashes.has(hashLimpo)) return true;

  if (isRedisConectado()) {
    try {
      const existe = await redisClient.sismember('stickers:pedido_confirmado_sha256', hashLimpo);
      if (existe) {
        memStickerConfirmacaoHashes.add(hashLimpo);
        return true;
      }
    } catch (err) {
      console.warn('[Redis] Erro ao consultar hash de figurinha:', err.message);
    }
  }
  return false;
}

let memPausaGlobal = process.env.AUTOMACOES_PAUSADAS !== 'false'; // Ativo quando AUTOMACOES_PAUSADAS=false; senão inicia pausado por segurança
let memPausaGlobalLidaEmMs = 0; // cache de leitura: evita 1 GET no Redis por mensagem/cron
const CACHE_PAUSA_GLOBAL_MS = 60 * 1000;

async function definirPausaGlobal(pausado) {
  memPausaGlobal = Boolean(pausado);
  memPausaGlobalLidaEmMs = Date.now(); // invalida/atualiza o cache na hora da gravação
  const valor = memPausaGlobal ? '1' : '0';
  if (isRedisConectado()) {
    try {
      await redisClient.set('config:automacao_pausada_global', valor);
    } catch (err) {
      console.warn('[Redis] Erro ao salvar pausa global:', err.message);
    }
  }
  return memPausaGlobal;
}

async function obterPausaGlobal() {
  if (process.env.AUTOMACOES_PAUSADAS === 'true') return true;
  // Cache de 60s: mudança feita fora deste processo vale em no máximo 1 min;
  // mudança feita aqui (definirPausaGlobal) vale imediatamente.
  if (memPausaGlobalLidaEmMs > 0 && Date.now() - memPausaGlobalLidaEmMs < CACHE_PAUSA_GLOBAL_MS) {
    return memPausaGlobal;
  }
  if (isRedisConectado()) {
    try {
      const val = await redisClient.get('config:automacao_pausada_global');
      memPausaGlobalLidaEmMs = Date.now();
      if (val === '0') {
        memPausaGlobal = false;
        return false;
      }
      memPausaGlobal = true;
      return true;
    } catch (err) {
      console.warn('[Redis] Erro ao ler pausa global:', err.message);
    }
  }
  return memPausaGlobal;
}

module.exports = {
  definirPausaGlobal,
  obterPausaGlobal,
  isRedisConectado,
  criarSessaoVazia,
  adquirirLock,
  liberarLock,
  obterSessao,
  salvarSessao,
  limparSessao,
  adicionarTurnoHistoricoSilencioso,
  obterHistoricoSilencioso,
  salvarPreviaResumoPendente,
  obterPreviaResumoPendente,
  limparPreviaResumoPendente,
  salvarUltimoPedidoImpressoCliente,
  obterUltimoPedidoImpressoCliente,
  limparUltimoPedidoImpressoCliente,
  marcarPedidoImpressoNaSessao,
  salvarEnderecoCliente,
  obterEnderecoCliente,
  registrarGreeting,
  verificarGreeting,
  reservarGreetingAtomico,
  expandirChavesGreeting,
  obterDataHojeBRT,
  salvarOfertaRelampago,
  obterOfertaRelampago,
  salvarCampanhaProgramada,
  obterCampanhaProgramada,
  limparCampanhaProgramada,
  definirModoMontagemEncarte,
  isModoMontagemEncarteAtivo,
  adquirirLockCampanhaProgramada,
  liberarLockCampanhaProgramada,
  registrarHeartbeatImpressao,
  obterHeartbeatImpressao,
  salvarEstadoAlertaImpressora,
  obterEstadoAlertaImpressora,
  incrementarDisparosDiaRedis,
  obterDisparosDiaRedis,
  definirAbortarCampanha,
  verificarAbortarCampanha,
  definirModoCampanhaAuto,
  obterModoCampanhaAuto,
  marcarCampanhaEnviadaCliente,
  obterCampanhaEnviadaCliente,
  adicionarBufferMensagem,
  consumirBufferMensagens,
  ativarPausa,
  estaEmPausa,
  removerPausa,
  verificarEDeduplicarMensagem,
  adicionarFalta,
  removerFalta,
  listarFaltas,
  salvarPrecoOverride,
  listarPrecosOverride,
  salvarVisionPendente,
  obterVisionPendente,
  limparVisionPendente,
  salvarPedidoAguardandoPesagem,
  buscarPedidoAguardandoPesagem,
  salvarMapeamentoLid,
  obterTelefonePorLid,
  salvarHashFigurinhaConfirmacao,
  isHashFigurinhaConfirmacao,
  isNumeroTestador,
  salvarJsonComTtl,
  obterJsonComTtl,
  removerChaveJson,
};
