/**
 * SERVIÇO DE FORMATAÇÃO E FILA DE IMPRESSÃO ESC/POS (CAIXA 1 PDV)
 * Padrão: Bematech MP-100S TH / 80mm (42 Colunas Font A, ASCII Puro Sanitizado)
 */

const { pool } = require('../database');

const ESC = '\x1B';
const GS = '\x1D';
const LARGURA_TERMICA = 42;
const LARGURA_TERMICA_DUPLA = 21;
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


function limparEnderecoComanda(endereco = '') {
  return String(endereco || '')
    .replace(/\[CONFIRMAR\s+END\.?\]\s*/gi, '')
    .replace(/_?\(endere[çc]o salvo[^)]*\)_?/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function limparNomeItemTermica(nome = '') {
  let limpo = String(nome || '').trim();
  // Remove resíduos de cotação de preço/kg colados no nome (ex: "Paleta bovina 44.99kg", "Patinho R$ 55,99/kg")
  limpo = limpo
    .replace(/\s+(?:r\$\s*)?\d{2,3}[.,]\d{2}\s*\/?\s*(?:kg|kilo|quilo|k)?\b/gi, '')
    .replace(/\s*[—\-–]\s*R\$\s*\d+(?:[.,]\d{1,2})?\s*$/gi, '')
    // Remove prefixos duplicados de quantidade/abreviação no nome (ex: "1k paleta", "1.k. lombo", "k patinho", "12.caixas de leites")
    .replace(/^(?:\d+(?:[.,]\d+)?\s*\.?\s*(?:k(?:g|ilos?)?|quilos?|g|gr|gramas?|caixas?|cx|un(?:id(?:ades?)?)?|pct|pacotes?|fd|fardos?|lt|litros?)\.?|k)\s+(?:de\s+|-\s*)?/i, '')
    .replace(/^[.\-\s]+|[.\-\s]+$/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return limpo || String(nome || '').trim() || 'Item';
}

function classificarSetorItem(item = {}) {
  const nome = sanitizarParaTermica(limparNomeItemTermica(item.descricao || item.nome || '')).toLowerCase();
  const un = sanitizarParaTermica(item.unidade || '').toLowerCase();

  if (/\b(agua|galao|20l|sal\s+grosso|parrilla|refrigerante|coca|guarana|cerveja|heineken|carvao|arroz|feijao|azeite|oleo|macarrao|farinha|acucar|cafe|leite|queijo|requeijao|manteiga|margarina|doce|biscoito|bolacha|pao\s+de\s+alho|pao|batata|tomate|cebola|alho|limao|verdura|legume|molho|extrato|milho|ervilha|maionese|ketchup|mostarda|vinagre|temper|suco|achocolatado|iogurte|ovos?|ovo|caixa|fardo|refriger|sorvete|picole|acai|gelo|sobremesa|pudim|bolo|torta|nutribon|kibon|pote)\b/i.test(nome)) {
    return 'MERCEARIA';
  }
  if (/\b(patinho|alcatra|contra|file|picanha|cha|acem|paleta|fraldinha|costela|maminha|musculo|lagarto|cupim|bife|carne|frango|coxa|sobrecoxa|coxinha|asa|tulipa|peito|linguica|pernil|lombo|bisteca|bacon|coracao|figado|mocoto|rabada|bovino|suino|porco|moid[ao]|espeto|churrasco|hamburguer|salsicha|calabresa|paio|toucinho|torresmo|ossobuco|miolo)\b/i.test(nome)) {
    return 'ACOUGUE';
  }
  if (/\b(kg|kilo|quilo|g|gr|gramas)\b/i.test(un) || Number(item.valorPedidoReais) > 0) {
    return 'ACOUGUE';
  }
  if (/\b(cx|caixa|lt|litro|fd|fardo|garrafa|lata)\b/i.test(un)) {
    return 'MERCEARIA';
  }
  return 'MERCEARIA';
}

function isItemPesavelKg(item = {}) {
  const nome = sanitizarParaTermica(limparNomeItemTermica(item.descricao || item.nome || '')).toLowerCase();
  const un = String(item.unidade || item.quantidade || '').toLowerCase();
  if (classificarSetorItem(item) === 'MERCEARIA') {
    return false;
  }
  if (Number(item.valorPedidoReais) > 0) return true;
  if (/\b(agua|galao|20l|sal\s+grosso|parrilla|refrigerante|coca|guarana|cerveja|heineken|carvao|arroz|feijao|azeite|oleo|macarrao|farinha|acucar|cafe|leite|queijo|biscoito|pao\s+de\s+alho|batata|tomate|sorvete|picole|acai|gelo)\b/i.test(nome)) {
    return false;
  }
  if (/\b(un|und|unid|pct|pacote|cx|caixa|lt|litro|garrafa|lata|fardo)\b/i.test(un) && !/\b(kg|quilo|kilo|g|gr|gramas)\b/i.test(un)) {
    return false;
  }
  return true;
}

function formatarQuantidadeDestaque(item = {}) {
  const setor = classificarSetorItem(item);
  const valorReais = Number(item.valorPedidoReais || 0);
  if (valorReais > 0 && setor !== 'MERCEARIA') {
    return `R$ ${valorReais.toFixed(2).replace('.', ',')}`;
  }
  const qtdStr = String(item.quantidade || '1').trim();
  let un = sanitizarParaTermica(item.unidade || '').toUpperCase();
  if (un === 'R$' && setor === 'MERCEARIA') {
    const numCheck = parseFloat(qtdStr.replace(',', '.'));
    if (!Number.isFinite(numCheck) || (valorReais > 0 && Math.abs(numCheck - valorReais) < 0.01)) {
      return '1 UN';
    }
    un = 'UN';
  }
  const numVal = parseFloat(qtdStr.replace(',', '.'));
  if (un === 'KG' && Number.isFinite(numVal) && numVal > 0) {
    if (numVal < 1) {
      return `${Math.round(numVal * 1000)} G`;
    }
    const limpoNum = parseFloat(numVal.toFixed(3)).toString().replace('.', ',');
    return `${limpoNum} KG`;
  }
  const qtdRaw = qtdStr.replace('.', ',');
  if (un && !qtdRaw.toUpperCase().includes(un)) {
    return `${qtdRaw} ${un}`.trim();
  }
  return sanitizarParaTermica(qtdRaw) || '1 UN';
}

function pagamentoValidoComanda(formaPagamento = '') {
  const pgto = sanitizarParaTermica(formaPagamento);
  if (!pgto) return '';
  if (/^(a\s+confirmar|a\s+combinar|confirmado\s+no\s+balc[aã]o|balc[aã]o|nao\s+informado|n\/a|-)$/i.test(pgto)) {
    return '';
  }
  return pgto;
}

function filtrarObservacaoComanda(obs = '') {
  const bruto = String(obs || '').trim();
  if (!bruto) return { texto: '', agendado: false };

  const partes = bruto
    .split(/[;\n]+|\.(?=\s+[A-Za-zÀ-ÿ]|$)/)
    .map((p) => sanitizarParaTermica(p))
    .filter(Boolean)
    .filter((p) => {
      const lower = p.toLowerCase();
      if (/^(cliente\s+)?pediu\s+para\s+entregar$/i.test(lower)) return false;
      if (/^entrega\s+solicitada$/i.test(lower)) return false;
      if (/^entregar\s+no\s+endere[cç]o$/i.test(lower)) return false;
      if (/^sem\s+observa[cç][oõ]es$/i.test(lower)) return false;
      if (/^confirmado\s+no\s+balc[aã]o$/i.test(lower)) return false;
      if (/^transcrito\s+via\s+groq\s+whisper$/i.test(lower)) return false;
      if (/^audio\s+de\s+atendimento/i.test(lower)) return false;
      if (/^(nenhuma|nao\s+ha|n\/a|-)$/i.test(lower)) return false;
      return true;
    });

  const texto = partes.join('; ').trim();
  if (!texto) return { texto: '', agendado: false };
  const agendado = /\b(amanh[aã]|outro\s+dia|pr[oó]ximo\s+dia|segunda|ter[cç]a|quarta|quinta|sexta|s[aá]bado|domingo|agendad[oa]|para\s+dia\s+\d{1,2}|\d{1,2}\/\d{1,2})\b/i.test(texto);
  return { texto, agendado };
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
    const largura = size === 'DOUBLE_BOTH' || size === 'DOUBLE_WIDTH' ? LARGURA_TERMICA_DUPLA : LARGURA_TERMICA;
    const linhas = quebrarLinhasTermica(txt, largura, indent);
    linhas.forEach((l) => appendTexto(l, align, bold, size, true));
  };

  const agora = new Date();
  const dataCurta = agora.toLocaleString('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).replace(',', '');

  const enderecoLimpo = limparEnderecoComanda(pedido.enderecoEntrega) || 'Retirada no Balcao';
  const contatoExibicao = pedido.clienteTelefone ? formatarTelefoneContato(pedido.clienteTelefone) : '';
  const itensBrutos = Array.isArray(pedido.itens) ? pedido.itens : [];
  const itensAcougue = [];
  const itensMercearia = [];
  itensBrutos.forEach((it) => {
    if (classificarSetorItem(it) === 'ACOUGUE') itensAcougue.push(it);
    else itensMercearia.push(it);
  });
  const totalItens = itensBrutos.length;

  escpos += COMANDOS.INIT;

  if (pedido.correcaoDePedidoId) {
    appendTexto(LINHA_DUPLA_SEP, 'CENTER', true, 'NORMAL');
    appendQuebrado(`*** CORRECAO DO #${sanitizarParaTermica(pedido.correcaoDePedidoId)} ***`, 'CENTER', true, 'DOUBLE_HEIGHT', '');
    appendTexto('DESCARTAR VIA ANTERIOR', 'CENTER', true, 'DOUBLE_HEIGHT');
  }

  // =========================================================================
  // VIA UNICA: ACOUGUE / MERCEARIA / BALCAO (42 COLUNAS NATIVAS BEMATECH)
  // =========================================================================
  appendTexto(LINHA_DUPLA_SEP, 'CENTER', true, 'NORMAL');
  appendTexto('COISAS DA ROCA - COMANDA WHATSAPP', 'CENTER', true, 'DOUBLE_HEIGHT');
  appendTexto(LINHA_DUPLA_SEP, 'CENTER', true, 'NORMAL');
  appendTexto(`PEDIDO : #${pedido.pedidoId}`, 'LEFT', true, 'DOUBLE_HEIGHT');
  if (contatoExibicao) {
    appendTexto(formatarLinhaDupla(`DATA: ${dataCurta}`, `FONE: ${contatoExibicao}`, LARGURA_TERMICA), 'LEFT', true, 'NORMAL', true);
  } else {
    appendTexto(`DATA: ${dataCurta}`, 'LEFT', true, 'NORMAL');
  }
  appendQuebrado(`CLIENTE: ${pedido.clienteNome || 'Cliente Balcao'}`, 'LEFT', true, 'DOUBLE_HEIGHT', '         ');
  const pgtoValido = pagamentoValidoComanda(pedido.formaPagamento);
  if (pgtoValido) {
    appendQuebrado(`PGTO   : ${pgtoValido}`, 'LEFT', true, 'DOUBLE_HEIGHT', '         ');
  }
  appendQuebrado(`ENTREGA: ${enderecoLimpo}`, 'LEFT', true, 'DOUBLE_HEIGHT', '         ');

  const obsInfo = filtrarObservacaoComanda(pedido.observacoesGerais);
  if (obsInfo.texto) {
    appendTexto(LINHA_SIMPLES_SEP, 'CENTER', true, 'NORMAL');
    const rotuloObs = obsInfo.agendado ? '!! AGENDADO: ' : '!! OBS : ';
    appendQuebrado(`${rotuloObs}${obsInfo.texto}`, 'LEFT', true, 'DOUBLE_HEIGHT', '         ');
  }

  let contadorGlobal = 0;
  const renderizarBlocoSetor = (tituloSetor, lista) => {
    if (!lista.length) return;
    const rotuloQtd = lista.length === 1 ? '1 ITEM' : `${lista.length} ITENS`;
    appendTexto(LINHA_DUPLA_SEP, 'CENTER', true, 'NORMAL');
    appendTexto(`>>> ${tituloSetor} (${rotuloQtd}) <<<`, 'LEFT', true, 'DOUBLE_HEIGHT');
    appendTexto(LINHA_SIMPLES_SEP, 'CENTER', true, 'NORMAL');

    lista.forEach((item, idxLocal) => {
      if (idxLocal > 0) {
        appendTexto('', 'LEFT', false, 'NORMAL');
      }
      contadorGlobal += 1;
      const numStr = String(contadorGlobal).padStart(2, '0');
      const totStr = String(totalItens).padStart(2, '0');
      appendTexto(formatarLinhaDupla(`[ITEM ${numStr}/${totStr}]`, '[ ] SEPARADO', LARGURA_TERMICA), 'LEFT', true, 'NORMAL', true);

      const qtdDestaque = formatarQuantidadeDestaque(item);
      const nomeLimpo = sanitizarParaTermica(limparNomeItemTermica(item.descricao || item.nome || 'Item')).toUpperCase();
      appendQuebrado(`${qtdDestaque} ${nomeLimpo}`, 'LEFT', true, 'DOUBLE_BOTH', '');

      const setor = classificarSetorItem(item);
      const pesavel = setor === 'ACOUGUE' || isItemPesavelKg(item);
      const prepBruto = String(item.preparo || item.observacao_corte || item.obs || '').trim();
      const prepLimpo = prepBruto && !/^(padrao|padrão|conferir|normal)$/i.test(prepBruto)
        ? sanitizarParaTermica(prepBruto).toUpperCase()
        : '';
      const ehPedidoValor = Number(item.valorPedidoReais || 0) > 0 && setor !== 'MERCEARIA';
      const textoSub = ehPedidoValor
        ? (prepLimpo && !prepLimpo.includes('PEDIDO POR VALOR') ? `${prepLimpo} (PEDIDO POR VALOR)` : (prepLimpo || 'PEDIDO POR VALOR'))
        : prepLimpo;

      if (textoSub) {
        const prefixo = pesavel ? '>> CORTE' : '>> OBS';
        appendQuebrado(`${prefixo}: ${textoSub}`, 'LEFT', true, 'DOUBLE_HEIGHT', '  ');
      }

      const precoKg = Number(item.precoPorKg || 0);
      const precoUnit = Number(item.precoInformado || 0);
      if (precoKg > 0) {
        appendTexto(`PRECO: R$ ${precoKg.toFixed(2).replace('.', ',')}/kg`, 'LEFT', true, 'NORMAL');
      } else if (precoUnit > 0 && !ehPedidoValor) {
        appendTexto(`PRECO: R$ ${precoUnit.toFixed(2).replace('.', ',')}`, 'LEFT', true, 'NORMAL');
      }
    });
  };

  renderizarBlocoSetor('ACOUGUE', itensAcougue);
  renderizarBlocoSetor('MERCEARIA / FRIOS', itensMercearia);

  appendTexto(LINHA_DUPLA_SEP, 'CENTER', true, 'NORMAL');
  appendTexto('ANOTACOES:', 'LEFT', true, 'DOUBLE_HEIGHT');
  appendTexto('_'.repeat(LARGURA_TERMICA), 'LEFT', true, 'DOUBLE_HEIGHT');
  appendTexto('_'.repeat(LARGURA_TERMICA), 'LEFT', true, 'DOUBLE_HEIGHT');
  appendTexto('CONFERIDO POR: ' + '_'.repeat(LARGURA_TERMICA - 15), 'LEFT', true, 'DOUBLE_HEIGHT');
  appendTexto(LINHA_DUPLA_SEP, 'CENTER', true, 'NORMAL');

  // Avanço seguro de 4 linhas para a guilhotina não cortar o rodapé
  escpos += '\n\n\n\n';
  escpos += COMANDOS.BEEP;
  escpos += COMANDOS.CUT_FULL;

  return escpos;
}

function montarAvisoCancelamentoEscPos({ pedidoId, clienteNome = 'Cliente Balcao', clienteTelefone = '' } = {}) {
  let escpos = COMANDOS.INIT;
  const append = (txt, align = 'LEFT', bold = true, size = 'NORMAL', preserveIndent = false) => {
    if (align === 'CENTER') escpos += COMANDOS.ALIGN_CENTER;
    else if (align === 'RIGHT') escpos += COMANDOS.ALIGN_RIGHT;
    else escpos += COMANDOS.ALIGN_LEFT;

    if (size === 'DOUBLE_HEIGHT') escpos += COMANDOS.DOUBLE_HEIGHT;
    else if (size === 'DOUBLE_WIDTH') escpos += COMANDOS.DOUBLE_WIDTH;
    else if (size === 'DOUBLE_BOTH') escpos += COMANDOS.DOUBLE_BOTH;
    else escpos += COMANDOS.TEXT_NORMAL;

    escpos += bold ? COMANDOS.TEXT_BOLD : COMANDOS.TEXT_NO_BOLD;
    escpos += `${sanitizarParaTermica(txt, { preserveIndent })}\n`;
    if (size !== 'NORMAL' || bold) {
      escpos += COMANDOS.TEXT_NORMAL;
    }
  };

  const codLimpo = sanitizarParaTermica(pedidoId || 'BAL-0000').replace(/^#/, '');
  const foneFmt = clienteTelefone ? formatarTelefoneContato(clienteTelefone) : '';
  append(LINHA_DUPLA_SEP, 'CENTER', true, 'NORMAL');
  append('*** CANCELADO ***', 'CENTER', true, 'DOUBLE_BOTH');
  append(LINHA_DUPLA_SEP, 'CENTER', true, 'NORMAL');
  append(`PEDIDO : #${codLimpo}`, 'LEFT', true, 'DOUBLE_HEIGHT');
  quebrarLinhasTermica(`CLIENTE: ${clienteNome || 'Cliente Balcao'}`, LARGURA_TERMICA, '         ')
    .forEach((l) => append(l, 'LEFT', true, 'DOUBLE_HEIGHT', true));
  if (foneFmt) {
    append(`FONE   : ${foneFmt}`, 'LEFT', true, 'NORMAL');
  }
  append(LINHA_SIMPLES_SEP, 'CENTER', true, 'NORMAL');
  append('NAO SEPARAR / DESCARTAR VIA', 'CENTER', true, 'DOUBLE_HEIGHT');
  append(LINHA_DUPLA_SEP, 'CENTER', true, 'NORMAL');

  escpos += '\n\n\n\n';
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

async function enfileirarCancelamentoPedido({ pedidoId, clienteNome = 'Cliente Balcao', clienteTelefone = '' } = {}) {
  const codLimpo = sanitizarParaTermica(pedidoId || 'BAL-0000').replace(/^#/, '');
  const dadosEscpos = montarAvisoCancelamentoEscPos({ pedidoId: codLimpo, clienteNome, clienteTelefone });
  const base64Escpos = Buffer.from(dadosEscpos, 'ascii').toString('base64');

  const res = await pool.query(
    `INSERT INTO fila_impressao (
      pedido_id, cliente_telefone, cliente_nome, tipo_comanda,
      dados_formatados_escpos, status, criado_em, atualizado_em
    ) VALUES ($1, $2, $3, 'CANCELAMENTO', $4, 'PENDENTE', NOW(), NOW())
    RETURNING id, pedido_id, status;`,
    [
      `CANC-${codLimpo}`,
      String(clienteTelefone || 'LOJA'),
      sanitizarParaTermica(clienteNome || 'Cliente Balcao'),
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
  classificarSetorItem,
  limparEnderecoComanda,
  limparNomeItemTermica,
  formatarQuantidadeDestaque,
  pagamentoValidoComanda,
  filtrarObservacaoComanda,
  sanitizarParaTermica,
  montarComandaEscPos,
  montarAvisoCancelamentoEscPos,
  montarFitaFechamentoEscPos,
  enfileirarImpressaoPedido,
  enfileirarCancelamentoPedido,
  enfileirarFitaFechamento,
  buscarProximoPedidoFila,
  confirmarImpressaoJob,
};
