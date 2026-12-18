/**
 * ACR Gestor — Helpers puros de frontend (UMD: navegador + Node test)
 * Sem dependência de backend local; conecta diretamente à API oficial no Render.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.ACRGestorHelpers = factory();
  }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const API_BASE = (typeof window !== 'undefined' && window.location && window.location.hostname.includes('onrender.com'))
    ? '/api/gestor'
    : 'https://coisasdaroca-core.onrender.com/api/gestor';
  const MAX_FOTOS_ENCARTE = 15;

  const CATEGORIAS_DAM = [
    {
      id: 'principais',
      label: 'Principais',
      itens: [
        'Patinho Bovino',
        'Alcatra',
        'Contra-Filé',
        'Picanha',
        'Acém',
        'Costela Bovina',
        'Peito de Frango',
        'Filé de Peito de Frango',
        'Linguiça Toscana',
        'Água Areia Branca 20L',
        'Água Serra do Segredo 20L',
      ],
    },
    {
      id: 'bovinos',
      label: 'Bovinos',
      itens: [
        'Patinho Bovino',
        'Alcatra',
        'Contra-Filé',
        'Picanha',
        'Acém',
        'Paleta Bovina',
        'Maminha',
        'Fraldinha',
        'Costela Bovina',
        'Músculo',
        'Cupim',
        'Chã Bovino (Coxão Mole)',
        'Lagarto',
        'Filé Mignon',
        'Capa de Filé',
        'Peito Bovino',
        'Carne Seca',
        'Carne de Sol',
        'Fígado Bovino',
        'Rabada',
        'Mocotó',
      ],
    },
    {
      id: 'suinos',
      label: 'Suínos',
      itens: [
        'Lombo Suíno',
        'Carré Suíno',
        'Costela Suína',
        'Pernil Suíno',
        'Barriga Suína',
        'Bacon',
        'Linguiça Toscana',
      ],
    },
    {
      id: 'frango',
      label: 'Frango',
      itens: [
        'Peito de Frango',
        'Filé de Peito de Frango',
        'Sobrecoxa',
        'Coxa c/ Sobrecoxa',
        'Coxinha da Asa',
        'Asa de Frango',
        'Frango a Passarinho',
      ],
    },
    {
      id: 'carneiro',
      label: 'Carneiro',
      itens: [
        'Carré de Carneiro',
        'Costela de Carneiro',
        'Pernil de Carneiro',
      ],
    },
    {
      id: 'agua',
      label: 'Água',
      itens: [
        'Água Areia Branca 20L',
        'Água Serra do Segredo 20L',
      ],
    },
  ];

  function normalizarChaveTexto(texto) {
    return String(texto || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  }

  function buildApiUrl(caminho, base) {
    const root = String(base || API_BASE).replace(/\/+$/, '');
    const path = String(caminho || '').startsWith('/') ? caminho : `/${caminho}`;
    return `${root}${path}`;
  }

  function buildGestorHeaders(pin, extraHeaders) {
    const headers = Object.assign({ 'Content-Type': 'application/json' }, extraHeaders || {});
    const cleanPin = String(pin || '').trim();
    if (cleanPin) {
      headers['x-gestor-pin'] = cleanPin;
    }
    return headers;
  }

  function buildVcfUrl(dias, pin, base) {
    const params = [];
    const nDias = Number(dias) || 0;
    if (nDias > 0) params.push(`dias=${encodeURIComponent(String(nDias))}`);
    const cleanPin = String(pin || '').trim();
    if (cleanPin) params.push(`pin=${encodeURIComponent(cleanPin)}`);
    const qs = params.length ? `?${params.join('&')}` : '';
    return buildApiUrl(`/contatos/export.vcf${qs}`, base);
  }

  function formatarTempoPing(segundos) {
    if (segundos === null || segundos === undefined || Number.isNaN(Number(segundos))) {
      return 'sem sinal';
    }
    const s = Math.max(0, Math.round(Number(segundos)));
    if (s < 60) return `há ${s}s`;
    const min = Math.floor(s / 60);
    if (min < 60) return `há ${min}min`;
    const h = Math.floor(min / 60);
    return `há ${h}h`;
  }

  function formatarStatusImpressora(imp) {
    const info = imp || {};
    const host = info.host || 'DESKTOP-CAIXA';
    const versao = info.version && info.version !== '-' ? `v${String(info.version).replace(/^v/i, '')}` : null;
    const ping = formatarTempoPing(info.ultimoPingSeg);
    const partesBase = [host];
    if (versao) partesBase.push(versao);
    partesBase.push(ping);
    const partes = [info.online ? 'Online' : 'Offline'].concat(partesBase);
    return {
      online: Boolean(info.online),
      tituloHumano: info.online ? 'Conectada agora (Caixa 1)' : 'Sem sinal no Caixa 1',
      resumoCurto: info.online ? `Conectada · ${ping}` : 'Sem sinal · verificar',
      detalheCompleto: partes.join(' · '),
      detalheSemStatus: partesBase.join(' · '),
    };
  }

  function formatarTipoComanda(tipo) {
    const t = String(tipo || '').toUpperCase().trim();
    if (t === 'ACOUGUE') return 'Açougue';
    if (t === 'MERCEARIA') return 'Mercearia';
    if (t === 'FECHAMENTO') return 'Fechamento';
    if (t === 'GERAL' || t === 'COMPLETO') return 'Balcão';
    if (!t) return 'Balcão';
    return t.charAt(0) + t.slice(1).toLowerCase();
  }

  function formatarStatusComanda(status) {
    const s = String(status || 'PENDENTE').toUpperCase().trim();
    if (s === 'IMPRESSO') return { codigo: 'IMPRESSO', label: 'Impressa', classe: 'tag-ok', precisaAtencao: false };
    if (s === 'ERRO') return { codigo: 'ERRO', label: 'Erro ao imprimir', classe: 'tag-accent', precisaAtencao: true };
    if (s === 'IMPRIMINDO') return { codigo: 'IMPRIMINDO', label: 'Imprimindo', classe: 'tag-warn', precisaAtencao: false };
    return { codigo: 'PENDENTE', label: 'Pendente', classe: 'tag-warn', precisaAtencao: true };
  }

  function filtrarComandas(itens, filtro) {
    const lista = Array.isArray(itens) ? itens : [];
    const f = String(filtro || 'TODAS').toUpperCase();
    if (f === 'IMPRESSAS') {
      return lista.filter((c) => String(c?.status || '').toUpperCase() === 'IMPRESSO');
    }
    if (f === 'PENDENTES') {
      return lista.filter((c) => String(c?.status || '').toUpperCase() !== 'IMPRESSO');
    }
    return lista;
  }

  function contarComandasPorFiltro(itens) {
    const lista = Array.isArray(itens) ? itens : [];
    let impressas = 0;
    let pendentes = 0;
    let erros = 0;
    for (const c of lista) {
      const s = String(c?.status || 'PENDENTE').toUpperCase();
      if (s === 'IMPRESSO') impressas++;
      else {
        pendentes++;
        if (s === 'ERRO') erros++;
      }
    }
    return {
      todas: lista.length,
      impressas,
      pendentes,
      erros,
      temAlerta: pendentes > 0 || erros > 0,
    };
  }

  function montarListaFaltasPorCategoria(categoriaId, faltasAtivas, cortesRapidosApi) {
    const faltasArr = Array.isArray(faltasAtivas) ? faltasAtivas : [];
    const faltasSet = new Set(faltasArr.map(normalizarChaveTexto).filter(Boolean));
    const cat = CATEGORIAS_DAM.find((c) => c.id === categoriaId) || CATEGORIAS_DAM[0];

    let baseNomes = [];
    if (cat.id === 'principais') {
      const vistos = new Set();
      const adicionar = (nome) => {
        const clean = String(nome || '').trim();
        const key = normalizarChaveTexto(clean);
        if (!clean || !key || vistos.has(key)) return;
        vistos.add(key);
        baseNomes.push(clean);
      };
      faltasArr.forEach(adicionar);
      cat.itens.forEach(adicionar);
      if (Array.isArray(cortesRapidosApi)) {
        cortesRapidosApi.forEach((c) => adicionar(c?.nome));
      }
    } else {
      baseNomes = cat.itens.slice();
    }

    const mapped = baseNomes.map((nome, idx) => ({
      nome,
      emFalta: faltasSet.has(normalizarChaveTexto(nome)),
      _idx: idx,
    }));

    mapped.sort((a, b) => {
      if (a.emFalta !== b.emFalta) return a.emFalta ? -1 : 1;
      return a._idx - b._idx;
    });

    return mapped.map(({ nome, emFalta }) => ({ nome, emFalta }));
  }

  function calcularPercentualSeguro(atual, total) {
    const a = Number(atual) || 0;
    const t = Number(total) || 0;
    if (t <= 0 || a <= 0) return 0;
    return Math.min(100, Math.round((a / t) * 100));
  }

  function resolverSpintaxPreview(texto, nomeExemplo) {
    const nome = String(nomeExemplo || 'Diogo').trim() || 'Diogo';
    let out = String(texto || '').replace(/\{nome\}/gi, nome);
    out = out.replace(/\{([^{}|]+\|[^{}]+)\}/g, function (_, grupo) {
      const opcoes = grupo.split('|').map((s) => s.trim()).filter(Boolean);
      return opcoes[0] || '';
    });
    out = out.replace(/\{([^{}|]+)(?:\|[^{}]*)?$/g, function (_, primeiroTrecho) {
      return `${primeiroTrecho.trim()}…`;
    });
    return out.replace(/[ \t]+/g, ' ').trim();
  }

  function limparPreviewEditorial(texto, nomeExemplo) {
    const resolvido = resolverSpintaxPreview(texto, nomeExemplo);
    return resolvido
      .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function resolverMensagemCompletaCampanha(campanha, templates, textoLocalSalvo) {
    const camp = campanha || {};
    const local = String(textoLocalSalvo || '').trim();
    if (local && camp.titulo) {
      return {
        texto: resolverSpintaxPreview(local, 'Cliente'),
        textoBruto: local,
        origem: 'local',
      };
    }
    const listaTpls = Array.isArray(templates) ? templates : [];
    const preview = String(camp.textoPreview || '').trim();
    const matchTpl = listaTpls.find((t) => {
      if (!t || !t.templateSpintax) return false;
      if (camp.tipoCoorte && t.tipoCoorte === camp.tipoCoorte) return true;
      return false;
    });
    if (matchTpl && matchTpl.templateSpintax) {
      const resolvedTpl = resolverSpintaxPreview(matchTpl.templateSpintax, 'Cliente');
      const inicioPreview = normalizarChaveTexto(preview).slice(0, 22);
      const inicioTpl = normalizarChaveTexto(resolvedTpl).slice(0, 22);
      if (!inicioPreview || inicioTpl.startsWith(inicioPreview.slice(0, 14)) || camp.tipoCoorte === matchTpl.tipoCoorte) {
        return {
          texto: resolvedTpl,
          textoBruto: matchTpl.templateSpintax,
          origem: 'template',
        };
      }
    }
    return {
      texto: preview ? resolverSpintaxPreview(preview, 'Cliente') : 'Nenhuma mensagem programada nesta campanha.',
      textoBruto: preview,
      origem: 'preview',
    };
  }

  function calcularDimensoesCanvas(largura, altura, maxLargura) {
    const w = Math.max(1, Number(largura) || 1);
    const h = Math.max(1, Number(altura) || 1);
    const maxW = Math.max(1, Number(maxLargura) || 1080);
    const scale = w > maxW ? (maxW / w) : 1;
    return {
      width: Math.round(w * scale),
      height: Math.round(h * scale),
    };
  }

  function reordenarFotos(lista, idx, delta) {
    const arr = Array.isArray(lista) ? lista.slice() : [];
    const alvo = idx + delta;
    if (idx < 0 || idx >= arr.length || alvo < 0 || alvo >= arr.length) return arr;
    const tmp = arr[idx];
    arr[idx] = arr[alvo];
    arr[alvo] = tmp;
    return arr;
  }

  function removerFoto(lista, idx) {
    const arr = Array.isArray(lista) ? lista.slice() : [];
    if (idx < 0 || idx >= arr.length) return arr;
    arr.splice(idx, 1);
    return arr;
  }

  function validarPayloadCampanha(payload) {
    const p = payload || {};
    const texto = String(p.texto || '').trim();
    const imagens = Array.isArray(p.imagensBase64) ? p.imagensBase64.filter(Boolean) : [];
    if (!texto && imagens.length === 0) {
      return { valido: false, erro: 'Digite a mensagem ou selecione ao menos 1 foto' };
    }
    if (imagens.length > MAX_FOTOS_ENCARTE) {
      return { valido: false, erro: `Limite máximo de ${MAX_FOTOS_ENCARTE} fotos` };
    }
    const loteDiarioMax = Math.min(350, Math.max(10, Number(p.loteDiarioMax) || 250));
    const metaTotal = Math.max(0, Math.floor(Number(p.metaTotal) || 0));
    return {
      valido: true,
      dados: {
        titulo: String(p.titulo || 'Encarte / Oferta Coisas da Roça').trim() || 'Encarte / Oferta Coisas da Roça',
        texto,
        tipoCoorte: String(p.tipoCoorte || 'OFERTA_RELAMPAGO_CHEFE').trim() || 'OFERTA_RELAMPAGO_CHEFE',
        imagensBase64: imagens,
        loteDiarioMax,
        metaTotal,
        publicarStatus: Boolean(p.publicarStatus),
      },
    };
  }

  const PRESETS_DESOSSA_DAM = [
    { id: 'patinho', label: 'Patinho bovino', buscaCatalogo: 'Patinho', compraKg: 32.5, quebraPct: 18, margemPct: 35, pesoPadraoKg: 4.5 },
    { id: 'alcatra', label: 'Alcatra completa', buscaCatalogo: 'Alcatra', compraKg: 35.9, quebraPct: 22, margemPct: 35, pesoPadraoKg: 5.2 },
    { id: 'contra', label: 'Contra-filé', buscaCatalogo: 'Contra File', compraKg: 38.0, quebraPct: 15, margemPct: 32, pesoPadraoKg: 6.0 },
    { id: 'picanha', label: 'Picanha', buscaCatalogo: 'Picanha', compraKg: 56.0, quebraPct: 10, margemPct: 30, pesoPadraoKg: 1.6 },
    { id: 'acem', label: 'Acém bovino', buscaCatalogo: 'Acem', compraKg: 24.5, quebraPct: 20, margemPct: 38, pesoPadraoKg: 6.5 },
    { id: 'paleta', label: 'Paleta bovina', buscaCatalogo: 'Paleta', compraKg: 25.0, quebraPct: 19, margemPct: 36, pesoPadraoKg: 5.5 },
    { id: 'maminha', label: 'Maminha', buscaCatalogo: 'Maminha', compraKg: 34.0, quebraPct: 14, margemPct: 34, pesoPadraoKg: 2.2 },
    { id: 'fraldinha', label: 'Fraldinha', buscaCatalogo: 'Fraldinha', compraKg: 31.5, quebraPct: 16, margemPct: 35, pesoPadraoKg: 2.0 },
    { id: 'costela', label: 'Costela bovina', buscaCatalogo: 'Costela Bovina', compraKg: 21.5, quebraPct: 25, margemPct: 40, pesoPadraoKg: 8.0 },
    { id: 'cha', label: 'Chã bovino (Coxão Mole)', buscaCatalogo: 'Coxao Mole', compraKg: 33.8, quebraPct: 15, margemPct: 34, pesoPadraoKg: 5.0 },
    { id: 'lombo_suino', label: 'Lombo suíno', buscaCatalogo: 'Lombo Suino', compraKg: 19.5, quebraPct: 12, margemPct: 38, pesoPadraoKg: 3.5 },
    { id: 'pernil_suino', label: 'Pernil suíno', buscaCatalogo: 'Pernil Suino', compraKg: 15.8, quebraPct: 22, margemPct: 38, pesoPadraoKg: 7.0 },
    { id: 'peito_frango', label: 'Peito de frango c/ osso', buscaCatalogo: 'Peito de Frango', compraKg: 12.9, quebraPct: 24, margemPct: 38, pesoPadraoKg: 15.0 },
    { id: 'sobrecoxa', label: 'Sobrecoxa de frango', buscaCatalogo: 'Sobrecoxa', compraKg: 10.5, quebraPct: 14, margemPct: 40, pesoPadraoKg: 15.0 },
  ];

  function arred2(n) {
    return Math.round((Number(n) || 0) * 100) / 100;
  }

  function calcularDesossaPeca(entrada) {
    const e = entrada || {};
    const compraKg = Math.max(0, Number(e.compraKg ?? e.custoKg) || 0);
    const quebraPct = Math.min(80, Math.max(0, Number(e.quebraPct) || 0));
    const margemPct = Math.max(0, Number(e.margemPct) || 0);
    const pesoKg = Math.max(0, Number(e.pesoKg) || 0);

    const fatorAproveitamento = Math.max(0.2, 1 - quebraPct / 100);
    const custoRealKg = arred2(compraKg / fatorAproveitamento);
    const precoSugeridoKg = arred2(custoRealKg * (1 + margemPct / 100));
    const lucroKg = arred2(precoSugeridoKg - custoRealKg);

    const kgAproveitado = arred2(pesoKg * fatorAproveitamento);
    const kgQuebra = arred2(pesoKg - kgAproveitado);
    const custoTotalPeca = arred2(pesoKg * compraKg);
    const custoQuebra = arred2(kgQuebra * compraKg);
    const faturamentoPeca = arred2(kgAproveitado * precoSugeridoKg);
    const lucroTotalPeca = arred2(faturamentoPeca - custoTotalPeca);

    return {
      compraKg: arred2(compraKg),
      quebraPct,
      margemPct,
      pesoKg: arred2(pesoKg),
      custoRealKg,
      precoSugeridoKg,
      lucroKg,
      kgAproveitado,
      kgQuebra,
      custoTotalPeca,
      custoQuebra,
      faturamentoPeca,
      lucroTotalPeca,
    };
  }

  function gerarCenariosMargem(compraKg, quebraPct, margens) {
    const lista = Array.isArray(margens) && margens.length ? margens : [25, 30, 35, 40];
    return lista.map((m) => {
      const calc = calcularDesossaPeca({ compraKg, quebraPct, margemPct: m, pesoKg: 0 });
      return {
        margemPct: Number(m),
        custoRealKg: calc.custoRealKg,
        precoSugeridoKg: calc.precoSugeridoKg,
        lucroKg: calc.lucroKg,
      };
    });
  }

  function calcularEstimativaCampanha(params) {
    const p = params || {};
    const elegiveis = Math.max(0, Math.floor(Number(p.clientesElegiveis) || 0));
    const metaTotal = Math.max(0, Math.floor(Number(p.metaTotal) || 0));
    const loteDiario = Math.min(350, Math.max(10, Math.floor(Number(p.loteDiarioMax) || 250)));
    const alvoClientes = metaTotal > 0
      ? (elegiveis > 0 ? Math.min(metaTotal, elegiveis) : metaTotal)
      : elegiveis;

    if (alvoClientes <= 0) {
      return {
        alvoClientes: 0,
        loteDiario,
        diasEstimados: 1,
        resumoCurto: `Limite de ${loteDiario} clientes por dia`,
      };
    }

    const dias = Math.max(1, Math.ceil(alvoClientes / loteDiario));
    const diaWord = dias === 1 ? 'dia útil' : 'dias úteis';
    return {
      alvoClientes,
      loteDiario,
      diasEstimados: dias,
      resumoCurto: `${alvoClientes} clientes ÷ ${loteDiario}/dia ≈ ${dias} ${diaWord}`,
    };
  }

  function filtrarComandasComBusca(itens, filtro, termoBusca) {
    const base = filtrarComandas(itens, filtro);
    const q = normalizarChaveTexto(termoBusca);
    if (!q) return base;
    return base.filter((c) => {
      const pedido = normalizarChaveTexto(c?.pedido_id);
      const cliente = normalizarChaveTexto(c?.cliente_nome || 'Balcão');
      const setor = normalizarChaveTexto(formatarTipoComanda(c?.tipo_comanda));
      return pedido.includes(q) || cliente.includes(q) || setor.includes(q);
    });
  }

  function calcularResumoFinanceiro(pixLista, notasLista) {
    const pix = Array.isArray(pixLista) ? pixLista : [];
    const notas = Array.isArray(notasLista) ? notasLista : [];

    let pixConfirmado = 0;
    let pixPendente = 0;
    let pixPendenteQtd = 0;
    let pixConfirmadoQtd = 0;

    for (const p of pix) {
      const val = Number(p?.valor) || 0;
      if (p?.status === 'aprovado') {
        pixConfirmado += val;
        pixConfirmadoQtd++;
      } else {
        pixPendente += val;
        pixPendenteQtd++;
      }
    }

    let notasTotal = 0;
    let notasPagas = 0;
    let notasAPagar = 0;
    let notasAPagarQtd = 0;
    let notasContadorQtd = 0;

    for (const n of notas) {
      const val = Number(n?.valor) || 0;
      notasTotal += val;
      if (n?.pago) {
        notasPagas += val;
      } else {
        notasAPagar += val;
        notasAPagarQtd++;
      }
      if (n?.status === 'aprovado') {
        notasContadorQtd++;
      }
    }

    const totalEntradasPix = arred2(pixConfirmado + pixPendente);
    const totalSaidasNotas = arred2(notasTotal);
    const saldoOperacional = arred2(totalEntradasPix - totalSaidasNotas);

    return {
      pixConfirmado: arred2(pixConfirmado),
      pixPendente: arred2(pixPendente),
      pixPendenteQtd,
      pixConfirmadoQtd,
      totalEntradasPix,
      notasTotal: totalSaidasNotas,
      notasPagas: arred2(notasPagas),
      notasAPagar: arred2(notasAPagar),
      notasAPagarQtd,
      notasContadorQtd,
      notasQtd: notas.length,
      saldoOperacional,
    };
  }

  function determinarModoInstalacaoPwa({
    isStandalone = false,
    userAgent = '',
    temDeferredPrompt = false,
    dispensado = false,
    forcar = false,
  } = {}) {
    if (isStandalone) {
      return { exibir: false, modo: 'instalado', mostrarAtalhoAjuda: false };
    }
    const ua = String(userAgent || '').toLowerCase();
    const isIOS = /iphone|ipad|ipod/.test(ua);
    const modo = temDeferredPrompt ? 'native' : (isIOS ? 'ios' : 'manual');
    const exibir = Boolean(forcar || !dispensado);
    return {
      exibir,
      modo,
      mostrarAtalhoAjuda: true,
    };
  }

  return {
    API_BASE,
    MAX_FOTOS_ENCARTE,
    CATEGORIAS_DAM,
    PRESETS_DESOSSA_DAM,
    normalizarChaveTexto,
    buildApiUrl,
    buildGestorHeaders,
    buildVcfUrl,
    formatarTempoPing,
    formatarStatusImpressora,
    formatarTipoComanda,
    formatarStatusComanda,
    filtrarComandas,
    filtrarComandasComBusca,
    contarComandasPorFiltro,
    montarListaFaltasPorCategoria,
    calcularPercentualSeguro,
    resolverSpintaxPreview,
    limparPreviewEditorial,
    resolverMensagemCompletaCampanha,
    calcularDimensoesCanvas,
    reordenarFotos,
    removerFoto,
    validarPayloadCampanha,
    calcularDesossaPeca,
    gerarCenariosMargem,
    calcularEstimativaCampanha,
    calcularResumoFinanceiro,
    determinarModoInstalacaoPwa,
  };
}));
