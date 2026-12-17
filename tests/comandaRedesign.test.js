'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { pool } = require('../src/database');

test.after(async () => {
  await pool.end().catch(() => {});
});

const {
  limparEnderecoComanda,
  classificarSetorItem,
  limparNomeItemTermica,
  formatarQuantidadeDestaque,
  pagamentoValidoComanda,
  filtrarObservacaoComanda,
  montarComandaEscPos,
  montarAvisoCancelamentoEscPos,
} = require('../src/services/impressaoTermicaService');

const {
  parsearTextoEtiquetaDeterministico,
  sanitizarPedidoExtraido,
  aplicarCorrecaoPedidoEscutadora,
  resolverAtalhoEmojiComando,
  decidirAcaoFigurinhaConfirmacao,
  formatarResumoPedidoWhatsApp,
} = require('../src/services/atendimentoReceptivoService');

function decodificarLinhasPorTamanho(escpos) {
  const tokens = [];
  let size = 'NORMAL';
  let bold = false;
  let i = 0;
  let atual = '';

  const flush = () => {
    tokens.push({ size, bold, line: atual });
    atual = '';
  };

  while (i < escpos.length) {
    const ch = escpos[i];
    if (ch === '\x1B') {
      const next = escpos[i + 1];
      if (next === '@') {
        size = 'NORMAL';
        bold = false;
        i += 2;
        continue;
      }
      if (next === 'E') {
        bold = escpos.charCodeAt(i + 2) === 1;
        i += 3;
        continue;
      }
      if (next === 'a' || next === 'B') {
        i += next === 'B' ? 4 : 3;
        continue;
      }
      i += 2;
      continue;
    }
    if (ch === '\x1D') {
      const next = escpos[i + 1];
      if (next === '!') {
        const mode = escpos.charCodeAt(i + 2);
        if (mode === 0x00) size = 'NORMAL';
        else if (mode === 0x01) size = 'DOUBLE_HEIGHT';
        else if (mode === 0x10) size = 'DOUBLE_WIDTH';
        else if (mode === 0x11) size = 'DOUBLE_BOTH';
        i += 3;
        continue;
      }
      if (next === 'V') {
        i += 3;
        continue;
      }
      i += 2;
      continue;
    }
    if (ch === '\n') {
      flush();
      i += 1;
      continue;
    }
    atual += ch;
    i += 1;
  }
  if (atual) flush();
  return tokens;
}

test('caso real Mary (#BAL-6062): cotacoes nao viram itens, abreviacoes normalizadas e prazo vai para OBS', () => {
  const textoConversa = [
    'Paleta bovina 44.99kg',
    'Patinho 55.99kg',
    'Acem 44.99kg',
    'k patinho moido',
    '1k paleta moida',
    '1.k.lombo de.porco',
    '12.caixas de leites',
    'um queijo se puder, se e semi, semi desnatado, ai voce da uma misturada pra mim, fazendo favor. Ai se puder entregar pra mim ate as 12 horas, eu agradeco, ta bom?',
    'Entrega: [CONFIRMAR END.] Rua Elias Agostinho, 220, Ap 803 - Macae/RJ',
    'Pgto: Cartao',
  ].join('\n');

  const parsed = parsearTextoEtiquetaDeterministico(textoConversa, { clienteNome: 'Mary' });

  assert.equal(parsed.enderecoEntrega, 'Rua Elias Agostinho, 220, Ap 803 - Macae/RJ');
  assert.ok(!parsed.enderecoEntrega.includes('[CONFIRMAR END.]'));
  assert.equal(parsed.formaPagamento, 'Cartao');
  assert.match(parsed.observacoesGerais, /12 horas/i);

  // Acem foi apenas cotado, nao pedido! Apenas 5 itens reais devem existir
  assert.equal(parsed.itens.length, 5);
  assert.equal(parsed.itens.some((i) => /acem/i.test(i.descricao)), false);

  const patinho = parsed.itens.find((i) => /patinho/i.test(i.descricao));
  assert.ok(patinho);
  assert.equal(patinho.quantidade, '1');
  assert.equal(patinho.unidade, 'KG');
  assert.equal(patinho.precoPorKg, 55.99);

  const paleta = parsed.itens.find((i) => /paleta/i.test(i.descricao));
  assert.ok(paleta);
  assert.equal(paleta.quantidade, '1');
  assert.equal(paleta.unidade, 'KG');
  assert.equal(paleta.precoPorKg, 44.99);

  const lombo = parsed.itens.find((i) => /lombo/i.test(i.descricao));
  assert.ok(lombo);
  assert.equal(lombo.quantidade, '1');
  assert.equal(lombo.unidade, 'KG');

  const leite = parsed.itens.find((i) => /leite/i.test(i.descricao));
  assert.ok(leite);
  assert.equal(leite.quantidade, '12');
  assert.equal(leite.unidade, 'CX');

  const queijo = parsed.itens.find((i) => /queijo/i.test(i.descricao));
  assert.ok(queijo);
  assert.equal(queijo.quantidade, '1');
  assert.equal(queijo.unidade, 'UN');
});

