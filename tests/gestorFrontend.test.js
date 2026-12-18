'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const helpers = require('../src/assets/gestor-helpers');

test('API_BASE aponta para Render em produção e buildApiUrl monta caminhos absolutos', () => {
  assert.equal(helpers.API_BASE, 'https://coisasdaroca-core.onrender.com/api/gestor');
  assert.equal(
    helpers.buildApiUrl('/overview'),
    'https://coisasdaroca-core.onrender.com/api/gestor/overview'
  );
  assert.equal(
    helpers.buildApiUrl('comandas?limit=10'),
    'https://coisasdaroca-core.onrender.com/api/gestor/comandas?limit=10'
  );
});

test('buildGestorHeaders omite x-gestor-pin sem PIN e envia quando configurado', () => {
  const semPin = helpers.buildGestorHeaders('');
  assert.equal(semPin['Content-Type'], 'application/json');
  assert.equal('x-gestor-pin' in semPin, false);

  const comPin = helpers.buildGestorHeaders(' 2026 ');
  assert.equal(comPin['x-gestor-pin'], '2026');
});

test('buildVcfUrl monta links reais de exportação 7 dias e base completa', () => {
  assert.equal(
    helpers.buildVcfUrl(7),
    'https://coisasdaroca-core.onrender.com/api/gestor/contatos/export.vcf?dias=7'
  );
  assert.equal(
    helpers.buildVcfUrl(0),
    'https://coisasdaroca-core.onrender.com/api/gestor/contatos/export.vcf'
  );
  assert.equal(
    helpers.buildVcfUrl(7, '9999'),
    'https://coisasdaroca-core.onrender.com/api/gestor/contatos/export.vcf?dias=7&pin=9999'
  );
});

test('formatarStatusImpressora exibe texto direto de balcão e detalhe técnico discreto', () => {
  const on = helpers.formatarStatusImpressora({
    online: true,
    host: 'DESKTOP-79RQKIL',
    version: '3.5',
    ultimoPingSeg: 4,
  });
  assert.equal(on.online, true);
  assert.equal(on.tituloHumano, 'Conectada agora (Caixa 1)');
  assert.equal(on.resumoCurto, 'Conectada · há 4s');
  assert.equal(on.detalheCompleto, 'Online · DESKTOP-79RQKIL · v3.5 · há 4s');
  assert.equal(on.detalheSemStatus, 'DESKTOP-79RQKIL · v3.5 · há 4s');

  const off = helpers.formatarStatusImpressora({
    online: false,
    host: 'DESKTOP-CAIXA',
    version: '-',
    ultimoPingSeg: null,
  });
  assert.equal(off.online, false);
  assert.equal(off.tituloHumano, 'Sem sinal no Caixa 1');
  assert.equal(off.detalheCompleto, 'Offline · DESKTOP-CAIXA · sem sinal');
});

test('formatarTipoComanda, formatarStatusComanda, filtrarComandas e contarComandasPorFiltro funcionam', () => {
  assert.equal(helpers.formatarTipoComanda('ACOUGUE'), 'Açougue');
  assert.equal(helpers.formatarTipoComanda('MERCEARIA'), 'Mercearia');
  assert.equal(helpers.formatarStatusComanda('IMPRESSO').label, 'Impressa');
  assert.equal(helpers.formatarStatusComanda('IMPRESSO').precisaAtencao, false);
  assert.equal(helpers.formatarStatusComanda('ERRO').precisaAtencao, true);
  assert.equal(helpers.formatarStatusComanda('PENDENTE').precisaAtencao, true);

  const fila = [
    { id: 1, status: 'IMPRESSO' },
    { id: 2, status: 'PENDENTE' },
    { id: 3, status: 'ERRO' },
  ];
  assert.equal(helpers.filtrarComandas(fila, 'TODAS').length, 3);
  assert.equal(helpers.filtrarComandas(fila, 'IMPRESSAS').length, 1);
  assert.equal(helpers.filtrarComandas(fila, 'PENDENTES').length, 2);

  const counts = helpers.contarComandasPorFiltro(fila);
  assert.deepEqual(counts, { todas: 3, impressas: 1, pendentes: 2, erros: 1, temAlerta: true });
});

