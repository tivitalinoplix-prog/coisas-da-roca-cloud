'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

const {
  criarRotasGestorWhatsapp,
  gerarVCardContatos,
} = require('../src/routes/gestorWhatsappRoutes');

function criarServidorTeste(overrides = {}) {
  let pausadoGlobal = false;
  const faltasSet = new Set(['Cupim']);
  let campanhaAtual = null;
  let abortoCampanha = false;
  const enviosWhatsapp = [];
  const filaComandas = [
    {
      id: 'job-1',
      pedido_id: 'BAL-6404',
      cliente_nome: 'Kamylla',
      cliente_telefone: '5522998743264',
      tipo_comanda: 'ACOUGUE',
      dados_formatados_escpos: 'BASE64_CMD_1',
      status: 'IMPRESSO',
      erro_mensagem: null,
      criado_em: '2026-12-17T15:48:57.000Z',
      impresso_em: '2026-12-17T15:49:29.000Z',
    },
  ];

  const deps = {
    db: {
      pool: {
        async query(sql, params = []) {
          const s = String(sql);
          if (s.includes('FROM public.clientes') && s.includes('COUNT(*) FILTER')) {
            return { rows: [{ ativos: 1835, elegiveis_br: 971, com_nome: 154, opt_out: 14 }] };
          }
          if (s.includes('endereco_padrao')) {
            return { rows: [{ enderecos_salvos: 82 }] };
          }
          if (s.includes('FROM public.fila_impressao') && s.includes('COUNT(*)')) {
            return { rows: [{ total_hoje: 12, impressas_hoje: 11, pendentes_hoje: 1 }] };
          }
          if (s.includes('FROM public.fila_impressao') && s.includes('WHERE id = $1')) {
            const achado = filaComandas.find((x) => x.id === params[0]);
            return { rows: achado ? [achado] : [] };
          }
          if (s.includes('INSERT INTO public.fila_impressao')) {
            const novo = {
              id: 'job-2',
              pedido_id: params[0],
              cliente_telefone: params[1],
              cliente_nome: params[2],
              tipo_comanda: params[3],
              dados_formatados_escpos: params[4],
              status: 'PENDENTE',
              criado_em: new Date().toISOString(),
            };
            filaComandas.unshift(novo);
            return { rows: [novo] };
          }
          if (s.includes('FROM public.fila_impressao')) {
            return { rows: filaComandas.slice(0, params[0] || 20) };
          }
          if (s.includes('SELECT telefone, nome, ultima_compra')) {
            return {
              rows: [
                { telefone: '5522998743264', nome: 'Kamylla', ultima_compra: '2026-12-17T15:00:00Z' },
                { telefone: '5522999766763', nome: 'Diogo Equipe Bloqueado', ultima_compra: '2026-12-17T15:00:00Z' },
                { telefone: '5522998586865', nome: 'Cliente WhatsApp', ultima_compra: '2026-12-16T14:00:00Z' },
              ],
            };
          }
          return { rows: [] };
        },
      },
    },
    redisService: {
      isRedisConectado: () => true,
      async listarFaltas() {
        return Array.from(faltasSet);
      },
      async adicionarFalta(item) {
        faltasSet.add(item);
      },
      async removerFalta(item) {
        for (const f of Array.from(faltasSet)) {
          if (f.toLowerCase() === String(item).toLowerCase()) faltasSet.delete(f);
        }
      },
      async obterCampanhaProgramada() {
        return campanhaAtual;
      },
      async salvarCampanhaProgramada(c) {
        campanhaAtual = c;
      },
      async definirAbortarCampanha(v) {
        abortoCampanha = Boolean(v);
      },
    },
    whatsappAdapter: {
      async enviarImagemUniversal(tel, img, legenda) {
        enviosWhatsapp.push({ tipo: 'imagem', tel, img, legenda });
        return { messageId: 'msg-img-1' };
      },
      async enviarTextoUniversal(tel, texto) {
        enviosWhatsapp.push({ tipo: 'texto', tel, texto });
        return { messageId: 'msg-txt-1' };
      },
      async publicarStatusWhatsApp({ texto }) {
        enviosWhatsapp.push({ tipo: 'status', texto });
        return { ok: true };
      },
    },
    disparoHumanizadoService: {
      obterTotalDisparosHojePersistido: async () => 37,
      isJanelaComercialPermitida: () => true,
      calcularProximaJanelaComercialBRT: () => ({ timestampMs: Date.now() + 3600000, label: 'Hoje às 14:00' }),
      isContatoBloqueadoCampanha: (tel) => String(tel).endsWith('99766763'),
      formatarMensagemParaCliente: (tpl, nome) => String(tpl).replace(/\{nome\}/gi, nome),
    },
    produtosService: {
      carregarCatalogo: () => [
        { nome: 'Sorvete Napolitano Nutribon', preco: 29.99 },
        { nome: 'Queijo Minas Frescal', preco: 24.5 },
      ],
    },
    executarFechamentoExpediente: async () => ({ totalPedidos: 12, faturamentoTotal: 1500 }),
    sincronizarPausaGlobal: async () => pausadoGlobal,
    setPausaGlobal: async (val) => {
      pausadoGlobal = Boolean(val);
    },
    obterPollersAtivos: () => [
      { host: 'DESKTOP-79RQKIL', printer: 'MP-100S TH', version: '3.5', ultimoPollMs: Date.now() - 3000 },
    ],
    campanhasCatalogo: {
      listarCampanhasDisponiveis: () => [{ id: 'CHURRASCO_SEXTA', tipoCoorte: 'CHURRASCO_SEXTA', titulo: 'Churrasco', templateSpintax: 'Oi {nome}' }],
    },
    ...overrides,
  };

  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use('/api/gestor', criarRotasGestorWhatsapp(deps));

  return {
    app,
    state: {
      getPausado: () => pausadoGlobal,
      getCampanha: () => campanhaAtual,
      getAborto: () => abortoCampanha,
      enviosWhatsapp,
    },
  };
}

