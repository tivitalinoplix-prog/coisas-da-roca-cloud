'use strict';

/**
 * operatorMenuService.js
 * ============================================================================
 * Painel Interativo por Botões & Listas para o Operador (Diogo / Equipe)
 * no WhatsApp via W-API PRO, com fallback automático (list -> buttons -> text)
 * e estado pendente persistido no Redis (Upstash) com TTL de 180s.
 *
 * Mantém 100% de retrocompatibilidade com todos os comandos #hashtag legados
 * e não interfere em nenhuma rota de impressão (/api/impressao/proximo).
 * ============================================================================
 */

const COMMAND_IDS = Object.freeze({
  MENU: 'cmd:menu',
  FALTA: 'cmd:falta',
  TEM: 'cmd:tem',
  VER_FALTAS: 'cmd:ver_faltas',
  METRICAS: 'cmd:metricas',
  FECHAMENTO: 'cmd:fechamento',
  ATIVAR: 'cmd:ativar',
  PAUSAR: 'cmd:pausar',
  RESET: 'cmd:reset',
  GESTOR: 'cmd:gestor',
  MORE: 'cmd:more',
  CANCEL: 'cmd:cancel',
  UNDO_FALTA_PREFIX: 'cmd:undo_falta:',
  UNDO_TEM_PREFIX: 'cmd:undo_tem:',
});

const PENDING_STATES = Object.freeze({
  MENU_NUMERIC_FALLBACK: 'MENU_NUMERIC_FALLBACK',
  AWAITING_PRODUCT_OUT_OF_STOCK: 'AWAITING_PRODUCT_OUT_OF_STOCK',
  AWAITING_PRODUCT_IN_STOCK: 'AWAITING_PRODUCT_IN_STOCK',
});

const COMMAND_LIST = Object.freeze([
  {
    id: COMMAND_IDS.FALTA,
    action: 'falta',
    section: 'Estoque e Balcão',
    title: 'Marcar Falta',
    description: 'Indisponibiliza corte/item hoje',
    aliases: ['#falta', '#esgotado'],
    requiresProduct: true,
    numericSlot: '1',
  },
  {
    id: COMMAND_IDS.TEM,
    action: 'tem',
    section: 'Estoque e Balcão',
    title: 'Liberar Produto',
    description: 'Volta item para disponível',
    aliases: ['#tem', '#chegou', '#disponivel'],
    requiresProduct: true,
    numericSlot: '2',
  },
  {
    id: COMMAND_IDS.VER_FALTAS,
    action: 'ver_faltas',
    section: 'Estoque e Balcão',
    title: 'Ver Faltas Hoje',
    description: 'Lista itens esgotados agora',
    aliases: ['#faltas', '#esgotados', '#estoque'],
    requiresProduct: false,
    numericSlot: '3',
  },
  {
    id: COMMAND_IDS.METRICAS,
    action: 'metricas',
    section: 'Loja, Relatórios e Bot',
    title: 'Métricas da Loja',
    description: 'Clientes, pedidos e fila',
    aliases: ['#metricas'],
    requiresProduct: false,
    numericSlot: '4',
  },
  {
    id: COMMAND_IDS.FECHAMENTO,
    action: 'fechamento',
    section: 'Loja, Relatórios e Bot',
    title: 'Resumo de Vendas',
    description: 'Relatório do dia no WhatsApp',
    aliases: ['#fechamento', '#relatorio'],
    requiresProduct: false,
    numericSlot: '5',
  },
  {
    id: COMMAND_IDS.ATIVAR,
    action: 'ativar',
    section: 'Loja, Relatórios e Bot',
    title: 'Ativar Bot',
    description: 'Liga respostas automáticas',
    aliases: ['#ativar', '#bot'],
    requiresProduct: false,
    numericSlot: '6',
  },
  {
    id: COMMAND_IDS.PAUSAR,
    action: 'pausar',
    section: 'Loja, Relatórios e Bot',
    title: 'Pausar Bot',
    description: 'Pausa respostas automáticas',
    aliases: ['#pausar'],
    requiresProduct: false,
    numericSlot: '7',
  },
  {
    id: COMMAND_IDS.RESET,
    action: 'reset',
    section: 'Loja, Relatórios e Bot',
    title: 'Reiniciar Chat',
    description: 'Limpa sessão da conversa',
    aliases: ['#reset', '#iniciar'],
    requiresProduct: false,
    numericSlot: '8',
  },
  {
    id: COMMAND_IDS.GESTOR,
    action: 'gestor',
    section: 'Loja, Relatórios e Bot',
    title: 'App ACR Gestor',
    description: 'Recebe link do app no celular',
    aliases: ['#gestor', '#app'],
    requiresProduct: false,
    numericSlot: '9',
  },
]);

