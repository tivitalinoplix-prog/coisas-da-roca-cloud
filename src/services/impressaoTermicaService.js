/**
 * SERVIÇO DE FORMATAÇÃO E FILA DE IMPRESSÃO ESC/POS (CAIXA 1 PDV)
 * Padrão: Bematech MP-100S TH / 80mm (42 Colunas Font A, ASCII Puro Sanitizado)
 */

const { pool } = require('../database');

const ESC = '\x1B';
const GS = '\x1D';
const LARGURA_TERMICA = 42;
const LINHA_DUPLA_SEP = '='.repeat(LARGURA_TERMICA);
const LINHA_SIMPLES_SEP = '-'.repeat(LARGURA_TERMICA);

const COMANDOS = {
  INIT: `${ESC}@`,
  TEXT_NORMAL: `${ESC}E\x00${GS}!\x00`,
  TEXT_BOLD: `${ESC}E\x01`,
  TEXT_NO_BOLD: `${ESC}E\x00`,
  DOUBLE_HEIGHT: `${GS}!\x01`,
  DOUBLE_WIDTH: `${GS}!\x10`,
  DOUBLE_BOTH: `${GS}!\x11`,
  ALIGN_LEFT: `${ESC}a\x00`,
  ALIGN_CENTER: `${ESC}a\x01`,
  ALIGN_RIGHT: `${ESC}a\x02`,
  CUT_FULL: `${GS}V\x00`,
  CUT_PARTIAL: `${GS}V\x01`,
  BEEP: `${ESC}B\x02\x05`,
};

function sanitizarParaTermica(str, { preserveIndent = false } = {}) {
  if (!str) return '';
  const limpa = String(str)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[•·]/g, '-')
    .replace(/[^\x20-\x7E]/g, '');
  return preserveIndent ? limpa.trimEnd() : limpa.trim();
}

function quebrarLinhasTermica(texto, largura = LARGURA_TERMICA, indentContinuacao = '') {
  const limpo = sanitizarParaTermica(texto);
  if (!limpo) return [''];
  if (limpo.length <= largura) return [limpo];

  const palavras = limpo.split(/\s+/);
  const linhas = [];
  let atual = '';

  for (const palavra of palavras) {
    if (!atual) {
      if (palavra.length <= largura) {
        atual = palavra;
      } else {
        for (let i = 0; i < palavra.length; i += largura) {
          const parte = palavra.slice(i, i + largura);
          if (i + largura < palavra.length) linhas.push(parte);
          else atual = parte;
        }
      }
      continue;
    }

    if (`${atual} ${palavra}`.length <= largura) {
      atual = `${atual} ${palavra}`;
    } else {
      linhas.push(atual);
      const prefixo = indentContinuacao.length < largura - 4 ? indentContinuacao : '';
      const disp = largura - prefixo.length;
      if (palavra.length <= disp) {
        atual = `${prefixo}${palavra}`;
      } else {
        atual = `${prefixo}${palavra.slice(0, disp)}`;
      }
    }
  }
  if (atual) linhas.push(atual);
  return linhas;
}

function formatarLinhaDupla(colunaEsquerda, colunaDireita, larguraMaxima = LARGURA_TERMICA) {
  const dir = sanitizarParaTermica(colunaDireita);
  const maxEsq = Math.max(10, larguraMaxima - dir.length - 1);
  let esq = sanitizarParaTermica(colunaEsquerda);
  if (esq.length > maxEsq) {
    esq = esq.substring(0, maxEsq);
  }
  const espacos = Math.max(1, larguraMaxima - esq.length - dir.length);
  return `${esq}${' '.repeat(espacos)}${dir}`;
}

function formatarItemTermica(nomeItem, qtdStr, largura = LARGURA_TERMICA) {
  const left = `- ${sanitizarParaTermica(nomeItem)}`;
  const right = sanitizarParaTermica(qtdStr);
  if (!right) return quebrarLinhasTermica(left, largura, '  ');
  if (left.length + 1 + right.length <= largura) {
    return [`${left}${' '.repeat(largura - left.length - right.length)}${right}`];
  }
  const linhas = quebrarLinhasTermica(left, largura, '  ');
  const ultima = linhas[linhas.length - 1] || '';
  if (ultima.length + 1 + right.length <= largura) {
    linhas[linhas.length - 1] = `${ultima}${' '.repeat(largura - ultima.length - right.length)}${right}`;
  } else {
    linhas.push(`${' '.repeat(Math.max(0, largura - right.length))}${right}`);
  }
  return linhas;
}


