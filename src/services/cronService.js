const cron = require('node-cron');
const disparoHumanizadoService = require('./disparoHumanizadoService');
const { executarFechamentoExpediente } = require('./fechamentoExpedienteService');
const { verificarExpedienteLojaBRT } = require('./atendimentoReceptivoService');
const redisService = require('./redisService');
const whatsappAdapter = require('./whatsappUniversalAdapter');
const { CAMPANHAS_PRONTAS } = require('./campanhasCatalogo');

const BOOT_SERVER_MS = Date.now();
const TELEFONE_ALERTA_ENGENHARIA = String(process.env.TELEFONE_ALERTA_ENGENHARIA || '5522998586180').replace(/\D/g, '');
const LIMITE_OFFLINE_IMPRESSORA_MIN = Math.max(10, parseInt(process.env.LIMITE_OFFLINE_IMPRESSORA_MIN || '20', 10));
const COOLDOWN_ALERTA_IMPRESSORA_MIN = 60;

async function verificarSaudeImpressoraProativa() {
  if (typeof redisService?.obterPausaGlobal === 'function') {
    const pausado = await redisService.obterPausaGlobal().catch(() => false);
    if (pausado) {
      return { checado: false, motivo: 'AUTOMACAO_PAUSADA' };
    }
  }

  if (
    typeof redisService?.obterHeartbeatImpressao !== 'function' ||
    typeof whatsappAdapter?.enviarTextoUniversal !== 'function'
  ) {
    return { checado: false, motivo: 'SEM_DEPENDENCIAS' };
  }

  const exp = verificarExpedienteLojaBRT();
  if (!exp.aberto) {
    return { checado: true, lojaAberta: false };
  }

  const agoraMs = Date.now();
  const hb = await redisService.obterHeartbeatImpressao().catch(() => null);
  const estadoAlerta = (await redisService.obterEstadoAlertaImpressora().catch(() => null)) || { offlineAlertado: false, ultimoAlertaMs: 0 };

  const ultimoPingMs = Number(hb?.ultimoPingMs || 0);
  const referenciaMs = ultimoPingMs > 0 ? ultimoPingMs : BOOT_SERVER_MS;
  const minutosSemSinal = Math.floor((agoraMs - referenciaMs) / 60000);

  if (minutosSemSinal >= LIMITE_OFFLINE_IMPRESSORA_MIN) {
    const minDesdeUltimoAlerta = estadoAlerta.ultimoAlertaMs
      ? Math.floor((agoraMs - Number(estadoAlerta.ultimoAlertaMs)) / 60000)
      : 999;

    if (!estadoAlerta.offlineAlertado || minDesdeUltimoAlerta >= COOLDOWN_ALERTA_IMPRESSORA_MIN) {
      const horaUltimoSinal = ultimoPingMs > 0
        ? new Date(ultimoPingMs).toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' })
        : 'sem sinal desde o reinício do servidor';
      const hostTxt = hb?.host || 'DESKTOP-CAIXA';
      const msgAlerta =
        `🚨 *ALERTA IMPRESSORA — COISAS DA ROÇA*\n\n` +
        `A impressora térmica está há *${minutosSemSinal} minutos* sem se comunicar com o servidor durante o horário comercial!\n\n` +
        `• *Computador:* ${hostTxt}\n` +
        `• *Impressora:* ${hb?.printer || 'MP-100S TH'}\n` +
        `• *Último sinal:* ${horaUltimoSinal}\n\n` +
        `👉 _Verifique se o PC do caixa está ligado, com internet ou se houve queda de energia._`;
      await whatsappAdapter.enviarTextoUniversal(TELEFONE_ALERTA_ENGENHARIA, msgAlerta).catch(() => {});
      await redisService.salvarEstadoAlertaImpressora({
        offlineAlertado: true,
        ultimoAlertaMs: agoraMs,
        host: hostTxt,
      }).catch(() => {});
      console.warn(`[Monitor Impressora] 🚨 Alerta enviado para ${TELEFONE_ALERTA_ENGENHARIA} (${minutosSemSinal} min sem ping).`);
      return { checado: true, lojaAberta: true, alertaEnviado: true, minutosSemSinal };
    }
    return { checado: true, lojaAberta: true, offlineEmCooldown: true, minutosSemSinal };
  }

  if (estadoAlerta.offlineAlertado && ultimoPingMs > 0) {
    const msgRecuperacao =
      `✅ *IMPRESSORA ONLINE NOVAMENTE — COISAS DA ROÇA*\n\n` +
      `A comunicação com a impressora *${hb?.printer || 'MP-100S TH'}* (${hb?.host || 'DESKTOP-CAIXA'}) foi restabelecida normalmente! 🖨️`;
    await whatsappAdapter.enviarTextoUniversal(TELEFONE_ALERTA_ENGENHARIA, msgRecuperacao).catch(() => {});
    await redisService.salvarEstadoAlertaImpressora({
      offlineAlertado: false,
      ultimoAlertaMs: 0,
      recuperadoEmMs: agoraMs,
    }).catch(() => {});
    console.log(`[Monitor Impressora] ✅ Recuperação notificada para ${TELEFONE_ALERTA_ENGENHARIA}.`);
    return { checado: true, lojaAberta: true, recuperacaoNotificada: true };
  }

  return { checado: true, lojaAberta: true, online: true, minutosSemSinal };
}