const MENU_ALIASES = Object.freeze(['#menu', '#comandos', '#painel', '#botoes', '#botões']);
const CANCEL_ALIASES = Object.freeze(['#cancelar', '#sair', 'cancelar']);
const COMMAND_BY_ID = new Map(COMMAND_LIST.map((c) => [c.id, c]));
const COMMAND_BY_NUMERIC = new Map(COMMAND_LIST.map((c) => [c.numericSlot, c]));

const FORBIDDEN_SCALE_BRAND_REGEX = /(?:balan[cç]a\s+)?\btoledo\b/gi;
const PENDING_TTL_SECONDS = Math.max(60, Number(process.env.OPERATOR_PENDING_TTL_SECONDS || 180));
const PENDING_KEY_PREFIX = 'op_menu_state:';

const memPendingStates = new Map();

function sanitizeWhatsAppText(input) {
  if (input === null || input === undefined) return '';
  return String(input)
    .replace(FORBIDDEN_SCALE_BRAND_REGEX, 'balança')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function normalizeLookupText(text) {
  if (!text) return '';
  return String(text)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value).trim();
  } catch (_) {
    return String(value || '').trim();
  }
}

function buildOperatorMenuListMessage(headerText = '') {
  const body = sanitizeWhatsAppText(
    headerText || '*Painel Coisas da Roça*\n\nToque no botão abaixo e escolha a ação desejada:'
  );
  const bySection = new Map();
  for (const cmd of COMMAND_LIST) {
    if (!bySection.has(cmd.section)) bySection.set(cmd.section, []);
    bySection.get(cmd.section).push({
      rowId: cmd.id,
      id: cmd.id,
      title: cmd.title.slice(0, 24),
      description: cmd.description.slice(0, 72),
    });
  }
  const sections = [...bySection.entries()].map(([title, rows]) => ({
    title: title.slice(0, 24),
    rows: rows.slice(0, 10),
  }));
  return {
    kind: 'list',
    title: 'Painel da Loja',
    description: body,
    buttonText: 'Abrir Comandos',
    footer: 'Coisas da Roça',
    sections,
  };
}

function buildOperatorMenuPrimaryButtons(headerText = '') {
  const body = sanitizeWhatsAppText(
    headerText || '*Painel Coisas da Roça*\n\nEscolha uma ação rápida:'
  );
  return {
    kind: 'buttons',
    text: body,
    footer: 'Toque em Mais Opções para relatórios e bot',
    buttons: [
      { id: COMMAND_IDS.FALTA, label: 'Marcar Falta' },
      { id: COMMAND_IDS.TEM, label: 'Liberar Produto' },
      { id: COMMAND_IDS.MORE, label: 'Mais Opções' },
    ],
  };
}

function buildOperatorMenuSecondaryButtons() {
  return {
    kind: 'buttons',
    text: sanitizeWhatsAppText('*Mais Opções do Painel*\n\nEscolha uma ação da loja:'),
    footer: 'Açougue Coisas da Roça',
    buttons: [
      { id: COMMAND_IDS.VER_FALTAS, label: 'Ver Faltas Hoje' },
      { id: COMMAND_IDS.FECHAMENTO, label: 'Resumo de Vendas' },
      { id: COMMAND_IDS.MENU, label: 'Voltar Menu' },
    ],
  };
}

function buildOperatorMenuTextFallback(headerText = '') {
  const intro = headerText ? sanitizeWhatsAppText(headerText) : '*Painel Coisas da Roça*';
  const lines = COMMAND_LIST.map(
    (cmd) => `*${cmd.numericSlot}.* ${cmd.title} (${cmd.aliases[0]})`
  ).join('\n');
  return {
    kind: 'text',
    text: sanitizeWhatsAppText(`${intro}\n\nResponda com o *número* ou comando:\n\n${lines}`),
  };
}