function isItemPesavelKg(item = {}) {
  const nome = String(item.descricao || item.nome || '').toLowerCase();
  const un = String(item.unidade || item.quantidade || '').toLowerCase();
  // Água 20L, galão, sal grosso, parrilla, refrigerante, carvão, mercearia ou UN não levam linha de PESO REAL
  if (/\b(agua|água|galao|galão|20l|sal\s+grosso|parrilla|refrigerante|coca|guarana|guaraná|cerveja|heineken|carvao|carvão|arroz|feijao|feijão|azeite|oleo|óleo|macarrao|macarrão|farinha|acucar|açúcar|cafe|café|leite|biscoito|pao de alho|pão de alho)\b/i.test(nome)) {
    return false;
  }
  if (/\b(un|und|unid|pct|pacote|cx|caixa|lt|litro|garrafa|lata|fardo)\b/i.test(un) && !/\b(kg|quilo|kilo|g|gr|gramas)\b/i.test(un)) {
    return false;
  }
  return true;
}

function formatarTelefoneContato(telStr = '') {
  const s = String(telStr || '').trim();
  if (!s || s.startsWith('lid:') || s.includes('@lid')) {
    return 'WhatsApp Loja';
  }
  let dig = s.replace(/\D/g, '');
  if ((dig.length === 12 || dig.length === 13) && dig.startsWith('55')) {
    dig = dig.slice(2);
  }
  if (dig.length === 11) {
    return `(${dig.slice(0, 2)}) ${dig.slice(2, 7)}-${dig.slice(7)}`;
  }
  if (dig.length === 10) {
    return `(${dig.slice(0, 2)}) ${dig.slice(2, 6)}-${dig.slice(6)}`;
  }
  return dig || s;
}