async function notificarProgressoCampanhaProgramada(destino, texto) {
  if (!destino || !texto || typeof whatsappAdapter?.enviarTextoUniversal !== 'function') return;
  await whatsappAdapter.enviarTextoUniversal(destino, texto).catch(() => {});
}

let campanhaEmExecucaoNesteProcesso = false;
const TIMEOUT_CAMPANHA_ZUMBI_MS = 5 * 60 * 1000;

async function recuperarCampanhaTravadaSeNecessario() {
  if (typeof redisService?.obterCampanhaProgramada !== 'function') {
    return { recuperada: false, motivo: 'SEM_REDIS_HELPER' };
  }
  const camp = await redisService.obterCampanhaProgramada();
  if (!camp || camp.status !== 'EM_EXECUCAO' || campanhaEmExecucaoNesteProcesso) {
    return { recuperada: false };
  }

  const refMs = Date.parse(camp.heartbeatEm || camp.ultimaExecucaoEm || '') || 0;
  if (refMs > 0 && (Date.now() - refMs) < TIMEOUT_CAMPANHA_ZUMBI_MS) {
    return { recuperada: false, motivo: 'EM_ANDAMENTO_RECENTE' };
  }

  if (typeof redisService.liberarLockCampanhaProgramada === 'function') {
    await redisService.liberarLockCampanhaProgramada().catch(() => {});
  }

  const enviadosHoje = typeof disparoHumanizadoService?.obterTotalDisparosHojePersistido === 'function'
    ? Number(await disparoHumanizadoService.obterTotalDisparosHojePersistido().catch(() => 0))
    : 0;
  camp.enviadosAcumulados = Math.max(Number(camp.enviadosAcumulados || 0), enviadosHoje);

  if (camp.metaTotal > 0 && camp.enviadosAcumulados >= camp.metaTotal) {
    camp.status = 'CONCLUIDA';
  } else {
    camp.status = 'PAUSADA_JANELA';
    const janelaAberta = Boolean(disparoHumanizadoService?.isJanelaComercialPermitida?.());
    camp.iniciarEmMs = janelaAberta
      ? Date.now()
      : disparoHumanizadoService.calcularProximaJanelaComercialBRT().timestampMs;
  }

  camp.recuperadaEm = new Date().toISOString();
  await redisService.salvarCampanhaProgramada(camp);
  console.log(`[CRON Encarte] 🔄 Campanha travada em EM_EXECUCAO recuperada → ${camp.status} (${camp.enviadosAcumulados}/${camp.metaTotal || '?'})`);
  return {
    recuperada: true,
    status: camp.status,
    enviadosAcumulados: camp.enviadosAcumulados,
    iniciarEmMs: camp.iniciarEmMs,
  };
}

