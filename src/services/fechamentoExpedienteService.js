const supabaseService = require('./supabaseService');
const redisService = require('./redisService');
const whatsappAdapter = require('./whatsappUniversalAdapter');
const impressaoTermicaService = require('./impressaoTermicaService');

let db = null;
try {
  db = require('../database');
} catch (_) {
  db = null;
}

const TELEFONE_DIOGO = process.env.TELEFONE_GERENCIA_DIOGO || '5522999766763';

function extrairDadosDeComandaEscPosBase64(base64Str = '') {
  if (!base64Str) return { formaPagamento: '', itens: [] };
  try {
    const raw = Buffer.from(String(base64Str), 'base64').toString('ascii');
    const limpo = raw.replace(/\x1B@|\x1B[Ea][\x00-\x02]|\x1BB[\x00-\xFF]{2}|\x1D![\x00-\xFF]|\x1DV[\x00-\x01]/g, '');
    const linhas = limpo.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

    let formaPagamento = '';
    const itens = [];

    for (const linha of linhas) {
      const mPgto = linha.match(/^PGTO\s*:\s*(.+)$/i);
      if (mPgto) {
        formaPagamento = mPgto[1].trim();
        continue;
      }
      // Formato 42 colunas atual: "- Costela Bovina                 1 KG"
      const mItemNovo = linha.match(/^-\s+(.+?)\s{2,}(\d+(?:[.,]\d+)?(?:\s*[A-Z]{1,5})?)$/i);
      if (mItemNovo) {
        itens.push({
          nome: mItemNovo[1].trim(),
          quantidadeTexto: mItemNovo[2].trim(),
          quantidade: 1,
        });
        continue;
      }
      // Formato legado numerado: "1. Costela Bovina"
      const mItemAntigo = linha.match(/^\d+\.\s+(.+?)(?:\s{2,}(\d+(?:[.,]\d+)?(?:\s*[A-Z]{1,5})?))?$/i);
      if (mItemAntigo) {
        itens.push({
          nome: mItemAntigo[1].trim(),
          quantidadeTexto: (mItemAntigo[2] || '1').trim(),
          quantidade: 1,
        });
      }
    }

    return { formaPagamento, itens };
  } catch (_) {
    return { formaPagamento: '', itens: [] };
  }
}

function classificarPagamento(pgtoRaw = '') {
  const p = String(pgtoRaw || '').toLowerCase();
  if (p.includes('pix')) return 'PIX';
  if (p.includes('cart') || p.includes('cred') || p.includes('deb') || p.includes('maquininha')) return 'CARTAO';
  if (p.includes('dinh') || p.includes('especie') || p.includes('troco')) return 'DINHEIRO';
  return 'OUTROS';
}

/**
 * Consolida os pedidos e comandas impressas do dia civil BRT (America/Sao_Paulo),
 * envia relatório no WhatsApp do Diogo (5522999766763) e enfileira fita térmica às 19h30.
 */