async function withServer(app, fn) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('GET /api/gestor/overview retorna consolidado real e nunca vaza base64 de campanha', async () => {
  const { app, state } = criarServidorTeste();
  await withServer(app, async (base) => {
    const rProg = await fetch(`${base}/api/gestor/campanha/programar`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        titulo: 'Oferta Teste',
        texto: 'Oi {nome}!',
        imagensBase64: ['data:image/jpeg;base64,AAA_SUPER_LONGO'],
      }),
    });
    assert.equal(rProg.status, 200);

    const res = await fetch(`${base}/api/gestor/overview`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.robo.ativo, true);
    assert.equal(data.impressora.online, true);
    assert.equal(data.impressora.host, 'DESKTOP-79RQKIL');
    assert.equal(data.campanha.ativa, true);
    assert.equal(data.campanha.totalPaginas, 1);
    assert.equal(data.campanha.imagensBase64, undefined);
    assert.equal(data.antiBan.enviadosHoje, 37);
    assert.equal(data.antiBan.elegiveisBr, 971);
    assert.equal(data.comandasHoje.total, 12);
    assert.deepEqual(data.faltas, ['Cupim']);
    assert.equal(state.getCampanha().imagensBase64.length, 1);
  });
});

test('POST /api/gestor/bot/toggle pausa e reativa robo global', async () => {
  const { app } = criarServidorTeste();
  await withServer(app, async (base) => {
    const r1 = await fetch(`${base}/api/gestor/bot/toggle`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const d1 = await r1.json();
    assert.equal(d1.pausado, true);
    assert.equal(d1.ativo, false);

    const r2 = await fetch(`${base}/api/gestor/bot/toggle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pausado: false }),
    });
    const d2 = await r2.json();
    assert.equal(d2.pausado, false);
    assert.equal(d2.ativo, true);
  });
});

test('rupturas: GET busca catalogo, POST toggle alterna falta e POST limpar zera tudo', async () => {
  const { app } = criarServidorTeste();
  await withServer(app, async (base) => {
    const rGet = await fetch(`${base}/api/gestor/rupturas?q=sorvete`);
    const dGet = await rGet.json();
    assert.equal(dGet.ok, true);
    assert.equal(dGet.catalogoBusca.length, 1);
    assert.equal(dGet.catalogoBusca[0].nome, 'Sorvete Napolitano Nutribon');

    const rTog = await fetch(`${base}/api/gestor/rupturas/toggle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ item: 'Picanha', emFalta: true }),
    });
    const dTog = await rTog.json();
    assert.equal(dTog.emFalta, true);
    assert.ok(dTog.faltas.includes('Picanha'));

    const rLimpar = await fetch(`${base}/api/gestor/rupturas/limpar`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const dLimpar = await rLimpar.json();
    assert.deepEqual(dLimpar.faltas, []);
  });
});