function montarComandaEscPos(pedido) {
  let escpos = '';
  const appendTexto = (txt, align = 'LEFT', bold = false, size = 'NORMAL', preserveIndent = false) => {
    if (align === 'CENTER') escpos += COMANDOS.ALIGN_CENTER;
    else if (align === 'RIGHT') escpos += COMANDOS.ALIGN_RIGHT;
    else escpos += COMANDOS.ALIGN_LEFT;

    if (size === 'DOUBLE_HEIGHT') escpos += COMANDOS.DOUBLE_HEIGHT;
    else if (size === 'DOUBLE_WIDTH') escpos += COMANDOS.DOUBLE_WIDTH;
    else if (size === 'DOUBLE_BOTH') escpos += COMANDOS.DOUBLE_BOTH;
    else escpos += COMANDOS.TEXT_NORMAL;

    if (bold) escpos += COMANDOS.TEXT_BOLD;
    else escpos += COMANDOS.TEXT_NO_BOLD;

    escpos += `${sanitizarParaTermica(txt, { preserveIndent })}\n`;

    if (size !== 'NORMAL' || bold) {
      escpos += COMANDOS.TEXT_NORMAL;
    }
  };

  const appendQuebrado = (txt, align = 'LEFT', bold = false, size = 'NORMAL', indent = '         ') => {
    const linhas = quebrarLinhasTermica(txt, LARGURA_TERMICA, indent);
    linhas.forEach((l) => appendTexto(l, align, bold, size, true));
  };

  const dataHora = new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });

  escpos += COMANDOS.INIT;

  // =========================================================================
  // VIA ÚNICA: CAIXA / BALCÃO / EXPEDIÇÃO (42 COLUNAS NATIVAS BEMATECH)
  // =========================================================================
  appendTexto('COISAS DA ROCA - PEDIDO WHATSAPP', 'CENTER', true, 'DOUBLE_HEIGHT');
  appendTexto(LINHA_DUPLA_SEP, 'CENTER', false, 'NORMAL');
  appendTexto(`PEDIDO : #${pedido.pedidoId}`, 'LEFT', true, 'DOUBLE_HEIGHT');
  appendQuebrado(`DATA   : ${dataHora}`, 'LEFT', true, 'DOUBLE_HEIGHT', '         ');
  appendQuebrado(`CLIENTE: ${pedido.clienteNome}`, 'LEFT', true, 'DOUBLE_HEIGHT', '         ');
  if (pedido.clienteTelefone) {
    const contatoExibicao = formatarTelefoneContato(pedido.clienteTelefone);
    appendQuebrado(`CONTATO: ${contatoExibicao}`, 'LEFT', true, 'DOUBLE_HEIGHT', '         ');
  }
  appendQuebrado(`ENTREGA: ${pedido.enderecoEntrega || 'Retirada no Balcao'}`, 'LEFT', true, 'DOUBLE_HEIGHT', '         ');
  appendQuebrado(`PGTO   : ${pedido.formaPagamento || 'A combinar'}`, 'LEFT', true, 'DOUBLE_HEIGHT', '         ');
  appendTexto(LINHA_SIMPLES_SEP, 'CENTER', false, 'NORMAL');

  const temItemPesavel = (pedido.itens || []).some((i) => isItemPesavelKg(i));

  (pedido.itens || []).forEach((item, idx) => {
    if (idx > 0) {
      appendTexto('', 'LEFT', false, 'NORMAL');
    }
    const nomeItem = item.descricao || item.nome || 'Item';
    const un = item.unidade && !String(item.quantidade || '').toUpperCase().includes(String(item.unidade).toUpperCase())
      ? ` ${item.unidade}`
      : '';
    const qtdStr = sanitizarParaTermica(`${item.quantidade || 1}${un}`);
    const linhasItem = formatarItemTermica(nomeItem, qtdStr, LARGURA_TERMICA);
    linhasItem.forEach((linha) => appendTexto(linha, 'LEFT', true, 'DOUBLE_HEIGHT', true));

    const pesavel = isItemPesavelKg(item);
    const prep = item.preparo || item.observacao_corte || item.obs;
    if (prep && !/^(padrao|padrão|conferir|normal)$/i.test(String(prep).trim())) {
      const prefixo = pesavel ? '>> CORTE' : '>> OBS';
      appendQuebrado(`${prefixo}: ${sanitizarParaTermica(prep).toUpperCase()}`, 'LEFT', true, 'DOUBLE_HEIGHT', '  ');
    }
    if (pesavel) {
      appendTexto('PESO REAL: _________  VALOR R$: _________', 'LEFT', false, 'NORMAL');
    }
  });

  appendTexto(LINHA_SIMPLES_SEP, 'CENTER', false, 'NORMAL');
  if (pedido.observacoesGerais) {
    appendQuebrado(`OBS    : ${pedido.observacoesGerais}`, 'LEFT', true, 'DOUBLE_HEIGHT', '         ');
  }
  if (temItemPesavel) {
    appendTexto('TOTAL PESO: ________  VALOR R$: _________', 'LEFT', true, 'NORMAL');
  }
  appendTexto('ANOTACOES: ______________________________', 'LEFT', false, 'NORMAL');
  appendTexto(LINHA_DUPLA_SEP, 'CENTER', false, 'NORMAL');

  // Avanço curto (3 linhas) para a guilhotina não cortar o rodapé (ANOTACOES / TOTAL PESO)
  escpos += '\n\n\n';
  escpos += COMANDOS.BEEP;
  escpos += COMANDOS.CUT_FULL;

  return escpos;
}

function montarFitaFechamentoEscPos(resumo) {
  let escpos = COMANDOS.INIT;
  const append = (txt, align = 'LEFT', bold = false, size = 'NORMAL') => {
    escpos += align === 'CENTER' ? COMANDOS.ALIGN_CENTER : COMANDOS.ALIGN_LEFT;
    escpos += size === 'DOUBLE_HEIGHT' ? COMANDOS.DOUBLE_HEIGHT : COMANDOS.TEXT_NORMAL;
    escpos += bold ? COMANDOS.TEXT_BOLD : COMANDOS.TEXT_NO_BOLD;
    escpos += `${sanitizarParaTermica(txt)}\n`;
    if (size !== 'NORMAL' || bold) {
      escpos += COMANDOS.TEXT_NORMAL;
    }
  };

  append('COISAS DA ROCA - FECHAMENTO DO DIA', 'CENTER', true, 'DOUBLE_HEIGHT');
  append(`DATA: ${resumo.data || new Date().toLocaleDateString('pt-BR')}`, 'CENTER', false, 'NORMAL');
  append(LINHA_DUPLA_SEP, 'CENTER', false, 'NORMAL');
  append(formatarLinhaDupla('TOTAL PEDIDOS WHATSAPP:', String(resumo.totalPedidos || 0)), 'LEFT', true, 'DOUBLE_HEIGHT');
  append(formatarLinhaDupla('FATURAMENTO ESTIMADO:', `R$ ${Number(resumo.faturamentoTotal || 0).toFixed(2)}`), 'LEFT', true, 'DOUBLE_HEIGHT');
  append(LINHA_SIMPLES_SEP, 'CENTER', false, 'NORMAL');
  append('DIVISAO POR PAGAMENTO:', 'LEFT', true, 'NORMAL');
  append(formatarLinhaDupla('- Pix:', `R$ ${Number(resumo.porPagamento?.PIX || 0).toFixed(2)}`), 'LEFT', false, 'NORMAL');
  append(formatarLinhaDupla('- Cartao:', `R$ ${Number(resumo.porPagamento?.CARTAO || 0).toFixed(2)}`), 'LEFT', false, 'NORMAL');
  append(formatarLinhaDupla('- Dinheiro:', `R$ ${Number(resumo.porPagamento?.DINHEIRO || 0).toFixed(2)}`), 'LEFT', false, 'NORMAL');
  append(LINHA_DUPLA_SEP, 'CENTER', false, 'NORMAL');
  escpos += '\n\n\n' + COMANDOS.CUT_FULL;
  return escpos;
}

