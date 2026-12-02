const cron = require('node-cron');
const disparoHumanizadoService = require('./disparoHumanizadoService');
const { executarFechamentoExpediente } = require('./fechamentoExpedienteService');
const redisService = require('./redisService');
const { CAMPANHAS_PRONTAS } = require('./campanhasCatalogo');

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

  console.log('[CRON] Rotinas agendadas (D+15, Churrasco, Água 20L, Sentinela SGM e Fechamento 19h30) registradas (campanhas em espera até #ativar + #campanha_auto on).');
}

module.exports = {
  iniciarRotinasAgendadas,
  executarCronCampanhaSeLiberado,
};