test('comandas: lista fila real e reimprime gerando sufixo -2VIA', async () => {
  const { app } = criarServidorTeste();
  await withServer(app, async (base) => {
    const rList = await fetch(`${base}/api/gestor/comandas?limit=5`);
    const dList = await rList.json();
    assert.equal(dList.itens.length, 1);
    assert.equal(dList.itens[0].pedido_id, 'BAL-6404');

    const rReimp = await fetch(`${base}/api/gestor/comandas/job-1/reimprimir`, { method: 'POST' });
    const dReimp = await rReimp.json();
    assert.equal(rReimp.status, 200);
    assert.equal(dReimp.job.pedido_id, 'BAL-6404-2VIA');
    assert.equal(dReimp.job.status, 'PENDENTE');
  });
});

test('GET /api/gestor/contatos/export.vcf gera vCard 3.0 excluindo equipe/bloqueados', async () => {
  const { app } = criarServidorTeste();
  await withServer(app, async (base) => {
    const res = await fetch(`${base}/api/gestor/contatos/export.vcf?dias=7`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/vcard/i);
    const vcf = await res.text();
    assert.match(vcf, /BEGIN:VCARD/);
    assert.match(vcf, /FN:ACR - Kamylla/);
    assert.match(vcf, /TEL;TYPE=CELL:\+5522998743264/);
    assert.match(vcf, /FN:ACR Cliente 6865/);
    assert.ok(!vcf.includes('999766763'), 'Contato bloqueado da equipe nao deve ser exportado');
  });
});

test('campanha: testar envia direto, programar agenda no Redis e parar cancela', async () => {
  const { app, state } = criarServidorTeste();
  await withServer(app, async (base) => {
    const rTest = await fetch(`${base}/api/gestor/campanha/testar`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        texto: 'Oi {nome}!',
        imagensBase64: ['data:image/jpeg;base64,IMG1'],
        destinoTeste: '5522999766763',
      }),
    });
    assert.equal(rTest.status, 200);
    assert.equal(state.enviosWhatsapp.length, 1);
    assert.equal(state.enviosWhatsapp[0].legenda, 'Oi Diogo!');

    const rProg = await fetch(`${base}/api/gestor/campanha/programar`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        titulo: 'Oferta Relampago',
        texto: 'Texto {nome}',
        imagensBase64: ['data:image/jpeg;base64,IMG1', 'data:image/jpeg;base64,IMG2'],
        publicarStatus: true,
      }),
    });
    const dProg = await rProg.json();
    assert.equal(dProg.ok, true);
    assert.equal(dProg.statusPublicado, true);
    assert.equal(state.getCampanha().status, 'AGENDADA');

    const rParar = await fetch(`${base}/api/gestor/campanha/parar`, { method: 'POST' });
    const dParar = await rParar.json();
    assert.equal(dParar.ok, true);
    assert.equal(state.getAborto(), true);
    assert.equal(state.getCampanha().status, 'CANCELADA');
  });
});

test('autenticarGestorOpcional: livre sem PIN, bloqueia 401 e libera com x-gestor-pin quando definido', async () => {
  const pinAnterior = process.env.GESTOR_APP_PIN;
  process.env.GESTOR_APP_PIN = '4590';
  try {
    const { app } = criarServidorTeste();
    await withServer(app, async (base) => {
      const rSem = await fetch(`${base}/api/gestor/overview`);
      assert.equal(rSem.status, 401);

      const rErrado = await fetch(`${base}/api/gestor/overview`, { headers: { 'x-gestor-pin': '0000' } });
      assert.equal(rErrado.status, 401);

      const rCerto = await fetch(`${base}/api/gestor/overview`, { headers: { 'x-gestor-pin': '4590' } });
      assert.equal(rCerto.status, 200);
    });
  } finally {
    if (pinAnterior === undefined) delete process.env.GESTOR_APP_PIN;
    else process.env.GESTOR_APP_PIN = pinAnterior;
  }
});

