'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  COMMAND_IDS,
  PENDING_STATES,
  sanitizeWhatsAppText,
  buildOperatorMenuListMessage,
  buildOperatorMenuPrimaryButtons,
  buildOperatorMenuSecondaryButtons,
  buildUndoStockButton,
  createPendingStateStore,
  routeInteractiveEvent,
  enviarComFallback,
  processarEventoOperador,
} = require('../src/services/operatorMenuService');

const { extrairSelecaoInterativa } = require('../src/services/whatsappUniversalAdapter');

test('respeita limites do WhatsApp nos builders de botões e listas', () => {
  const primary = buildOperatorMenuPrimaryButtons();
  assert.equal(primary.buttons.length, 3);
  for (const btn of primary.buttons) {
    assert.ok(btn.label.length <= 20, `Label acima de 20 chars: ${btn.label}`);
  }

  const secondary = buildOperatorMenuSecondaryButtons();
  assert.equal(secondary.buttons.length, 3);
  for (const btn of secondary.buttons) {
    assert.ok(btn.label.length <= 20, `Label acima de 20 chars: ${btn.label}`);
  }

  const list = buildOperatorMenuListMessage();
  assert.equal(list.sections.length, 2);
  const totalRows = list.sections.reduce((acc, s) => acc + s.rows.length, 0);
  assert.equal(totalRows, 9);
  for (const sec of list.sections) {
    assert.ok(sec.title.length <= 24);
    for (const row of sec.rows) {
      assert.ok(row.title.length <= 24, `Row title acima de 24 chars: ${row.title}`);
    }
  }

  const undo = buildUndoStockButton({ actionExecuted: 'falta', productName: 'Picanha bovina', text: 'OK' });
  assert.ok(undo.buttons[0].id.startsWith(COMMAND_IDS.UNDO_FALTA_PREFIX));
  assert.ok(undo.buttons[0].label.length <= 20);
});

test('extrairSelecaoInterativa cobre W-API plano, buttonsResponseMessage, listResponseMessage e interactiveResponseMessage', () => {
  const flat = extrairSelecaoInterativa({}, { selectedButtonId: COMMAND_IDS.FALTA, selectedDisplayText: 'Marcar Falta' });
  assert.equal(flat.source, 'button');
  assert.equal(flat.id, COMMAND_IDS.FALTA);

  const btnMsg = extrairSelecaoInterativa({
    buttonsResponseMessage: { selectedButtonId: COMMAND_IDS.METRICAS, selectedDisplayText: 'Métricas' },
  }, {});
  assert.equal(btnMsg.source, 'button');
  assert.equal(btnMsg.id, COMMAND_IDS.METRICAS);

  const listMsg = extrairSelecaoInterativa({
    listResponseMessage: { singleSelectReply: { selectedRowId: COMMAND_IDS.FECHAMENTO }, title: 'Resumo' },
  }, {});
  assert.equal(listMsg.source, 'list');
  assert.equal(listMsg.id, COMMAND_IDS.FECHAMENTO);

  const nativeFlow = extrairSelecaoInterativa({
    interactiveResponseMessage: {
      nativeFlowResponseMessage: { paramsJson: JSON.stringify({ id: COMMAND_IDS.GESTOR, title: 'App' }) },
    },
  }, {});
  assert.equal(nativeFlow.source, 'interactive');
  assert.equal(nativeFlow.id, COMMAND_IDS.GESTOR);
});