async function processarCampanhaProgramadaTick() {
  if (typeof redisService?.obterCampanhaProgramada !== 'function') return { executado: false, motivo: 'SEM_REDIS_HELPER' };
  await recuperarCampanhaTravadaSeNecessario().catch((err) => {
    console.warn('[CRON Encarte] Falha no auto-recovery:', err.message);
  });
  const camp = await redisService.obterCampanhaProgramada();
  if (!camp || !['AGENDADA', 'PAUSADA_JANELA'].includes(camp.status)) {
    return { executado: false, motivo: 'NENHUMA_PROGRAMADA' };
  }

  const agora = Date.now();
  if (camp.iniciarEmMs && agora < Number(camp.iniciarEmMs)) {
    return { executado: false, motivo: 'AGUARDANDO_HORARIO' };
  }

  if (!disparoHumanizadoService.isJanelaComercialPermitida()) {
    return { executado: false, motivo: 'FORA_DA_JANELA' };
  }

  const tetoDiario = Math.min(Math.max(Number(camp.loteDiarioMax || 250), 1), 400);
  const enviadosHoje = await disparoHumanizadoService.obterTotalDisparosHojePersistido();
  const saldoHoje = tetoDiario - enviadosHoje;
  if (saldoHoje <= 0) {
    const prox = disparoHumanizadoService.calcularProximaJanelaComercialBRT(agora + 12 * 60 * 60 * 1000);
    if (camp.status !== 'PAUSADA_JANELA' || Number(camp.iniciarEmMs || 0) <= agora) {
      camp.status = 'PAUSADA_JANELA';
      camp.iniciarEmMs = prox.timestampMs;
      await redisService.salvarCampanhaProgramada(camp);
    }
    return { executado: false, motivo: 'TETO_DIARIO_JA_ATINGIDO' };
  }

  const obteveLock = typeof redisService.adquirirLockCampanhaProgramada === 'function'
    ? await redisService.adquirirLockCampanhaProgramada(3600)
    : true;
  if (!obteveLock) {
    return { executado: false, motivo: 'LOCK_EM_EXECUCAO' };
  }

  campanhaEmExecucaoNesteProcesso = true;
  try {
    // Recarrega para evitar corrida após adquirir o lock
    const atual = await redisService.obterCampanhaProgramada();
    if (!atual || !['AGENDADA', 'PAUSADA_JANELA'].includes(atual.status)) {
      return { executado: false, motivo: 'STATUS_ALTERADO' };
    }

    if (!atual.contatosSincronizados && typeof disparoHumanizadoService.sincronizarContatosLojaParaBanco === 'function') {
      await disparoHumanizadoService.sincronizarContatosLojaParaBanco({ maxPaginas: 12, porPagina: 250 }).catch(() => {});
      atual.contatosSincronizados = true;
    }

    const baseAcumulado = Math.max(Number(atual.enviadosAcumulados || 0), 0);
    const faltaMeta = atual.metaTotal > 0 ? Math.max(0, Number(atual.metaTotal) - baseAcumulado) : saldoHoje;
    if (atual.metaTotal > 0 && faltaMeta <= 0) {
      atual.status = 'CONCLUIDA';
      await redisService.salvarCampanhaProgramada(atual);
      return { executado: true, concluida: true, enviados: 0 };
    }

    const limiteCiclo = Math.min(saldoHoje, faltaMeta || saldoHoje);
    atual.status = 'EM_EXECUCAO';
    atual.ultimaExecucaoEm = new Date().toISOString();
    atual.heartbeatEm = new Date().toISOString();
    await redisService.salvarCampanhaProgramada(atual);

    await notificarProgressoCampanhaProgramada(
      atual.destinoNotificacao,
      `🚀 *Iniciando lote do encarte programado!*\n• Enviados até agora: *${baseAcumulado}*\n• Meta deste lote: até *${limiteCiclo}* contatos (anti-ban 45–90s)`
    );

    const resultado = await disparoHumanizadoService.executarCampanhaCoorte({
      tipoCoorte: atual.tipoCoorte || 'OFERTA_RELAMPAGO_CHEFE',
      templateSpintax: atual.texto,
      imagemBase64OuUrl: atual.imagemBase64 || null,
      imagensBase64OuUrl: Array.isArray(atual.imagensBase64) ? atual.imagensBase64 : [],
      videoBase64OuUrl: atual.videoUrl || atual.base64Video || null,
      videoObj: atual.videoObj || null,
      limiteDisparos: limiteCiclo,
      respeitarJanelaEmTempoReal: true,
      tetoDiarioOverride: tetoDiario,
      intervaloNotificacaoDias: 3,
      onProgressoEnvio: async ({ enviados }) => {
        atual.enviadosAcumulados = baseAcumulado + Number(enviados || 0);
        atual.heartbeatEm = new Date().toISOString();
        await redisService.salvarCampanhaProgramada(atual);
      },
    });

    const envCiclo = Number(resultado?.enviados || 0);
    atual.enviadosAcumulados = baseAcumulado + envCiclo;
    atual.heartbeatEm = new Date().toISOString();

    if (resultado?.abortado) {
      atual.status = 'CANCELADA';
      await redisService.salvarCampanhaProgramada(atual);
      await notificarProgressoCampanhaProgramada(
        atual.destinoNotificacao,
        `🛑 *Encarte programado cancelado via #parar_disparo.*\n• Total enviado antes da parada: *${atual.enviadosAcumulados}*`
      );
      return { executado: true, abortado: true, enviados: envCiclo };
    }

    const totalHojeApos = Number(resultado?.totalHoje ?? (await disparoHumanizadoService.obterTotalDisparosHojePersistido()));
    const semMaisElegiveis =
      Boolean(resultado?.mensagem && /nenhum cliente eleg/i.test(resultado.mensagem)) ||
      (envCiclo === 0 && Number(resultado?.falhas || 0) === 0 && !resultado?.pausadoPorJanela && !resultado?.pausadoPorTeto && totalHojeApos < tetoDiario);
    const bateuMeta = atual.metaTotal > 0 && atual.enviadosAcumulados >= atual.metaTotal;
    const pausarParaProximoDia = Boolean(resultado?.pausadoPorTeto || totalHojeApos >= tetoDiario || (envCiclo === 0 && totalHojeApos >= tetoDiario - 10));

    if (bateuMeta || semMaisElegiveis) {
      atual.status = 'CONCLUIDA';
      await redisService.salvarCampanhaProgramada(atual);
      await notificarProgressoCampanhaProgramada(
        atual.destinoNotificacao,
        `🏁 *Encarte programado 100% concluído!*\n• Total enviado na campanha: *${atual.enviadosAcumulados}* contatos\n• Envios hoje: *${resultado?.totalHoje ?? 0}/${tetoDiario}*`
      );
      return { executado: true, concluida: true, enviados: envCiclo };
    }

    const proxJanela = disparoHumanizadoService.calcularProximaJanelaComercialBRT(
      pausarParaProximoDia ? Date.now() + 12 * 60 * 60 * 1000 : Date.now() + 30 * 60 * 1000
    );
    atual.status = 'PAUSADA_JANELA';
    atual.iniciarEmMs = proxJanela.timestampMs;
    await redisService.salvarCampanhaProgramada(atual);
    await notificarProgressoCampanhaProgramada(
      atual.destinoNotificacao,
      `⏸️ *Pausa anti-ban automática do encarte*\n• Enviados neste bloco: *${envCiclo}* | Acumulado: *${atual.enviadosAcumulados}*\n• Motivo: ${pausarParaProximoDia ? 'Teto diário de segurança atingido' : 'Janela comercial encerrada'}\n• Próxima retomada automática: *${proxJanela.label}*`
    );
    return { executado: true, pausado: true, enviados: envCiclo, proximaJanela: proxJanela.label };
  } finally {
    campanhaEmExecucaoNesteProcesso = false;
    if (typeof redisService.liberarLockCampanhaProgramada === 'function') {
      await redisService.liberarLockCampanhaProgramada().catch(() => {});
    }
  }
}