test('pedido por valor em reais: parser e ESC/POS destacam R$ sem parecer peso', () => {
  const parsed = parsearTextoEtiquetaDeterministico('quero R$ 40 de patinho moido');
  assert.equal(parsed.itens.length, 1);
  assert.equal(parsed.itens[0].valorPedidoReais, 40);
  assert.equal(parsed.itens[0].unidade, 'R$');
  assert.equal(formatarQuantidadeDestaque(parsed.itens[0]), 'R$ 40,00');

  const escpos = montarComandaEscPos({
    pedidoId: 'TESTE-REAIS',
    clienteNome: 'Teste Valor',
    enderecoEntrega: 'Rua Teste, 10',
    formaPagamento: 'Pix',
    itens: parsed.itens,
  });

  const linhas = decodificarLinhasPorTamanho(escpos);
  const linhaGigante = linhas.find((l) => l.size === 'DOUBLE_BOTH' && l.line.includes('R$ 40,00'));
  assert.ok(linhaGigante, 'Deveria imprimir R$ 40,00 em DOUBLE_BOTH');
  assert.ok(linhas.some((l) => l.line.includes('(PEDIDO POR VALOR)')));
  assert.ok(!linhas.some((l) => l.line.includes('FINAL: R$')));
});

test('hierarquia ESC/POS, remocao de [CONFIRMAR END.], setores e limites de 21/42 colunas', () => {
  assert.equal(limparEnderecoComanda('[CONFIRMAR END.] Rua X, 10 _(endereço salvo)_'), 'Rua X, 10');
  assert.equal(limparNomeItemTermica('Paleta bovina 44.99kg'), 'Paleta bovina');
  assert.equal(classificarSetorItem({ descricao: 'Patinho Bovino', unidade: 'KG' }), 'ACOUGUE');
  assert.equal(classificarSetorItem({ descricao: 'Leite', unidade: 'CX' }), 'MERCEARIA');

  const escpos = montarComandaEscPos({
    pedidoId: 'BAL-6062',
    clienteNome: 'Mary',
    clienteTelefone: '553299415222',
    enderecoEntrega: '[CONFIRMAR END.] Rua Elias Agostinho, 220, Ap 803 - Macae/RJ',
    formaPagamento: 'Cartao',
    observacoesGerais: 'Entrega solicitada ate as 12:00',
    itens: [
      { descricao: 'Patinho Bovino', quantidade: '1', unidade: 'KG', preparo: 'moido', precoPorKg: 55.99 },
      { descricao: 'Paleta bovina 44.99kg', quantidade: '1', unidade: 'KG', preparo: 'moida', precoPorKg: 44.99 },
      { descricao: 'Lombo de Porco', quantidade: '1', unidade: 'KG', preparo: '' },
      { descricao: 'Leite', quantidade: '12', unidade: 'CX', preparo: 'Misturar integral e semi desnatado' },
      { descricao: 'Queijo', quantidade: '1', unidade: 'UN', preparo: '' },
    ],
  });

  const textoPlano = escpos.replace(/[\x00-\x09\x0B-\x1F\x7F]/g, '');
  assert.ok(!textoPlano.includes('[CONFIRMAR END.]'));
  assert.ok(!textoPlano.includes('44.99kg'));
  assert.ok(textoPlano.includes('[ITEM 01/05]'));
  assert.ok(textoPlano.includes('[ ] SEPARADO'));
  assert.ok(textoPlano.includes('>>> ACOUGUE (3 ITENS) <<<'));
  assert.ok(textoPlano.includes('>>> MERCEARIA / FRIOS (2 ITENS) <<<'));
  assert.ok(textoPlano.includes('PRECO: R$ 55,99/kg'));
  assert.ok(!textoPlano.includes('PESO:'));
  assert.ok(!textoPlano.includes('FINAL: R$'));
  assert.ok(!textoPlano.includes('RESUMO:'));
  assert.ok(!textoPlano.includes('TOTAL BALANCA/CAIXA'));
  assert.ok(textoPlano.includes('ANOTACOES:'));
  assert.ok(textoPlano.includes('CONFERIDO POR:'));

  const idxObs = textoPlano.indexOf('!! OBS :');
  const idxAcougue = textoPlano.indexOf('>>> ACOUGUE');
  assert.ok(idxObs > 0 && idxObs < idxAcougue, '!! OBS deve aparecer no topo antes de ACOUGUE');

  const linhas = decodificarLinhasPorTamanho(escpos);
  for (const { size, line } of linhas) {
    const limite = size === 'DOUBLE_BOTH' || size === 'DOUBLE_WIDTH' ? 21 : 42;
    assert.ok(line.length <= limite, `Linha excedeu ${limite} cols (${size}): "${line}" (${line.length})`);
  }

  // Valida negrito em linhas compactas e rodape grande em DOUBLE_HEIGHT + bold
  const linhaData = linhas.find((l) => l.line.startsWith('DATA: '));
  const linhaItemHdr = linhas.find((l) => l.line.includes('[ITEM 01/05]'));
  const linhaPreco = linhas.find((l) => l.line.includes('PRECO: R$ 55,99/kg'));
  const linhaAnot = linhas.find((l) => l.line === 'ANOTACOES:');
  const linhaConf = linhas.find((l) => l.line.startsWith('CONFERIDO POR:'));
  assert.ok(linhaData?.bold, 'DATA deve estar em negrito');
  assert.ok(linhaItemHdr?.bold, '[ITEM] deve estar em negrito');
  assert.ok(linhaPreco?.bold, 'PRECO deve estar em negrito');
  assert.equal(linhaAnot?.size, 'DOUBLE_HEIGHT');
  assert.ok(linhaAnot?.bold, 'ANOTACOES deve estar em negrito');
  assert.equal(linhaConf?.size, 'DOUBLE_HEIGHT');
  assert.ok(linhaConf?.bold, 'CONFERIDO POR deve estar em negrito');
});