test('gerarVCardContatos ignora telefones invalidos', () => {
  const vcf = gerarVCardContatos([
    { telefone: '123', nome: 'Curto' },
    { telefone: '5522998743264', nome: 'Kamylla' },
  ]);
  assert.ok(!vcf.includes('Curto'));
  assert.match(vcf, /FN:ACR - Kamylla/);
});

test('POST /api/gestor/campanha/revisar-antiban retorna HTTP 200 e decodificarEscPosParaTexto limpa ESC/GS', async () => {
  const { decodificarEscPosParaTexto } = require('../src/routes/gestorWhatsappRoutes');
  const bruto = '\x1b@\x1bE\x01COISAS DA ROCA\x1bE\x00\n1 KG PATINHO\n\x1dV\x42\x00';
  const limpo = decodificarEscPosParaTexto(bruto);
  assert.ok(limpo.includes('COISAS DA ROCA'));
  assert.ok(limpo.includes('1 KG PATINHO'));
  assert.ok(!limpo.includes('\x1b'));
  assert.ok(!limpo.includes('\x1d'));

  const { app } = criarServidorTeste();
  await withServer(app, async (base) => {
    const r = await fetch(`${base}/api/gestor/campanha/revisar-antiban`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mensagem: 'PROMOCAO IMPERDÍVEL DE PICANHA HOJE!!!', tema: 'churrasco', tom: 'amigavel' }),
    });
    assert.equal(r.status, 200);
    const d = await r.json();
    assert.equal(d.ok, true);
    assert.ok(typeof d.mensagemSegura === 'string' && d.mensagemSegura.includes('{nome}'));
    assert.equal(d.motor, 'regras-antiban');
    assert.ok(['baixo', 'medio', 'alto'].includes(d.nivelRisco));
  });
});

test('recuperarCampanhaTravadaSeNecessario destrava campanha EM_EXECUCAO zumbi preservando enviadosHoje', async () => {
  const redisService = require('../src/services/redisService');
  const disparoService = require('../src/services/disparoHumanizadoService');
  const cronService = require('../src/services/cronService');

  const origObter = redisService.obterCampanhaProgramada;
  const origSalvar = redisService.salvarCampanhaProgramada;
  const origLiberar = redisService.liberarLockCampanhaProgramada;
  const origTotal = disparoService.obterTotalDisparosHojePersistido;
  const origJanela = disparoService.isJanelaComercialPermitida;
  const origProx = disparoService.calcularProximaJanelaComercialBRT;

  let salva = null;
  let lockLiberado = false;
  redisService.obterCampanhaProgramada = async () => ({
    status: 'EM_EXECUCAO',
    enviadosAcumulados: 0,
    metaTotal: 350,
    ultimaExecucaoEm: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
  });
  redisService.salvarCampanhaProgramada = async (c) => { salva = c; };
  redisService.liberarLockCampanhaProgramada = async () => { lockLiberado = true; };
  disparoService.obterTotalDisparosHojePersistido = async () => 141;
  disparoService.isJanelaComercialPermitida = () => false;
  disparoService.calcularProximaJanelaComercialBRT = () => ({ timestampMs: 1800000000000, label: '19/12 às 08:33' });

  try {
    const r = await cronService.recuperarCampanhaTravadaSeNecessario();
    assert.equal(r.recuperada, true);
    assert.equal(r.status, 'PAUSADA_JANELA');
    assert.equal(r.enviadosAcumulados, 141);
    assert.equal(lockLiberado, true);
    assert.equal(salva.status, 'PAUSADA_JANELA');
    assert.equal(salva.enviadosAcumulados, 141);
    assert.equal(salva.iniciarEmMs, 1800000000000);
    assert.ok(salva.recuperadaEm);
  } finally {
    redisService.obterCampanhaProgramada = origObter;
    redisService.salvarCampanhaProgramada = origSalvar;
    redisService.liberarLockCampanhaProgramada = origLiberar;
    disparoService.obterTotalDisparosHojePersistido = origTotal;
    disparoService.isJanelaComercialPermitida = origJanela;
    disparoService.calcularProximaJanelaComercialBRT = origProx;
  }
});