async function executarCronCampanhaSeLiberado(campanha) {
  if (!campanha) {
    return { executado: false, motivo: 'CAMPANHA_INVALIDA' };
  }

  const pausaGlobal =
    typeof redisService?.obterPausaGlobal === 'function'
      ? await redisService.obterPausaGlobal()
      : true;
  if (pausaGlobal === true) {
    console.log(`[CRON ${campanha.tipoCoorte}] ⏸️ Automação pausada globalmente. Disparo cancelado.`);
    return { executado: false, motivo: 'PAUSA_GLOBAL_ATIVA' };
  }

  const modoCampanhaAuto =
    typeof redisService?.obterModoCampanhaAuto === 'function'
      ? await redisService.obterModoCampanhaAuto()
      : false;
  if (!modoCampanhaAuto) {
    console.log(`[CRON ${campanha.tipoCoorte}] ⏸️ Modo campanha automática (CRON) desligado. Disparo cancelado.`);
    return { executado: false, motivo: 'MODO_CAMPANHA_AUTO_DESLIGADO' };
  }

  return disparoHumanizadoService.executarCampanhaCoorte({
    tipoCoorte: campanha.tipoCoorte,
    templateSpintax: campanha.templateSpintax,
    limiteDisparos: campanha.limitePadrao,
  });
}