test('CATEGORIAS_DAM possui os 6 grupos reais da DAM e prioriza faltas ativas no topo', () => {
  const ids = helpers.CATEGORIAS_DAM.map((c) => c.id);
  assert.deepEqual(ids, ['principais', 'bovinos', 'suinos', 'frango', 'carneiro', 'agua']);

  const bovinos = helpers.montarListaFaltasPorCategoria('bovinos', ['Contra File', 'Rabada'], []);
  assert.equal(bovinos.length, 21);
  assert.equal(bovinos[0].nome, 'Contra-Filé');
  assert.equal(bovinos[0].emFalta, true);
  assert.equal(bovinos[1].nome, 'Rabada');
  assert.equal(bovinos[1].emFalta, true);

  const carneiro = helpers.montarListaFaltasPorCategoria('carneiro', [], []);
  assert.deepEqual(carneiro.map((c) => c.nome), ['Carré de Carneiro', 'Costela de Carneiro', 'Pernil de Carneiro']);

  const agua = helpers.montarListaFaltasPorCategoria('agua', ['Água Serra do Segredo 20L'], []);
  assert.equal(agua[0].nome, 'Água Serra do Segredo 20L');
  assert.equal(agua[0].emFalta, true);
});

test('resolverSpintaxPreview, limparPreviewEditorial e resolverMensagemCompletaCampanha', () => {
  const res = helpers.resolverSpintaxPreview(
    '{Olá|Oi|Bom dia}, {nome}! {Sextou no Coisas da Roça!|Fim de semana chegou!}',
    'Diogo'
  );
  assert.equal(res, 'Olá, Diogo! Sextou no Coisas da Roça!');

  const editorial = helpers.limparPreviewEditorial(
    'Olá, {nome}! Sextou no Coisas da Roça! 🥩 {Chegaram cortes nob',
    'Cliente'
  );
  assert.equal(editorial, 'Olá, Cliente! Sextou no Coisas da Roça! Chegaram cortes nob…');

  const completa = helpers.resolverMensagemCompletaCampanha(
    {
      titulo: 'Churrasco',
      tipoCoorte: 'CHURRASCO_SEXTA',
      textoPreview: 'Olá, Cliente! Sextou...',
    },
    [
      {
        id: 'CHURRASCO_SEXTA',
        tipoCoorte: 'CHURRASCO_SEXTA',
        templateSpintax: '{Olá|Oi}, {nome}! Sextou com picanha e costela no Coisas da Roça!',
      },
    ],
    ''
  );
  assert.equal(completa.origem, 'template');
  assert.equal(completa.texto, 'Olá, Cliente! Sextou com picanha e costela no Coisas da Roça!');
});

test('calcularDimensoesCanvas limita largura máxima a 1080px preservando proporção', () => {
  assert.deepEqual(helpers.calcularDimensoesCanvas(2160, 1440, 1080), { width: 1080, height: 720 });
  assert.deepEqual(helpers.calcularDimensoesCanvas(800, 600, 1080), { width: 800, height: 600 });
});

test('reordenarFotos, removerFoto e validarPayloadCampanha funcionam com segurança', () => {
  assert.deepEqual(helpers.reordenarFotos(['a', 'b', 'c'], 1, -1), ['b', 'a', 'c']);
  assert.deepEqual(helpers.reordenarFotos(['a', 'b', 'c'], 0, -1), ['a', 'b', 'c']);
  assert.deepEqual(helpers.removerFoto(['a', 'b', 'c'], 1), ['a', 'c']);

  const invalido = helpers.validarPayloadCampanha({ texto: '   ', imagensBase64: [] });
  assert.equal(invalido.valido, false);

  const valido = helpers.validarPayloadCampanha({
    titulo: 'Ofertas Quinta',
    texto: 'Oi {nome}',
    tipoCoorte: 'CHURRASCO_SEXTA',
    imagensBase64: ['data:image/jpeg;base64,abc'],
    loteDiarioMax: 250,
    metaTotal: 350,
    publicarStatus: true,
  });
  assert.equal(valido.valido, true);
  assert.equal(valido.dados.loteDiarioMax, 250);
  assert.equal(valido.dados.metaTotal, 350);
  assert.equal(valido.dados.publicarStatus, true);
});

test('calcularDesossaPeca e gerarCenariosMargem calculam custo real, peça inteira e 4 cenários', () => {
  const calc = helpers.calcularDesossaPeca({
    compraKg: 32.5,
    quebraPct: 18,
    margemPct: 35,
    pesoKg: 12.5,
  });
  assert.equal(calc.custoRealKg, 39.63);
  assert.equal(calc.precoSugeridoKg, 53.50);
  assert.equal(calc.lucroKg, 13.87);
  assert.equal(calc.kgAproveitado, 10.25);
  assert.equal(calc.kgQuebra, 2.25);
  assert.equal(calc.custoTotalPeca, 406.25);
  assert.equal(calc.custoQuebra, 73.13);
  assert.equal(calc.faturamentoPeca, 548.38);
  assert.equal(calc.lucroTotalPeca, 142.13);

  const cenarios = helpers.gerarCenariosMargem(32.5, 18, [25, 30, 35, 40]);
  assert.equal(cenarios.length, 4);
  assert.equal(cenarios[0].margemPct, 25);
  assert.equal(cenarios[0].precoSugeridoKg, 49.54);
  assert.equal(cenarios[3].margemPct, 40);
  assert.equal(cenarios[3].precoSugeridoKg, 55.48);
  assert.ok(helpers.PRESETS_DESOSSA_DAM.length >= 12);
});

