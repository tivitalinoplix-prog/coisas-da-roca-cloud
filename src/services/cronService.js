const cron = require('node-cron');
const disparoHumanizadoService = require('./disparoHumanizadoService');
const { executarFechamentoExpediente } = require('./fechamentoExpedienteService');
const redisService = require('./redisService');
const whatsappAdapter = require('./whatsappUniversalAdapter');
const { CAMPANHAS_PRONTAS } = require('./campanhasCatalogo');

async function notificarProgressoCampanhaProgramada(destino, texto) {
  if (!destino || !texto || typeof whatsappAdapter?.enviarTextoUniversal !== 'function') return;
  await whatsappAdapter.enviarTextoUniversal(destino, texto).catch(() => {});
}

async function processarCampanhaProgramadaTick() {
  if (typeof redisService?.obterCampanhaProgramada !== 'function') return { executado: false, motivo: 'SEM_REDIS_HELPER' };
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

    const faltaMeta = atual.metaTotal > 0 ? Math.max(0, Number(atual.metaTotal) - Number(atual.enviadosAcumulados || 0)) : saldoHoje;
    if (atual.metaTotal > 0 && faltaMeta <= 0) {
      atual.status = 'CONCLUIDA';
      await redisService.salvarCampanhaProgramada(atual);
      return { executado: true, concluida: true, enviados: 0 };
    }

    const limiteCiclo = Math.min(saldoHoje, faltaMeta || saldoHoje);
    atual.status = 'EM_EXECUCAO';
    atual.ultimaExecucaoEm = new Date().toISOString();
    await redisService.salvarCampanhaProgramada(atual);

    await notificarProgressoCampanhaProgramada(
      atual.destinoNotificacao,
      `🚀 *Iniciando lote do encarte programado!*\n• Enviados até agora: *${atual.enviadosAcumulados || 0}*\n• Meta deste lote: até *${limiteCiclo}* contatos (anti-ban 45–90s)`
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
    });

    const envCiclo = Number(resultado?.enviados || 0);
    atual.enviadosAcumulados = Number(atual.enviadosAcumulados || 0) + envCiclo;

    if (resultado?.abortado) {
      atual.status = 'CANCELADA';
      await redisService.salvarCampanhaProgramada(atual);
      await notificarProgressoCampanhaProgramada(
        atual.destinoNotificacao,
        `🛑 *Encarte programado cancelado via #parar_disparo.*\n• Total enviado antes da parada: *${atual.enviadosAcumulados}*`
      );
      return { executado: true, abortado: true, enviados: envCiclo };
    }

    const semMaisElegiveis =
      (resultado?.mensagem && /nenhum cliente eleg/i.test(resultado.mensagem)) ||
      (envCiclo === 0 && !resultado?.pausadoPorJanela && !resultado?.pausadoPorTeto);
    const bateuMeta = atual.metaTotal > 0 && atual.enviadosAcumulados >= atual.metaTotal;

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
      resultado?.pausadoPorTeto ? Date.now() + 12 * 60 * 60 * 1000 : Date.now() + 30 * 60 * 1000
    );
    atual.status = 'PAUSADA_JANELA';
    atual.iniciarEmMs = proxJanela.timestampMs;
    await redisService.salvarCampanhaProgramada(atual);
    await notificarProgressoCampanhaProgramada(
      atual.destinoNotificacao,
      `⏸️ *Pausa anti-ban automática do encarte*\n• Enviados neste bloco: *${envCiclo}* | Acumulado: *${atual.enviadosAcumulados}*\n• Motivo: ${resultado?.pausadoPorTeto ? 'Teto diário de segurança atingido' : 'Janela comercial encerrada'}\n• Próxima retomada automática: *${proxJanela.label}*`
    );
    return { executado: true, pausado: true, enviados: envCiclo, proximaJanela: proxJanela.label };
  } finally {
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

  // 6. Fila de Encartes / Campanhas Programadas Anti-Ban: checa a cada 1 minuto
  cron.schedule('* * * * *', async () => {
    try {
      await processarCampanhaProgramadaTick();
    } catch (e) {
      console.error('[CRON Encarte Programado] Erro:', e.message);
    }
  }, { timezone: 'America/Sao_Paulo' });

  console.log('[CRON] Rotinas agendadas (D+15, Churrasco, Água 20L, Encarte Programado, Sentinela SGM e Fechamento 19h30) registradas.');
}

module.exports = {
  iniciarRotinasAgendadas,
  executarCronCampanhaSeLiberado,
  processarCampanhaProgramadaTick,
};