test('v2.2: gramas (<1kg), PGTO omitido quando vazio/balcao, OBS redundante filtrada e AGENDADO', () => {
  assert.equal(formatarQuantidadeDestaque({ quantidade: '0.800', unidade: 'KG' }), '800 G');
  assert.equal(formatarQuantidadeDestaque({ quantidade: '0.5', unidade: 'KG' }), '500 G');
  assert.equal(formatarQuantidadeDestaque({ quantidade: '1.500', unidade: 'KG' }), '1,5 KG');
  assert.equal(formatarQuantidadeDestaque({ quantidade: '1.000', unidade: 'KG' }), '1 KG');

  assert.equal(pagamentoValidoComanda('Confirmado no Balcao'), '');
  assert.equal(pagamentoValidoComanda('A confirmar'), '');
  assert.equal(pagamentoValidoComanda('Pix'), 'Pix');

  assert.deepEqual(filtrarObservacaoComanda('Cliente pediu para entregar. Sem observacoes.'), { texto: '', agendado: false });
  assert.deepEqual(filtrarObservacaoComanda('Entregar amanha cedo; deixar na portaria'), { texto: 'Entregar amanha cedo; deixar na portaria', agendado: true });

  const escpos = montarComandaEscPos({
    pedidoId: 'BAL-1608',
    clienteNome: 'Dra Camila Esteves',
    enderecoEntrega: 'Rua Marechal Deodoro, 273 ap 106',
    formaPagamento: 'Confirmado no Balcao',
    observacoesGerais: 'Cliente pediu para entregar',
    itens: [
      { descricao: 'Maminha', quantidade: '0.800', unidade: 'KG', preparo: 'cortadinha em lisca' },
    ],
  });
  const textoPlano = escpos.replace(/[\x00-\x09\x0B-\x1F\x7F]/g, '');
  assert.ok(!textoPlano.includes('PGTO'));
  assert.ok(!textoPlano.includes('!! OBS'));
  assert.ok(textoPlano.includes('800 G MAMINHA'));

  const escposAg = montarComandaEscPos({
    pedidoId: 'BAL-9999',
    clienteNome: 'Cliente Agenda',
    enderecoEntrega: 'Centro',
    formaPagamento: 'Pix',
    observacoesGerais: 'Entregar para amanha 9h',
    itens: [{ descricao: 'Patinho', quantidade: '1.500', unidade: 'KG' }],
  });
  const textoAg = escposAg.replace(/[\x00-\x09\x0B-\x1F\x7F]/g, '');
  assert.ok(textoAg.includes('PGTO   : Pix'));
  assert.ok(textoAg.includes('!! AGENDADO: Entregar para amanha 9h'));
  assert.ok(textoAg.includes('1,5 KG PATINHO'));
});