test('calcularEstimativaCampanha projeta dias úteis conforme clientes prontos e cota diária', () => {
  const est1 = helpers.calcularEstimativaCampanha({
    clientesElegiveis: 993,
    metaTotal: 0,
    loteDiarioMax: 250,
  });
  assert.equal(est1.alvoClientes, 993);
  assert.equal(est1.diasEstimados, 4);
  assert.equal(est1.resumoCurto, '993 clientes ÷ 250/dia ≈ 4 dias úteis');

  const est2 = helpers.calcularEstimativaCampanha({
    clientesElegiveis: 993,
    metaTotal: 200,
    loteDiarioMax: 250,
  });
  assert.equal(est2.alvoClientes, 200);
  assert.equal(est2.diasEstimados, 1);
  assert.equal(est2.resumoCurto, '200 clientes ÷ 250/dia ≈ 1 dia útil');
});

test('filtrarComandasComBusca e calcularResumoFinanceiro retornam valores consistentes', () => {
  const comandas = [
    { id: 1, pedido_id: 'BAL-4767', cliente_nome: 'Eliane Maria', tipo_comanda: 'ACOUGUE', status: 'IMPRESSO' },
    { id: 2, pedido_id: 'CLI-8186', cliente_nome: 'Diogo Rocha', tipo_comanda: 'MERCEARIA', status: 'PENDENTE' },
  ];
  assert.equal(helpers.filtrarComandasComBusca(comandas, 'TODAS', 'eliane').length, 1);
  assert.equal(helpers.filtrarComandasComBusca(comandas, 'TODAS', '8186')[0].id, 2);
  assert.equal(helpers.filtrarComandasComBusca(comandas, 'PENDENTES', 'eliane').length, 0);

  const resumo = helpers.calcularResumoFinanceiro(
    [
      { valor: 100.5, status: 'pendente' },
      { valor: 250.25, status: 'aprovado' },
    ],
    [
      { valor: 120.0, pago: false, status: 'trabalho' },
      { valor: 80.75, pago: true, status: 'aprovado' },
    ]
  );
  assert.equal(resumo.pixConfirmado, 250.25);
  assert.equal(resumo.pixPendente, 100.5);
  assert.equal(resumo.pixPendenteQtd, 1);
  assert.equal(resumo.totalEntradasPix, 350.75);
  assert.equal(resumo.notasTotal, 200.75);
  assert.equal(resumo.notasAPagar, 120.0);
  assert.equal(resumo.notasAPagarQtd, 1);
  assert.equal(resumo.saldoOperacional, 150.0);
});

test('determinarModoInstalacaoPwa oculta em standalone e detecta native, ios e manual', () => {
  assert.deepEqual(
    helpers.determinarModoInstalacaoPwa({
      isStandalone: true,
      userAgent: 'Mozilla/5.0 (iPhone)',
      temDeferredPrompt: true,
      dispensado: false,
    }),
    { exibir: false, modo: 'instalado', mostrarAtalhoAjuda: false }
  );

  assert.deepEqual(
    helpers.determinarModoInstalacaoPwa({
      isStandalone: false,
      userAgent: 'Mozilla/5.0 (Linux; Android 14)',
      temDeferredPrompt: true,
      dispensado: false,
    }),
    { exibir: true, modo: 'native', mostrarAtalhoAjuda: true }
  );

  assert.deepEqual(
    helpers.determinarModoInstalacaoPwa({
      isStandalone: false,
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)',
      temDeferredPrompt: false,
      dispensado: false,
    }),
    { exibir: true, modo: 'ios', mostrarAtalhoAjuda: true }
  );

  assert.deepEqual(
    helpers.determinarModoInstalacaoPwa({
      isStandalone: false,
      userAgent: 'Mozilla/5.0 (Windows NT 10.0)',
      temDeferredPrompt: false,
      dispensado: true,
    }),
    { exibir: false, modo: 'manual', mostrarAtalhoAjuda: true }
  );

  assert.deepEqual(
    helpers.determinarModoInstalacaoPwa({
      isStandalone: false,
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)',
      temDeferredPrompt: false,
      dispensado: true,
      forcar: true,
    }),
    { exibir: true, modo: 'ios', mostrarAtalhoAjuda: true }
  );
});