async function executarFechamentoExpediente(opcoes = {}) {
  const {
    destinoWhatsapp = null,
    enviarWhatsapp = true,
    enfileirarFita = true,
  } = opcoes || {};

  const dataFormatada = new Date().toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
  const hojeBRT =
    typeof redisService?.obterDataHojeBRT === 'function'
      ? redisService.obterDataHojeBRT()
      : new Date().toISOString().slice(0, 10);

  let pedidosTabela = [];
  let comandasFila = [];

  if (db?.pool && typeof db.pool.query === 'function') {
    try {
      const rPed = await db.pool.query(
        `SELECT * FROM pedidos
         WHERE (criado_em AT TIME ZONE 'America/Sao_Paulo')::date = (NOW() AT TIME ZONE 'America/Sao_Paulo')::date
         ORDER BY criado_em ASC;`
      );
      if (Array.isArray(rPed?.rows)) pedidosTabela = rPed.rows;
    } catch (_) {}

    try {
      const rFila = await db.pool.query(
        `SELECT id, pedido_id, cliente_telefone, cliente_nome, dados_formatados_escpos, status, criado_em
         FROM fila_impressao
         WHERE tipo_comanda = 'ACOUGUE'
           AND pedido_id NOT LIKE 'TESTE-%'
           AND status IN ('IMPRESSO', 'PENDENTE', 'IMPRIMINDO')
           AND (criado_em AT TIME ZONE 'America/Sao_Paulo')::date = (NOW() AT TIME ZONE 'America/Sao_Paulo')::date
         ORDER BY criado_em ASC;`
      );
      if (Array.isArray(rFila?.rows)) comandasFila = rFila.rows;
    } catch (_) {}
  }

  if (pedidosTabela.length === 0 && supabaseService && typeof supabaseService.supabaseRequest === 'function') {
    try {
      const res = await supabaseService.supabaseRequest(
        'pedidos',
        'GET',
        null,
        `criado_em=gte.${hojeBRT}T03:00:00Z&select=*`
      );
      if (Array.isArray(res)) pedidosTabela = res;
    } catch (_) {}
  }

  let faturamentoTotal = 0;
  const porPagamento = { PIX: 0, CARTAO: 0, DINHEIRO: 0, OUTROS: 0 };
  const qtdPorPagamento = { PIX: 0, CARTAO: 0, DINHEIRO: 0, OUTROS: 0 };
  const rankingCortes = new Map();
  const clientesUnicos = new Set();
  const codigosContabilizados = new Set();
  let totalPedidos = 0;

  for (const ped of pedidosTabela) {
    const matchCod = String(ped.resposta_ia || '').match(/#((?:BAL|CLI|ETQ)-\d+)/i);
    const cod = matchCod ? matchCod[1].toUpperCase() : null;
    if (cod) codigosContabilizados.add(cod);

    totalPedidos++;
    if (ped.cliente_telefone) clientesUnicos.add(String(ped.cliente_telefone).trim());

    let itensAc = ped.itens_acougue;
    let itensMe = ped.itens_mercearia;
    if (typeof itensAc === 'string') { try { itensAc = JSON.parse(itensAc); } catch (_) { itensAc = []; } }
    if (typeof itensMe === 'string') { try { itensMe = JSON.parse(itensMe); } catch (_) { itensMe = []; } }

    const itens = [
      ...(Array.isArray(itensAc) ? itensAc : []),
      ...(Array.isArray(itensMe) ? itensMe : []),
    ];

    let totalPedido = Number(ped.valor_final_etiqueta || ped.valor_estimado || 0);
    if (!totalPedido && itens.length > 0) {
      totalPedido = itens.reduce((acc, it) => acc + (Number(it.subtotal || it.precoInformado) || 0), 0);
    }
    faturamentoTotal += totalPedido;

    const catPgto = classificarPagamento(ped.forma_pagamento);
    porPagamento[catPgto] += totalPedido;
    qtdPorPagamento[catPgto] += 1;

    for (const it of itens) {
      const nome = String(it.nome || it.descricao || 'Item').trim();
      if (!nome) continue;
      rankingCortes.set(nome, (rankingCortes.get(nome) || 0) + 1);
    }
  }

  // Inclui todas as comandas impressas na fila_impressao que não estavam duplicadas em `pedidos`
  for (const job of comandasFila) {
    const cod = String(job.pedido_id || '').trim().toUpperCase();
    if (cod && codigosContabilizados.has(cod)) continue;
    if (cod) codigosContabilizados.add(cod);

    totalPedidos++;
    if (job.cliente_telefone || job.cliente_nome) {
      clientesUnicos.add(String(job.cliente_telefone || job.cliente_nome).trim());
    }

    const extraido = extrairDadosDeComandaEscPosBase64(job.dados_formatados_escpos);
    const catPgto = classificarPagamento(extraido.formaPagamento);
    qtdPorPagamento[catPgto] += 1;

    for (const it of extraido.itens) {
      const nome = String(it.nome || '').trim();
      if (!nome) continue;
      rankingCortes.set(nome, (rankingCortes.get(nome) || 0) + 1);
    }
  }

  const topCortes = Array.from(rankingCortes.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([nome, qtd]) => `• *${nome}*: ${qtd} ${qtd === 1 ? 'pedido' : 'pedidos'}`)
    .join('\n') || '• _Sem itens registrados hoje_';

  const faltasDia = typeof redisService?.listarFaltas === 'function' ? await redisService.listarFaltas() : [];
  const blocoFaltas = faltasDia.length > 0 ? faltasDia.join(', ') : 'Nenhuma ruptura ativa';

  const fmtLinhaPgto = (label, chave) => {
    const qtd = qtdPorPagamento[chave] || 0;
    const val = porPagamento[chave] || 0;
    const sufixoVal = val > 0 ? ` — R$ ${val.toFixed(2).replace('.', ',')}` : '';
    return `• ${label}: *${qtd} ${qtd === 1 ? 'pedido' : 'pedidos'}*${sufixoVal}`;
  };

  const linhaFaturamento = faturamentoTotal > 0
    ? `• Faturamento Apurado no Bot/Balança: *R$ ${faturamentoTotal.toFixed(2).replace('.', ',')}*\n`
    : `• _Valores em R$ pesados direto na balança do balcão_\n`;

  const relatorioTexto =
    `📊 *RESUMO DE VENDAS WHATSAPP — COISAS DA ROÇA*\n` +
    `📅 Data: *${dataFormatada}*\n\n` +
    `> *Movimento do Dia*\n` +
    `• Comandas Emitidas: *${totalPedidos}* (${clientesUnicos.size} clientes)\n` +
    linhaFaturamento +
    `\n> *Pedidos por Forma de Pagamento*\n` +
    `${fmtLinhaPgto('Pix', 'PIX')}\n` +
    `${fmtLinhaPgto('Cartão', 'CARTAO')}\n` +
    `${fmtLinhaPgto('Dinheiro', 'DINHEIRO')}\n` +
    (qtdPorPagamento.OUTROS > 0 ? `${fmtLinhaPgto('Balcão / A combinar', 'OUTROS')}\n` : '') +
    `\n> *Top Cortes/Produtos Pedidos Hoje*\n` +
    `${topCortes}\n\n` +
    `🚨 *Faltas ativas no balcão:* _${blocoFaltas}_`;

  const alvoWhatsapp = destinoWhatsapp || TELEFONE_DIOGO;
  if (enviarWhatsapp && alvoWhatsapp && whatsappAdapter?.enviarTextoUniversal) {
    await whatsappAdapter.enviarTextoUniversal(alvoWhatsapp, relatorioTexto).catch((err) => {
      console.warn('[fechamentoExpedienteService] Falha ao enviar relatório no WhatsApp:', err.message);
    });
  }

  if (enfileirarFita && impressaoTermicaService?.enfileirarFitaFechamento) {
    await impressaoTermicaService
      .enfileirarFitaFechamento({
        data: dataFormatada,
        totalPedidos,
        faturamentoTotal,
        porPagamento,
      })
      .catch((err) => {
        console.warn('[fechamentoExpedienteService] Falha ao enfileirar fita térmica:', err.message);
      });
  }

  return {
    ok: true,
    data: dataFormatada,
    totalPedidos,
    clientesAtendidos: clientesUnicos.size,
    faturamentoTotal,
    porPagamento,
    qtdPorPagamento,
    relatorioTexto,
  };
}

module.exports = {
  executarFechamentoExpediente,
  extrairDadosDeComandaEscPosBase64,
};