test('caso Kamylla (#BAL-6404): sorvete com preco unitario fica 1 UN em MERCEARIA e nao vai para ACOUGUE', () => {
  assert.equal(classificarSetorItem({ descricao: 'Sorvete Napolitano', unidade: 'R$', valorPedidoReais: 29.99 }), 'MERCEARIA');

  const sanitizado = sanitizarPedidoExtraido({
    clienteNome: 'Kamylla',
    enderecoEntrega: 'Av Rui Barbosa 264, Ap 504',
    formaPagamento: 'Confirmado no Balcao',
    itens: [
      {
        descricao: 'Sorvete Napolitano',
        quantidade: '29.99',
        unidade: 'R$',
        preparo: 'pote grande, marca Nutribon',
        precoInformado: 29.99,
        valorPedidoReais: 29.99,
      },
    ],
  });

  assert.equal(sanitizado.itens.length, 1);
  assert.equal(sanitizado.itens[0].quantidade, '1');
  assert.equal(sanitizado.itens[0].unidade, 'UN');
  assert.equal(sanitizado.itens[0].valorPedidoReais, undefined);
  assert.equal(sanitizado.itens[0].precoInformado, 29.99);

  const escpos = montarComandaEscPos({
    pedidoId: 'BAL-6404',
    ...sanitizado,
  });
  const linhas = decodificarLinhasPorTamanho(escpos);
  const textoDecodificado = linhas.map((l) => l.line).join('\n');
  const textoCorrido = linhas.map((l) => l.line).join(' ').replace(/\s+/g, ' ');
  assert.ok(!textoDecodificado.includes('>>> ACOUGUE'));
  assert.ok(textoDecodificado.includes('>>> MERCEARIA / FRIOS (1 ITEM) <<<'));
  assert.ok(textoCorrido.includes('1 UN SORVETE NAPOLITANO'));
  assert.ok(textoDecodificado.includes('PRECO: R$ 29,99'));
  assert.ok(!textoDecodificado.includes('(PEDIDO POR VALOR)'));
});