test('fluxo guiado de operador: #menu -> clique Marcar Falta -> digita Picanha -> Desfazer', async () => {
  const sent = [];
  const faltas = [];
  const liberados = [];
  const mem = new Map();
  const mockRedis = {
    async salvarJsonComTtl(k, v) { mem.set(k, v); return true; },
    async obterJsonComTtl(k) { return mem.get(k) || null; },
    async removerChaveJson(k) { mem.delete(k); return true; },
  };
  const mockAdapter = {
    async enviarListaNativa(to, spec) { sent.push({ kind: 'list', to, spec }); return { ok: true, data: { messageId: 'm1' } }; },
    async enviarBotoesNativos(to, spec) { sent.push({ kind: 'buttons', to, spec }); return { ok: true, data: { messageId: 'm2' } }; },
    async enviarTexto(to, text) { sent.push({ kind: 'text', to, text }); return { messageId: 'm3' }; },
  };
  const handlers = {
    marcarFalta: async (item) => faltas.push(item),
    liberarProduto: async (item) => liberados.push(item),
    reiniciarChat: async () => {},
    executarComandoLegado: async () => {},
  };

  const s1 = await processarEventoOperador({
    chaveCanonica: '5522999766763',
    destinoEnvio: '5522999766763@s.whatsapp.net',
    texto: '#menu',
    autorizado: true,
    redisService: mockRedis,
    adapter: mockAdapter,
    handlers,
  });
  assert.equal(s1.action, 'menu_sent');
  assert.equal(s1.usedKind, 'list');

  const s2 = await processarEventoOperador({
    chaveCanonica: '5522999766763',
    destinoEnvio: '5522999766763@s.whatsapp.net',
    interactiveId: COMMAND_IDS.FALTA,
    autorizado: true,
    redisService: mockRedis,
    adapter: mockAdapter,
    handlers,
  });
  assert.equal(s2.action, 'awaiting_falta_product');

  const s3 = await processarEventoOperador({
    chaveCanonica: '5522999766763',
    destinoEnvio: '5522999766763@s.whatsapp.net',
    texto: 'Picanha',
    autorizado: true,
    redisService: mockRedis,
    adapter: mockAdapter,
    handlers,
  });
  assert.equal(s3.action, 'marked_out_of_stock');
  assert.deepEqual(faltas, ['Picanha']);

  const s4 = await processarEventoOperador({
    chaveCanonica: '5522999766763',
    destinoEnvio: '5522999766763@s.whatsapp.net',
    interactiveId: `${COMMAND_IDS.UNDO_FALTA_PREFIX}${encodeURIComponent('Picanha')}`,
    autorizado: true,
    redisService: mockRedis,
    adapter: mockAdapter,
    handlers,
  });
  assert.equal(s4.action, 'marked_in_stock');
  assert.deepEqual(liberados, ['Picanha']);
});

test('fallback automático list -> buttons -> text + resposta numérica e bloqueio não autorizado', async () => {
  const attempts = [];
  const adapter = {
    async enviarListaNativa() { attempts.push('list'); return { ok: false }; },
    async enviarBotoesNativos() { attempts.push('buttons'); return { ok: false }; },
    async enviarTexto(to, text) { attempts.push('text'); return { ok: true, text }; },
  };
  const res = await enviarComFallback(
    '5522999766763',
    {
      list: buildOperatorMenuListMessage(),
      buttons: buildOperatorMenuPrimaryButtons(),
      text: { kind: 'text', text: 'Menu texto' },
    },
    ['list', 'buttons', 'text'],
    adapter
  );
  assert.equal(res.ok, true);
  assert.equal(res.usedKind, 'text');
  assert.deepEqual(attempts, ['list', 'buttons', 'text']);

  const routed = routeInteractiveEvent({ text: '3' }, { state: PENDING_STATES.MENU_NUMERIC_FALLBACK });
  assert.equal(routed.command.action, 'ver_faltas');

  const blocked = await processarEventoOperador({
    chaveCanonica: '5522988887777',
    destinoEnvio: '5522988887777@s.whatsapp.net',
    texto: '#menu',
    autorizado: false,
    adapter,
    handlers: {},
  });
  assert.equal(blocked.handled, false);

  const store = createPendingStateStore(null);
  await store.set('k', PENDING_STATES.AWAITING_PRODUCT_IN_STOCK, 60);
  assert.equal((await store.get('k')).state, PENDING_STATES.AWAITING_PRODUCT_IN_STOCK);
  await store.clear('k');
  assert.equal(await store.get('k'), null);
});

test('sanitizeWhatsAppText remove menção à marca Toledo', () => {
  const cleaned = sanitizeWhatsAppText('Peso conferido na balança Toledo\n\n\nPronto');
  assert.equal(cleaned.includes('Toledo'), false);
  assert.ok(cleaned.includes('balança'));
});

test('isTelefoneComandoAutorizado permite apenas Thiago e Loja (bloqueia Diogo nos comandos #)', () => {
  const { isTelefoneComandoAutorizado } = require('../src/services/operacoesHibridasDiogoService');
  // Thiago Vitalino (Engenharia) — autorizado
  assert.equal(isTelefoneComandoAutorizado('5522998586180'), true);
  assert.equal(isTelefoneComandoAutorizado('5522998586180@s.whatsapp.net'), true);
  assert.equal(isTelefoneComandoAutorizado('lid:173679971422247'), true);
  // WhatsApp oficial da Loja — autorizado
  assert.equal(isTelefoneComandoAutorizado('5522997621921'), true);
  assert.equal(isTelefoneComandoAutorizado('lid:99746387607644'), true);
  // Diogo Farah — NÃO autorizado para comandos # no WhatsApp
  assert.equal(isTelefoneComandoAutorizado('5522999766763'), false);
  assert.equal(isTelefoneComandoAutorizado('5522999766763@s.whatsapp.net'), false);
  assert.equal(isTelefoneComandoAutorizado('lid:214516470173898'), false);
  // Terceiro desconhecido — bloqueado
  assert.equal(isTelefoneComandoAutorizado('5522988887777'), false);
});