function buildCancelPromptButtons(promptText) {
  return {
    kind: 'buttons',
    text: sanitizeWhatsAppText(promptText),
    footer: 'Ou digite #cancelar',
    buttons: [
      { id: COMMAND_IDS.CANCEL, label: 'Cancelar' },
      { id: COMMAND_IDS.MENU, label: 'Ver Menu' },
    ],
  };
}

function buildUndoStockButton({ actionExecuted, productName, text }) {
  const safeProduct = sanitizeWhatsAppText(productName).slice(0, 60);
  const encodedProduct = encodeURIComponent(safeProduct);
  const isOut = actionExecuted === 'falta';
  return {
    kind: 'buttons',
    text: sanitizeWhatsAppText(text),
    footer: 'Painel rápido do balcão',
    buttons: [
      {
        id: isOut
          ? `${COMMAND_IDS.UNDO_FALTA_PREFIX}${encodedProduct}`
          : `${COMMAND_IDS.UNDO_TEM_PREFIX}${encodedProduct}`,
        label: isOut ? 'Desfazer Falta' : 'Desfazer Liberação',
      },
      { id: COMMAND_IDS.MENU, label: 'Voltar Menu' },
    ],
  };
}

function createPendingStateStore(redisService = null) {
  return {
    async get(chatKey) {
      if (!chatKey) return null;
      const key = `${PENDING_KEY_PREFIX}${chatKey}`;
      if (redisService && typeof redisService.obterJsonComTtl === 'function') {
        const stored = await redisService.obterJsonComTtl(key, 'operator_menu_state').catch(() => null);
        if (stored && stored.state) return stored;
      }
      const local = memPendingStates.get(key);
      if (!local) return null;
      if (local.expiresAt <= Date.now()) {
        memPendingStates.delete(key);
        return null;
      }
      return local;
    },
    async set(chatKey, state, ttlSeconds = PENDING_TTL_SECONDS) {
      if (!chatKey) return;
      const key = `${PENDING_KEY_PREFIX}${chatKey}`;
      const payload = { state, expiresAt: Date.now() + ttlSeconds * 1000 };
      memPendingStates.set(key, payload);
      if (redisService && typeof redisService.salvarJsonComTtl === 'function') {
        await redisService.salvarJsonComTtl(key, payload, ttlSeconds, 'operator_menu_state').catch(() => {});
      }
    },
    async clear(chatKey) {
      if (!chatKey) return;
      const key = `${PENDING_KEY_PREFIX}${chatKey}`;
      memPendingStates.delete(key);
      if (redisService && typeof redisService.removerChaveJson === 'function') {
        await redisService.removerChaveJson(key, 'operator_menu_state').catch(() => {});
      }
    },
  };
}