function iniciarRotinasAgendadas() {
  // 1. Coorte Reativação D+15: Terça e Quinta às 09:30
  cron.schedule('30 9 * * 2,4', async () => {
    try {
      await executarCronCampanhaSeLiberado(CAMPANHAS_PRONTAS.REATIVACAO_D15);
    } catch (err) {
      console.error('[CRON D+15] Erro:', err.message);
    }
  }, { timezone: 'America/Sao_Paulo' });

  // 2. Coorte Churrasco do Fim de Semana: Sexta-feira às 10:00
  cron.schedule('0 10 * * 5', async () => {
    try {
      await executarCronCampanhaSeLiberado(CAMPANHAS_PRONTAS.CHURRASCO_SEXTA);
    } catch (err) {
      console.error('[CRON Churrasco] Erro:', err.message);
    }
  }, { timezone: 'America/Sao_Paulo' });

  // 3. Coorte Galão de Água 20L: Sábado às 09:00
  cron.schedule('0 9 * * 6', async () => {
    try {
      await executarCronCampanhaSeLiberado(CAMPANHAS_PRONTAS.AGUA_20L);
    } catch (err) {
      console.error('[CRON Água 20L] Erro:', err.message);
    }
  }, { timezone: 'America/Sao_Paulo' });

  // 4. Sentinela SGM: Sincronização automática a cada 5 minutos
  cron.schedule('*/5 * * * *', async () => {
    try {
      const { sincronizarSgmComSupabase } = require('./produtosService');
      await sincronizarSgmComSupabase();
    } catch (e) {
      console.error('[Sentinela SGM CRON] Erro:', e.message);
    }
  });

  // 5. Fechamento Automático de Expediente: Todos os dias às 19h30
  cron.schedule('30 19 * * *', async () => {
    try {
      console.log('[CRON 19h30] Executando fechamento diário de expediente...');
      await executarFechamentoExpediente();
    } catch (e) {
      console.error('[CRON 19h30] Erro no fechamento de expediente:', e.message);
    }
  }, { timezone: 'America/Sao_Paulo' });

  // 6. Fila de Encartes / Campanhas Programadas Anti-Ban: checa a cada 5 minutos
  // (antes era de 1 em 1 min, lendo o Redis mesmo sem campanha; disparo pode
  // atrasar no máximo ~5 min em relação ao horário programado)
  cron.schedule('*/5 * * * *', async () => {
    try {
      await processarCampanhaProgramadaTick();
    } catch (e) {
      console.error('[CRON Encarte Programado] Erro:', e.message);
    }
  }, { timezone: 'America/Sao_Paulo' });

  // 7. Monitor Proativo de Impressora Térmica: checa a cada 5 minutos em horário comercial
  cron.schedule('*/5 * * * *', async () => {
    try {
      await verificarSaudeImpressoraProativa();
    } catch (e) {
      console.error('[CRON Monitor Impressora] Erro:', e.message);
    }
  }, { timezone: 'America/Sao_Paulo' });

  // Auto-recovery no boot caso um deploy/restart anterior tenha interrompido um lote EM_EXECUCAO
  setTimeout(() => {
    recuperarCampanhaTravadaSeNecessario().catch((e) => {
      console.warn('[CRON Encarte Boot] Erro no auto-recovery:', e.message);
    });
  }, 8000).unref();

  console.log('[CRON] Rotinas agendadas (D+15, Churrasco, Água 20L, Encarte Programado, Sentinela SGM, Monitor Impressora e Fechamento 19h30) registradas.');
}

module.exports = {
  iniciarRotinasAgendadas,
  executarCronCampanhaSeLiberado,
  processarCampanhaProgramadaTick,
  recuperarCampanhaTravadaSeNecessario,
  verificarSaudeImpressoraProativa,
};