test('v2.3: atalhos de emoji, trava obrigatoria na figurinha, correcao rapida, tarja de correcao e cancelamento', async () => {
  assert.equal(resolverAtalhoEmojiComando('📋'), '#resumo');
  assert.equal(resolverAtalhoEmojiComando('🖨️'), '#imprimir');
  assert.equal(resolverAtalhoEmojiComando('✏️ tira o coxao mole'), '#corrigir tira o coxao mole');
  assert.equal(resolverAtalhoEmojiComando('✏'), '#corrigir');
  assert.equal(resolverAtalhoEmojiComando('❌'), '#cancelar');

  assert.equal(decidirAcaoFigurinhaConfirmacao({ temPreviaPendente: false }), 'RESUMO');
  assert.equal(decidirAcaoFigurinhaConfirmacao({ temPreviaPendente: true }), 'IMPRIMIR');

  const pedidoKamylla = {
    clienteNome: 'Kamylla',
    enderecoEntrega: 'Av Rui Barbosa 264, Ap 504',
    formaPagamento: 'Confirmado no Balcao',
    itens: [
      { descricao: 'Sorvete Napolitano', quantidade: '1', unidade: 'UN', precoInformado: 29.99 },
      { descricao: 'Coxão Mole', quantidade: '1', unidade: 'KG', preparo: 'em bifes' },
    ],
  };

  const semCoxao = await aplicarCorrecaoPedidoEscutadora(pedidoKamylla, 'tira o coxão mole');
  assert.equal(semCoxao.itens.length, 1);
  assert.equal(semCoxao.itens[0].descricao, 'Sorvete Napolitano');

  const comPix = await aplicarCorrecaoPedidoEscutadora(semCoxao, 'pagamento pix');
  assert.equal(String(comPix.formaPagamento).toLowerCase(), 'pix');

  const comEnd = await aplicarCorrecaoPedidoEscutadora(comPix, 'endereço Rua Nova, 50 - Centro');
  assert.equal(comEnd.enderecoEntrega, 'Rua Nova, 50 - Centro');

  const escposCorr = montarComandaEscPos({
    pedidoId: 'BAL-7777',
    correcaoDePedidoId: 'BAL-6404',
    ...comEnd,
  });
  const linhasCorr = decodificarLinhasPorTamanho(escposCorr);
  const txtCorr = linhasCorr.map((l) => l.line).join('\n');
  assert.ok(txtCorr.includes('*** CORRECAO DO #BAL-6404 ***'));
  assert.ok(txtCorr.includes('DESCARTAR VIA ANTERIOR'));
  for (const { size, line } of linhasCorr) {
    const limite = size === 'DOUBLE_BOTH' || size === 'DOUBLE_WIDTH' ? 21 : 42;
    assert.ok(line.length <= limite, `Correcao excedeu ${limite} cols (${size}): "${line}"`);
  }

  const escposCanc = montarAvisoCancelamentoEscPos({
    pedidoId: 'BAL-6404',
    clienteNome: 'Kamylla',
    clienteTelefone: '5522998743264',
  });
  const linhasCanc = decodificarLinhasPorTamanho(escposCanc);
  const txtCanc = linhasCanc.map((l) => l.line).join('\n');
  assert.ok(txtCanc.includes('*** CANCELADO ***'));
  assert.ok(txtCanc.includes('PEDIDO : #BAL-6404'));
  assert.ok(txtCanc.includes('NAO SEPARAR / DESCARTAR VIA'));
  for (const { size, line } of linhasCanc) {
    const limite = size === 'DOUBLE_BOTH' || size === 'DOUBLE_WIDTH' ? 21 : 42;
    assert.ok(line.length <= limite, `Cancelamento excedeu ${limite} cols (${size}): "${line}"`);
  }
});

test('bloqueia links e conversas tecnicas de virarem itens (#BAL-1925)', () => {
  const textoRuido = [
    'Fala meu querido. Nao, so a Jucara que ta aqui embaixo, fala comigo, o que voce deseja?',
    'OBS AUDIO: AUDIO DE ATENDIMENTO OU SAUDACAO INICIAL, SEM PEDIDO DE PRODUTOS.',
    'ver se a impressora ta funcionando',
    'Eu preciso que alguem faca um comando no computador pra eu conseguir mexer daqui.',
    'e que a conexao dura somente 4m',
    'https://remotedesktop.google.com/access',
  ].join('\n');

  const parsed = parsearTextoEtiquetaDeterministico(textoRuido);
  assert.equal(parsed.itens.length, 0);
});

test('formatarResumoPedidoWhatsApp agrupa Acougue e Mercearia sem vazar [CONFIRMAR END.]', () => {
  const msg = formatarResumoPedidoWhatsApp({
    enderecoEntrega: '[CONFIRMAR END.] Rua Elias Agostinho, 220 - Macae/RJ',
    enderecoPendenteConfirmacao: true,
    formaPagamento: 'Cartao',
    observacoesGerais: 'Entrega ate 12:00',
    itens: [
      { descricao: 'Patinho Bovino', quantidade: '1', unidade: 'KG', preparo: 'moido', precoPorKg: 55.99 },
      { descricao: 'Acem', quantidade: '40', unidade: 'R$', preparo: 'em cubos', valorPedidoReais: 40 },
      { descricao: 'Leite', quantidade: '12', unidade: 'CX', preparo: 'semi desnatado' },
    ],
  }, { codigoExibicao: 'BAL-6062' });

  assert.ok(!msg.includes('[CONFIRMAR END.]'));
  assert.match(msg, /🥩 \*AÇOUGUE\*/);
  assert.match(msg, /🛒 \*MERCEARIA \/ FRIOS\*/);
  assert.match(msg, /1️⃣ \*1 KG — Patinho Bovino\*/);
  assert.match(msg, /Preço informado: R\$ 55,99\/kg/);
  assert.match(msg, /2️⃣ \*R\$ 40,00 — Acem\* _\(em cubos • pedido por valor\)_/);
  assert.match(msg, /3️⃣ \*12 CX — Leite\*/);
  assert.match(msg, /📦 \*Total:\* 3 itens/);
  assert.match(msg, /confirma entrega neste endereço\?/);
});