async function enfileirarImpressaoPedido(pedido) {
  const dadosEscpos = montarComandaEscPos(pedido);
  const base64Escpos = Buffer.from(dadosEscpos, 'ascii').toString('base64');

  const res = await pool.query(
    `INSERT INTO fila_impressao (
      pedido_id, cliente_telefone, cliente_nome, tipo_comanda,
      dados_formatados_escpos, status, criado_em, atualizado_em
    ) VALUES ($1, $2, $3, $4, $5, 'PENDENTE', NOW(), NOW())
    RETURNING id, pedido_id, status;`,
    [
      pedido.pedidoId,
      pedido.clienteTelefone,
      sanitizarParaTermica(pedido.clienteNome),
      'ACOUGUE',
      base64Escpos,
    ]
  );

  return res.rows[0];
}

async function enfileirarFitaFechamento(resumo) {
  const dadosEscpos = montarFitaFechamentoEscPos(resumo);
  const base64Escpos = Buffer.from(dadosEscpos, 'ascii').toString('base64');

  const res = await pool.query(
    `INSERT INTO fila_impressao (
      pedido_id, cliente_telefone, cliente_nome, tipo_comanda,
      dados_formatados_escpos, status, criado_em, atualizado_em
    ) VALUES ($1, $2, $3, 'FECHAMENTO', $4, 'PENDENTE', NOW(), NOW())
    RETURNING id, pedido_id, status;`,
    [
      `FECH-${new Date().toISOString().slice(0, 10)}`,
      'LOJA',
      'FECHAMENTO EXPEDIENTE 19H30',
      base64Escpos,
    ]
  );

  return res.rows[0];
}

async function buscarProximoPedidoFila({ incluirTeste48 = true } = {}) {
  await pool
    .query(
      `UPDATE fila_impressao
       SET status = 'PENDENTE',
           tentativas = COALESCE(tentativas, 0) + 1,
           atualizado_em = NOW()
       WHERE status = 'IMPRIMINDO'
         AND atualizado_em < NOW() - INTERVAL '2 minutes'
         AND COALESCE(tentativas, 0) < 10;`
    )
    .catch(() => {});

  const res = await pool.query(
    `UPDATE fila_impressao
     SET status = 'IMPRIMINDO', atualizado_em = NOW()
     WHERE id = (
       SELECT id
       FROM fila_impressao
       WHERE status = 'PENDENTE'
         AND COALESCE(tentativas, 0) < 10
         AND ($1::boolean = true OR pedido_id NOT LIKE 'TESTE-48%')
       ORDER BY criado_em ASC
       FOR UPDATE SKIP LOCKED
       LIMIT 1
     )
     RETURNING id, pedido_id, cliente_nome, dados_formatados_escpos;`,
    [Boolean(incluirTeste48)]
  );

  return res.rows[0] || null;
}

async function confirmarImpressaoJob(id) {
  const res = await pool.query(
    `UPDATE fila_impressao
     SET status = 'IMPRESSO', impresso_em = NOW(), atualizado_em = NOW()
     WHERE id = $1
     RETURNING id, pedido_id, cliente_nome, cliente_telefone, status;`,
    [id]
  );
  return res.rows[0] || null;
}

module.exports = {
  isItemPesavelKg,
  sanitizarParaTermica,
  montarComandaEscPos,
  montarFitaFechamentoEscPos,
  enfileirarImpressaoPedido,
  enfileirarFitaFechamento,
  buscarProximoPedidoFila,
  confirmarImpressaoJob,
};