function routeInteractiveEvent({ text = '', interactiveId = null } = {}, pendingState = null) {
  if (interactiveId) {
    const id = String(interactiveId).trim();
    if (id === COMMAND_IDS.MENU) return { type: 'menu', source: 'interactive' };
    if (id === COMMAND_IDS.MORE) return { type: 'more_menu', source: 'interactive' };
    if (id === COMMAND_IDS.CANCEL) return { type: 'cancel', source: 'interactive' };
    if (id.startsWith(COMMAND_IDS.UNDO_FALTA_PREFIX)) {
      return {
        type: 'command',
        command: COMMAND_BY_ID.get(COMMAND_IDS.TEM),
        productName: safeDecode(id.slice(COMMAND_IDS.UNDO_FALTA_PREFIX.length)),
        isUndo: true,
        source: 'interactive',
      };
    }
    if (id.startsWith(COMMAND_IDS.UNDO_TEM_PREFIX)) {
      return {
        type: 'command',
        command: COMMAND_BY_ID.get(COMMAND_IDS.FALTA),
        productName: safeDecode(id.slice(COMMAND_IDS.UNDO_TEM_PREFIX.length)),
        isUndo: true,
        source: 'interactive',
      };
    }
    const cmd = COMMAND_BY_ID.get(id);
    if (cmd) {
      return { type: 'command', command: cmd, productName: null, source: 'interactive' };
    }
  }

  const rawText = String(text || '').trim();
  if (!rawText) return null;

  const [firstTokenRaw] = rawText.split(/\s+/);
  const firstToken = normalizeLookupText(firstTokenRaw);
  const normalizedFull = normalizeLookupText(rawText);

  if (MENU_ALIASES.includes(firstToken)) {
    return { type: 'menu', source: 'text_alias' };
  }

  if (CANCEL_ALIASES.includes(normalizedFull) || CANCEL_ALIASES.includes(firstToken)) {
    if (pendingState || firstToken.startsWith('#')) {
      return { type: 'cancel', source: 'text_alias' };
    }
  }

  if (pendingState && pendingState.state) {
    if (pendingState.state === PENDING_STATES.MENU_NUMERIC_FALLBACK) {
      const byNum = COMMAND_BY_NUMERIC.get(normalizedFull);
      if (byNum) {
        return { type: 'command', command: byNum, productName: null, source: 'numeric_fallback' };
      }
    }
    if (pendingState.state === PENDING_STATES.AWAITING_PRODUCT_OUT_OF_STOCK && !rawText.startsWith('#')) {
      return {
        type: 'command',
        command: COMMAND_BY_ID.get(COMMAND_IDS.FALTA),
        productName: rawText,
        source: 'pending_prompt',
      };
    }
    if (pendingState.state === PENDING_STATES.AWAITING_PRODUCT_IN_STOCK && !rawText.startsWith('#')) {
      return {
        type: 'command',
        command: COMMAND_BY_ID.get(COMMAND_IDS.TEM),
        productName: rawText,
        source: 'pending_prompt',
      };
    }
  }

  return null;
}

async function enviarComFallback(destinoEnvio, candidates, preferredOrder, adapter) {
  const order = Array.isArray(preferredOrder) && preferredOrder.length
    ? preferredOrder
    : String(process.env.WAPI_FALLBACK_ORDER || 'list,buttons,text')
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter((s) => ['list', 'buttons', 'text'].includes(s));

  for (const kind of order) {
    const spec = candidates[kind];
    if (!spec) continue;
    try {
      if (kind === 'list' && typeof adapter.enviarListaNativa === 'function') {
        const res = await adapter.enviarListaNativa(destinoEnvio, spec);
        if (res && res.ok) return { ok: true, usedKind: 'list', result: res.data };
      } else if (kind === 'buttons' && typeof adapter.enviarBotoesNativos === 'function') {
        const res = await adapter.enviarBotoesNativos(destinoEnvio, spec);
        if (res && res.ok) return { ok: true, usedKind: 'buttons', result: res.data };
      } else if (kind === 'text' && typeof adapter.enviarTexto === 'function') {
        const res = await adapter.enviarTexto(destinoEnvio, spec.text);
        return { ok: true, usedKind: 'text', result: res };
      }
    } catch (err) {
      console.warn(`[OperatorMenu] Fallback após falha em ${kind}:`, err.message);
    }
  }
  return { ok: false, usedKind: null };
}

function createWapiMenuAdapter(whatsappAdapter, registrarEnvioBot = null) {
  const baseUrl = (process.env.WAPI_BASE_URL || 'https://api.w-api.app/v1').replace(/\/$/, '');
  const instanceId = process.env.WAPI_INSTANCE_ID || '';
  const token = process.env.WAPI_TOKEN || '';
  const gatewayType = String(process.env.WHATSAPP_GATEWAY_TYPE || 'WAPI').toUpperCase();
  const timeoutMs = Number(process.env.WAPI_TIMEOUT_MS || 8000);

  async function postWapi(endpointPath, body) {
    if (gatewayType !== 'WAPI' || !instanceId || !token) return { ok: false };
    const destino = whatsappAdapter.formatarDestinoGateway
      ? whatsappAdapter.formatarDestinoGateway(body.phone)
      : String(body.phone || '').replace(/\D/g, '');
    if (!destino) return { ok: false };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const url = `${baseUrl}${endpointPath}?instanceId=${encodeURIComponent(instanceId)}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ...body, phone: destino }),
        signal: controller.signal,
      });
      const raw = await res.text();
      let data = null;
      try { data = raw ? JSON.parse(raw) : null; } catch (_) { data = { raw }; }
      if (!res.ok || data?.error === true) return { ok: false, status: res.status, data };
      if (typeof registrarEnvioBot === 'function') registrarEnvioBot(data);
      return { ok: true, data };
    } catch (_) {
      return { ok: false };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async enviarListaNativa(destino, spec) {
      return postWapi('/message/send-list', {
        phone: destino,
        title: spec.title,
        description: spec.description,
        buttonText: spec.buttonText,
        footer: spec.footer,
        sections: spec.sections,
      });
    },
    async enviarBotoesNativos(destino, spec) {
      return postWapi('/message/send-button', {
        phone: destino,
        message: spec.text,
        footer: spec.footer,
        buttons: (spec.buttons || []).slice(0, 3).map((b) => ({
          id: String(b.id),
          text: sanitizeWhatsAppText(b.label || b.text).slice(0, 20),
        })),
      });
    },
    async enviarTexto(destino, texto) {
      const res = await whatsappAdapter.enviarTextoUniversal(destino, sanitizeWhatsAppText(texto));
      if (typeof registrarEnvioBot === 'function') registrarEnvioBot(res);
      return res;
    },
  };
}

async function processarEventoOperador({
  chaveCanonica,
  destinoEnvio,
  texto = '',
  interactiveId = null,
  autorizado = false,
  redisService = null,
  adapter = null,
  handlers = {},
} = {}) {
  if (!chaveCanonica || !destinoEnvio) return { handled: false };

  const store = createPendingStateStore(redisService);
  const pendingState = autorizado ? await store.get(chaveCanonica) : null;
  const routed = routeInteractiveEvent({ text: texto, interactiveId }, pendingState);
  if (!routed) return { handled: false };

  if (!autorizado) {
    return { handled: false };
  }

  const mode = String(process.env.WAPI_INTERACTIVE_MODE || 'list').toLowerCase();
  const preferredOrder =
    mode === 'buttons' ? ['buttons', 'list', 'text'] :
    mode === 'text' ? ['text'] :
    ['list', 'buttons', 'text'];

  if (routed.type === 'menu') {
    const res = await enviarComFallback(
      destinoEnvio,
      {
        list: buildOperatorMenuListMessage(),
        buttons: buildOperatorMenuPrimaryButtons(),
        text: buildOperatorMenuTextFallback(),
      },
      preferredOrder,
      adapter
    );
    if (res.ok && res.usedKind === 'text') {
      await store.set(chaveCanonica, PENDING_STATES.MENU_NUMERIC_FALLBACK);
    } else if (res.ok) {
      await store.clear(chaveCanonica);
    }
    return { handled: true, action: 'menu_sent', usedKind: res.usedKind };
  }

  if (routed.type === 'more_menu') {
    const res = await enviarComFallback(
      destinoEnvio,
      {
        buttons: buildOperatorMenuSecondaryButtons(),
        list: buildOperatorMenuListMessage(),
        text: buildOperatorMenuTextFallback(),
      },
      ['buttons', 'list', 'text'],
      adapter
    );
    if (res.ok && res.usedKind === 'text') {
      await store.set(chaveCanonica, PENDING_STATES.MENU_NUMERIC_FALLBACK);
    }
    return { handled: true, action: 'more_menu_sent', usedKind: res.usedKind };
  }

  if (routed.type === 'cancel') {
    await store.clear(chaveCanonica);
    await adapter.enviarTexto(destinoEnvio, '*Ação cancelada.*\n\nNenhuma alteração foi feita.');
    return { handled: true, action: 'cancelled' };
  }

  const { command, productName } = routed;
  if (!command) return { handled: false };

  if (command.action === 'falta' || command.action === 'tem') {
    const isOut = command.action === 'falta';
    if (!productName) {
      await store.set(
        chaveCanonica,
        isOut ? PENDING_STATES.AWAITING_PRODUCT_OUT_OF_STOCK : PENDING_STATES.AWAITING_PRODUCT_IN_STOCK
      );
      const prompt = isOut
        ? '*Marcar produto em falta*\n\nDigite o nome do corte ou produto que acabou:'
        : '*Liberar produto no estoque*\n\nDigite o nome do corte ou produto que voltou:';
      await enviarComFallback(
        destinoEnvio,
        {
          buttons: buildCancelPromptButtons(prompt),
          text: { kind: 'text', text: `${prompt}\n\nPara desistir, digite *#cancelar*.` },
        },
        ['buttons', 'text'],
        adapter
      );
      return { handled: true, action: isOut ? 'awaiting_falta_product' : 'awaiting_tem_product' };
    }

    await store.clear(chaveCanonica);
    const itens = String(productName).split(/[,;\n]+/).map((s) => s.trim()).filter(Boolean);
    for (const item of itens) {
      if (isOut && typeof handlers.marcarFalta === 'function') await handlers.marcarFalta(item);
      if (!isOut && typeof handlers.liberarProduto === 'function') await handlers.liberarProduto(item);
    }
    const labelItens = itens.join(', ');
    const confirmText = isOut
      ? `*Produto marcado em falta*\n\n*${labelItens}* foi retirado da disponibilidade hoje.`
      : `*Produto liberado no estoque*\n\n*${labelItens}* já pode ser oferecido novamente.`;
    const fallbackText = `${confirmText}\n\nPara desfazer, digite *${isOut ? '#tem ' : '#falta '}${labelItens}*.`;
    await enviarComFallback(
      destinoEnvio,
      {
        buttons: buildUndoStockButton({ actionExecuted: command.action, productName: labelItens, text: confirmText }),
        text: { kind: 'text', text: fallbackText },
      },
      ['buttons', 'text'],
      adapter
    );
    return { handled: true, action: isOut ? 'marked_out_of_stock' : 'marked_in_stock', productName: labelItens };
  }

  await store.clear(chaveCanonica);

  if (command.action === 'ver_faltas' && typeof handlers.executarComandoLegado === 'function') {
    await handlers.executarComandoLegado('#falta');
    return { handled: true, action: 'ver_faltas' };
  }
  if (command.action === 'metricas' && typeof handlers.executarComandoLegado === 'function') {
    await handlers.executarComandoLegado('#metricas');
    return { handled: true, action: 'metricas' };
  }
  if (command.action === 'fechamento' && typeof handlers.executarComandoLegado === 'function') {
    await handlers.executarComandoLegado('#fechamento');
    return { handled: true, action: 'fechamento' };
  }
  if (command.action === 'ativar' && typeof handlers.executarComandoLegado === 'function') {
    await handlers.executarComandoLegado('#ativar');
    return { handled: true, action: 'ativar' };
  }
  if (command.action === 'pausar' && typeof handlers.executarComandoLegado === 'function') {
    await handlers.executarComandoLegado('#pausar');
    return { handled: true, action: 'pausar' };
  }
  if (command.action === 'reset' && typeof handlers.reiniciarChat === 'function') {
    await handlers.reiniciarChat();
    await adapter.enviarTexto(destinoEnvio, '*Atendimento reiniciado.*\n\nSessão limpa e pronta para um novo pedido.');
    return { handled: true, action: 'session_reset' };
  }
  if (command.action === 'gestor') {
    const gestorUrl = `${(process.env.CLOUD_API_URL || 'https://coisasdaroca-core.onrender.com').replace(/\/$/, '')}/gestor`;
    await adapter.enviarTexto(destinoEnvio, `*ACR Gestor — Coisas da Roça*\n\nAcesse o painel no celular:\n${gestorUrl}`);
    return { handled: true, action: 'gestor_link_sent' };
  }

  return { handled: false };
}

module.exports = {
  COMMAND_IDS,
  PENDING_STATES,
  COMMAND_LIST,
  MENU_ALIASES,
  sanitizeWhatsAppText,
  normalizeLookupText,
  buildOperatorMenuListMessage,
  buildOperatorMenuPrimaryButtons,
  buildOperatorMenuSecondaryButtons,
  buildOperatorMenuTextFallback,
  buildCancelPromptButtons,
  buildUndoStockButton,
  createPendingStateStore,
  routeInteractiveEvent,
  enviarComFallback,
  createWapiMenuAdapter,
  processarEventoOperador,
};
