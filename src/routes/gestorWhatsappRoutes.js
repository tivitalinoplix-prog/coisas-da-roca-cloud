'use strict';

const express = require('express');

const CORTES_RAPIDOS_PADRAO = [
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
  'Lombo Suíno',
  'Peito de Frango',
  'Sobrecoxa',
  'Coxinha da Asa',
  'Linguiça Toscana',
  'Água Areia Branca 20L',
  'Água Serra do Segredo 20L',
];

const TEMPLATE_ENCARTE_PADRAO = {
  id: 'ENCARTE_OFERTAS',
  tipoCoorte: 'OFERTA_RELAMPAGO_CHEFE',
  titulo: 'Encarte / Oferta do Dia',
  templateSpintax:
    '{Oi|Olá|Bom dia}, {nome}! Confira as ofertas fresquinhas do *Açougue e Mercearia Coisas da Roça*! 🥩🛒 Pode mandar seu pedido por texto ou áudio aqui mesmo no WhatsApp.',
};

function normalizarTextoComparacao(str = '') {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function itemEstaEmFalta(nomeItem, faltasAtivas = []) {
  const alvo = normalizarTextoComparacao(nomeItem);
  if (!alvo) return false;
  return (Array.isArray(faltasAtivas) ? faltasAtivas : []).some((f) => {
    const fl = normalizarTextoComparacao(f);
    return fl && (fl === alvo || fl.includes(alvo) || alvo.includes(fl));
  });
}

function limparNomeContatoVcf(nomeBruto = '', telefone = '') {
  const nome = String(nomeBruto || '').replace(/[\r\n;]+/g, ' ').trim();
  const ehGenerico = !nome || /^(cliente|contato|whatsapp|\.+)$/i.test(nome) || /^cliente\s+whatsapp$/i.test(nome);
  if (ehGenerico) {
    const ultimos4 = String(telefone || '').replace(/\D/g, '').slice(-4) || '0000';
    return `ACR Cliente ${ultimos4}`;
  }
  return /^acr\b/i.test(nome) ? nome : `ACR - ${nome}`;
}

/**
 * Gera conteúdo vCard 3.0 para importação direta no Google Contatos / celular da loja.
 */
function gerarVCardContatos(clientes = []) {
  const blocos = [];
  for (const c of Array.isArray(clientes) ? clientes : []) {
    const tel = String(c?.telefone || '').replace(/\D/g, '');
    if (!/^55\d{10,11}$/.test(tel)) continue;
    const fn = limparNomeContatoVcf(c?.nome, tel);
    blocos.push([
      'BEGIN:VCARD',
      'VERSION:3.0',
      `FN:${fn}`,
      `N:${fn};;;;`,
      `TEL;TYPE=CELL:+${tel}`,
      'ORG:Clientes Coisas da Roca',
      'END:VCARD',
    ].join('\r\n'));
  }
  return blocos.join('\r\n') + (blocos.length ? '\r\n' : '');
}

function autenticarGestorOpcional(req, res, next) {
  const pinConfigurado = String(process.env.GESTOR_APP_PIN || '').trim();
  if (!pinConfigurado) return next();
  const informado = String(req.headers['x-gestor-pin'] || req.query?.pin || '').trim();
  if (informado !== pinConfigurado) {
    return res.status(401).json({ error: 'PIN inválido ou ausente' });
  }
  return next();
}

function decodificarEscPosParaTexto(raw) {
  if (raw === null || raw === undefined) return '';
  let texto = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
  // Se vier em base64 (sem espaços/quebras e só caracteres base64), decodifica primeiro
  if (/^[A-Za-z0-9+/=\r\n]{24,}$/.test(texto.trim()) && !texto.includes(' ') && /[\x1b\x1d]/.test(texto) === false) {
    try {
      const buf = Buffer.from(texto.trim(), 'base64');
      const dec = buf.toString('utf8');
      if (dec && /[a-zA-Z0-9]/.test(dec)) texto = dec;
    } catch (_) {}
  }
  // Remove comandos ESC/GS comuns de impressora térmica (MP-100S TH / ESC-POS)
  texto = texto
    .replace(/\x1b\x40/g, '')          // ESC @ (init)
    .replace(/\x1b\x64./gs, '\n')       // ESC d n (feed)
    .replace(/\x1b[\x20-\x2f]*[\x30-\x7e].?/gs, (m) => {
      // Preserva apenas se o último char for imprimível fora de sequências curtas ESC
      const c = m.charCodeAt(1);
      if ([0x45, 0x61, 0x74, 0x4d, 0x21, 0x2d, 0x47, 0x33, 0x52].includes(c)) return '';
      return '';
    })
    .replace(/\x1d\x56[\x00-\xff]?/gs, '') // GS V (cut)
    .replace(/\x1d\x21[\x00-\xff]/gs, '')  // GS ! (size)
    .replace(/\x1d[\x20-\x7e][\x00-\xff]?/gs, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return texto.slice(0, 2500);
}

function revisarMensagemAntiBan(mensagemRaw = '', tema = '', tom = 'amigavel') {
  const original = String(mensagemRaw || '').trim();
  const motivos = [];
  let nivelRisco = 'baixo';
  let texto = original;

  if (!original) {
    return {
      ok: true,
      mensagemSegura: '',
      nivelRisco: 'alto',
      motivos: ['Mensagem vazia. Escreva uma oferta curta e natural antes de enviar.'],
      motor: 'regras-antiban',
    };
  }

  // Verifica excesso de caixa alta
  const letras = (texto.match(/[A-Za-zÀ-ÿ]/g) || []);
  const maiusculas = (texto.match(/[A-ZÀ-Ý]/g) || []);
  if (letras.length >= 20 && maiusculas.length / letras.length > 0.45) {
    motivos.push('Excesso de letras MAIÚSCULAS (parece spam). Reduzido para escrita natural.');
    nivelRisco = 'alto';
    texto = texto.replace(/\b([A-ZÀ-Ý]{5,})\b/g, (w) => {
      if (['PIX', 'KG', 'OBS', 'ACR', 'OFF', 'VIP'].includes(w)) return w;
      return w.charAt(0) + w.slice(1).toLowerCase();
    });
  }

  // Verifica links encurtados
  if (/(bit\.ly|tinyurl\.com|cutt\.ly|shorturl|encurtador)/i.test(texto)) {
    motivos.push('Evite links encurtados (bit.ly etc.); eles aumentam risco de denúncia/bloqueio.');
    nivelRisco = 'alto';
  }

  // Verifica excesso de exclamações
  if (/!{3,}/.test(texto)) {
    motivos.push('Múltiplos pontos de exclamação reduzidos para leitura mais natural.');
    if (nivelRisco === 'baixo') nivelRisco = 'medio';
    texto = texto.replace(/!{2,}/g, '!');
  }

  // Verifica falta de saudação/personalização {nome}
  if (!/\{nome\}/i.test(texto)) {
    motivos.push('Adicionado {nome} e saudação variada (Spintax) para evitar mensagens idênticas.');
    if (nivelRisco === 'baixo') nivelRisco = 'medio';
    const prefixo = tom === 'direto'
      ? '{Olá|Oi}, {nome}! '
      : '{Olá|Oi|Bom dia}, {nome}! Tudo bem? ';
    texto = `${prefixo}${texto}`;
  }

  // Verifica ausência de opção de saída ou excesso de tamanho
  if (texto.length > 900) {
    motivos.push('Texto longo demais para WhatsApp (ideal abaixo de 650 caracteres).');
    if (nivelRisco === 'baixo') nivelRisco = 'medio';
  }

  if (motivos.length === 0) {
    motivos.push('Mensagem natural, personalizada e com baixo risco de bloqueio.');
  }

  return {
    ok: true,
    mensagemSegura: texto,
    nivelRisco,
    motivos,
    motor: 'regras-antiban',
  };
}

function resumirCampanhaSegura(camp) {
  if (!camp || typeof camp !== 'object') {
    return {
      ativa: false,
      status: 'NENHUMA',
      titulo: 'Nenhuma campanha ativa',
      tipoCoorte: '',
      totalPaginas: 0,
      temVideo: false,
      enviadosAcumulados: 0,
      metaTotal: 0,
      loteDiarioMax: 250,
      iniciarEmMs: 0,
      textoPreview: '',
      textoCompleto: '',
    };
  }
  const status = String(camp.status || 'NENHUMA').toUpperCase();
  const ativa = ['AGENDADA', 'PAUSADA_JANELA', 'EM_EXECUCAO'].includes(status);
  const totalPaginas = Array.isArray(camp.imagensBase64) && camp.imagensBase64.length > 0
    ? camp.imagensBase64.length
    : (camp.imagemBase64 ? 1 : 0);
  return {
    ativa,
    status,
    titulo: String(camp.titulo || 'Encarte / Oferta'),
    tipoCoorte: String(camp.tipoCoorte || ''),
    totalPaginas,
    temVideo: Boolean(camp.videoUrl || camp.base64Video || camp.videoObj),
    enviadosAcumulados: Number(camp.enviadosAcumulados || 0),
    metaTotal: Number(camp.metaTotal || 0),
    loteDiarioMax: Number(camp.loteDiarioMax || 250),
    iniciarEmMs: Number(camp.iniciarEmMs || 0),
    textoPreview: String(camp.texto || '').slice(0, 180),
    textoCompleto: String(camp.texto || ''),
  };
}

function criarRotasGestorWhatsapp(deps = {}) {
  const {
    db = null,
    redisService = null,
    whatsappAdapter = null,
    disparoHumanizadoService = null,
    produtosService = null,
    executarFechamentoExpediente = null,
    sincronizarPausaGlobal = async () => false,
    setPausaGlobal = async () => false,
    obterPollersAtivos = () => [],
    campanhasCatalogo = null,
  } = deps;

  const router = express.Router();
  router.use(autenticarGestorOpcional);

  router.get('/overview', async (req, res) => {
    try {
      const agoraMs = Date.now();
      const automacaoPausada = Boolean(await sincronizarPausaGlobal());
      const redisConectado = Boolean(redisService?.isRedisConectado?.());

      // 1. Impressora (pollers em memória + fallback heartbeat Redis)
      const pollers = Array.isArray(obterPollersAtivos?.()) ? obterPollersAtivos() : [];
      const principalPoller = pollers[0] || null;
      const hbRedis = !principalPoller && redisService?.obterHeartbeatImpressao
        ? await redisService.obterHeartbeatImpressao().catch(() => null)
        : null;
      const ultimoPingMs = Number(principalPoller?.ultimoPollMs || hbRedis?.ultimoPingMs || 0);
      const ultimoPingSeg = ultimoPingMs > 0 ? Math.max(0, Math.round((agoraMs - ultimoPingMs) / 1000)) : null;
      const impressora = {
        online: ultimoPingMs > 0 && (agoraMs - ultimoPingMs) <= 120 * 1000,
        host: principalPoller?.host || hbRedis?.host || 'DESKTOP-CAIXA',
        printer: principalPoller?.printer || hbRedis?.printer || 'MP-100S TH',
        version: principalPoller?.version || hbRedis?.version || '-',
        ultimoPingSeg,
      };

      // 2. Campanha programada (sem trafegar imagens base64)
      const camp = redisService?.obterCampanhaProgramada
        ? await redisService.obterCampanhaProgramada().catch(() => null)
        : null;
      const campanha = resumirCampanhaSegura(camp);

      // 3. Anti-Ban & Base de clientes
      const enviadosHoje = disparoHumanizadoService?.obterTotalDisparosHojePersistido
        ? Number(await disparoHumanizadoService.obterTotalDisparosHojePersistido().catch(() => 0))
        : 0;
      const janelaAberta = Boolean(disparoHumanizadoService?.isJanelaComercialPermitida?.());
      const proximaJanela = disparoHumanizadoService?.calcularProximaJanelaComercialBRT?.() || { label: '-' };

      const antiBan = {
        enviadosHoje,
        tetoDiario: 250,
        janelaAberta,
        proximaJanelaLabel: proximaJanela?.label || '-',
        clientesAtivos: null,
        elegiveisBr: null,
        comNome: null,
        optOut: null,
        enderecosSalvos: null,
      };

      const comandasHoje = {
        total: null,
        impressas: null,
        pendentes: null,
      };

      if (db?.pool && typeof db.pool.query === 'function') {
        try {
          const rCli = await db.pool.query(`
            SELECT
              COUNT(*) FILTER (WHERE COALESCE(opt_out, false) = false) AS ativos,
              COUNT(*) FILTER (WHERE COALESCE(opt_out, false) = false AND telefone ~ '^55[0-9]{10,11}$') AS elegiveis_br,
              COUNT(*) FILTER (
                WHERE COALESCE(opt_out, false) = false
                  AND telefone ~ '^55[0-9]{10,11}$'
                  AND COALESCE(NULLIF(TRIM(nome), ''), 'Cliente WhatsApp') !~* '^(cliente|contato|\\.|whatsapp)'
              ) AS com_nome,
              COUNT(*) FILTER (WHERE opt_out = true) AS opt_out
            FROM public.clientes;
          `);
          const rowCli = rCli?.rows?.[0];
          if (rowCli) {
            antiBan.clientesAtivos = Number(rowCli.ativos || 0);
            antiBan.elegiveisBr = Number(rowCli.elegiveis_br || 0);
            antiBan.comNome = Number(rowCli.com_nome || 0);
            antiBan.optOut = Number(rowCli.opt_out || 0);
          }
        } catch (_) {}

        try {
          const rEnd = await db.pool.query(
            `SELECT COUNT(*) AS enderecos_salvos FROM public.clientes WHERE COALESCE(endereco_padrao, '') <> '';`
          );
          if (rEnd?.rows?.[0]) {
            antiBan.enderecosSalvos = Number(rEnd.rows[0].enderecos_salvos || 0);
          }
        } catch (_) {
          antiBan.enderecosSalvos = null;
        }

        try {
          const rFil = await db.pool.query(`
            SELECT
              COUNT(*) AS total_hoje,
              COUNT(*) FILTER (WHERE status = 'IMPRESSO') AS impressas_hoje,
              COUNT(*) FILTER (WHERE status = 'PENDENTE') AS pendentes_hoje
            FROM public.fila_impressao
            WHERE criado_em >= (date_trunc('day', NOW() AT TIME ZONE 'America/Sao_Paulo') AT TIME ZONE 'America/Sao_Paulo');
          `);
          const rowFil = rFil?.rows?.[0];
          if (rowFil) {
            comandasHoje.total = Number(rowFil.total_hoje || 0);
            comandasHoje.impressas = Number(rowFil.impressas_hoje || 0);
            comandasHoje.pendentes = Number(rowFil.pendentes_hoje || 0);
          }
        } catch (_) {}
      }

      const faltas = redisService?.listarFaltas
        ? (await redisService.listarFaltas().catch(() => [])) || []
        : [];

      return res.json({
        ok: true,
        timestamp: new Date(agoraMs).toISOString(),
        robo: {
          pausado: automacaoPausada,
          ativo: !automacaoPausada,
          redisConectado,
        },
        impressora,
        campanha,
        antiBan,
        comandasHoje,
        faltasCount: faltas.length,
        faltas,
      });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  router.post('/bot/toggle', async (req, res) => {
    try {
      let novoPausado;
      if (typeof req.body?.pausado === 'boolean') {
        novoPausado = req.body.pausado;
      } else {
        const atualPausado = Boolean(await sincronizarPausaGlobal());
        novoPausado = !atualPausado;
      }
      await setPausaGlobal(novoPausado);
      return res.json({ ok: true, pausado: novoPausado, ativo: !novoPausado });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  router.get('/rupturas', async (req, res) => {
    try {
      const faltas = redisService?.listarFaltas
        ? (await redisService.listarFaltas().catch(() => [])) || []
        : [];
      const cortesRapidos = CORTES_RAPIDOS_PADRAO.map((nome) => ({
        nome,
        emFalta: itemEstaEmFalta(nome, faltas),
      }));

      const q = String(req.query?.q || '').trim();
      let catalogoBusca = [];
      if (q.length >= 2 && produtosService && typeof produtosService.carregarCatalogo === 'function') {
        const qNorm = normalizarTextoComparacao(q);
        const lista = produtosService.carregarCatalogo(false) || [];
        const vistos = new Set(CORTES_RAPIDOS_PADRAO.map((c) => normalizarTextoComparacao(c)));
        for (const p of lista) {
          const nome = String(p?.nome || p?.descricao || '').trim();
          const nNorm = normalizarTextoComparacao(nome);
          if (!nome || !nNorm.includes(qNorm) || vistos.has(nNorm)) continue;
          vistos.add(nNorm);
          catalogoBusca.push({
            nome,
            preco: Number(p?.preco || 0),
            emFalta: itemEstaEmFalta(nome, faltas),
          });
          if (catalogoBusca.length >= 15) break;
        }
      }

      return res.json({ ok: true, faltas, cortesRapidos, catalogoBusca });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  router.post('/rupturas/toggle', async (req, res) => {
    try {
      const item = String(req.body?.item || '').trim();
      if (!item) {
        return res.status(400).json({ error: 'Campo "item" é obrigatório.' });
      }
      const faltasAntes = redisService?.listarFaltas
        ? (await redisService.listarFaltas().catch(() => [])) || []
        : [];
      const jaEmFalta = itemEstaEmFalta(item, faltasAntes);
      const novoEstado = typeof req.body?.emFalta === 'boolean' ? req.body.emFalta : !jaEmFalta;

      if (novoEstado) {
        if (redisService?.adicionarFalta) await redisService.adicionarFalta(item);
      } else if (redisService?.removerFalta) {
        await redisService.removerFalta(item);
      }

      const faltas = redisService?.listarFaltas
        ? (await redisService.listarFaltas().catch(() => [])) || []
        : [];
      return res.json({ ok: true, item, emFalta: novoEstado, faltas });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  router.post('/rupturas/limpar', async (req, res) => {
    try {
      const faltasAtuais = redisService?.listarFaltas
        ? (await redisService.listarFaltas().catch(() => [])) || []
        : [];
      if (redisService?.removerFalta) {
        for (const f of faltasAtuais) {
          await redisService.removerFalta(f);
        }
      }
      return res.json({ ok: true, faltas: [] });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  router.get('/comandas', async (req, res) => {
    try {
      if (!db?.pool || typeof db.pool.query !== 'function') {
        return res.status(503).json({ error: 'Banco PostgreSQL indisponível.' });
      }
      const limite = Math.min(Math.max(parseInt(req.query?.limit || '20', 10) || 20, 1), 40);
      const r = await db.pool.query(
        `SELECT id, pedido_id, cliente_nome, cliente_telefone, tipo_comanda, status, erro_mensagem, criado_em, impresso_em, dados_formatados_escpos
         FROM public.fila_impressao
         ORDER BY criado_em DESC
         LIMIT $1;`,
        [limite]
      );
      const itens = (r.rows || []).map((row) => {
        const { dados_formatados_escpos: escpos, ...resto } = row;
        return {
          ...resto,
          texto_comanda: decodificarEscPosParaTexto(escpos),
        };
      });
      return res.json({ ok: true, total: itens.length, itens });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  router.post('/comandas/:id/reimprimir', async (req, res) => {
    try {
      if (!db?.pool || typeof db.pool.query !== 'function') {
        return res.status(503).json({ error: 'Banco PostgreSQL indisponível.' });
      }
      const { id } = req.params;
      const origRes = await db.pool.query(
        `SELECT id, pedido_id, cliente_telefone, cliente_nome, tipo_comanda, dados_formatados_escpos
         FROM public.fila_impressao
         WHERE id = $1
         LIMIT 1;`,
        [id]
      );
      const orig = origRes?.rows?.[0];
      if (!orig) {
        return res.status(404).json({ error: 'Comanda não encontrada.' });
      }
      const novoPedidoId = `${String(orig.pedido_id || 'CMD').replace(/-2VIA$/i, '').slice(0, 40)}-2VIA`;
      const ins = await db.pool.query(
        `INSERT INTO public.fila_impressao (
           pedido_id, cliente_telefone, cliente_nome, tipo_comanda,
           dados_formatados_escpos, status, criado_em, atualizado_em
         ) VALUES ($1, $2, $3, $4, $5, 'PENDENTE', NOW(), NOW())
         RETURNING id, pedido_id, cliente_nome, tipo_comanda, status, criado_em;`,
        [
          novoPedidoId,
          orig.cliente_telefone,
          orig.cliente_nome,
          orig.tipo_comanda || 'ACOUGUE',
          orig.dados_formatados_escpos,
        ]
      );
      return res.json({ ok: true, job: ins.rows[0] });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  router.post('/fechamento', async (req, res) => {
    try {
      if (typeof executarFechamentoExpediente !== 'function') {
        return res.status(503).json({ error: 'Serviço de fechamento indisponível.' });
      }
      const resumo = await executarFechamentoExpediente({
        enviarWhatsapp: Boolean(req.body?.enviarWhatsapp),
        enfileirarFita: req.body?.enfileirarFita !== false,
        destinoWhatsapp: req.body?.destinoWhatsapp || '5522999766763',
      });
      return res.json({ ok: true, resumo });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  router.get('/contatos/export.vcf', async (req, res) => {
    try {
      if (!db?.pool || typeof db.pool.query !== 'function') {
        return res.status(503).json({ error: 'Banco PostgreSQL indisponível.' });
      }
      const diasRaw = parseInt(req.query?.dias || '0', 10);
      const dias = Number.isFinite(diasRaw) && diasRaw > 0 ? Math.min(diasRaw, 3650) : 0;

      const sql = dias > 0
        ? `SELECT telefone, nome, ultima_compra
           FROM public.clientes
           WHERE COALESCE(opt_out, false) = false
             AND telefone ~ '^55[0-9]{10,11}$'
             AND COALESCE(ultima_compra, criado_em) >= NOW() - ($1::int || ' days')::interval
           ORDER BY ultima_compra DESC NULLS LAST, criado_em DESC;`
        : `SELECT telefone, nome, ultima_compra
           FROM public.clientes
           WHERE COALESCE(opt_out, false) = false
             AND telefone ~ '^55[0-9]{10,11}$'
           ORDER BY ultima_compra DESC NULLS LAST, criado_em DESC;`;

      const r = dias > 0 ? await db.pool.query(sql, [dias]) : await db.pool.query(sql);
      const elegiveis = (r?.rows || []).filter((row) => {
        if (typeof disparoHumanizadoService?.isContatoBloqueadoCampanha === 'function') {
          return !disparoHumanizadoService.isContatoBloqueadoCampanha(row.telefone);
        }
        return true;
      });

      const vcard = gerarVCardContatos(elegiveis);
      const dataHoje = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
      res.setHeader('Content-Type', 'text/vcard; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="Contatos_CoisasDaRoca_${dataHoje}.vcf"`);
      return res.status(200).send(vcard);
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  router.get('/campanha/templates', (req, res) => {
    const lista = campanhasCatalogo && typeof campanhasCatalogo.listarCampanhasDisponiveis === 'function'
      ? campanhasCatalogo.listarCampanhasDisponiveis()
      : [];
    return res.json({
      ok: true,
      templates: [TEMPLATE_ENCARTE_PADRAO, ...lista],
    });
  });

  router.post('/campanha/testar', async (req, res) => {
    try {
      const textoBruto = String(req.body?.texto || '').trim();
      const imagens = (Array.isArray(req.body?.imagensBase64) ? req.body.imagensBase64 : [])
        .map((x) => String(x || '').trim())
        .filter(Boolean)
        .slice(0, 15);
      if (!textoBruto && imagens.length === 0) {
        return res.status(400).json({ error: 'Informe um texto ou selecione ao menos 1 imagem.' });
      }

      const destinoLimpo = String(req.body?.destinoTeste || '5522999766763').replace(/\D/g, '') || '5522999766763';
      const nomeTeste = String(req.body?.nomeTeste || 'Diogo').trim() || 'Diogo';
      const mensagemFinal = typeof disparoHumanizadoService?.formatarMensagemParaCliente === 'function'
        ? disparoHumanizadoService.formatarMensagemParaCliente(
            textoBruto || 'Olá, {nome}! Prévia do encarte do Coisas da Roça.',
            nomeTeste
          )
        : textoBruto.replace(/\{nome\}/gi, nomeTeste);

      if (imagens.length > 0 && typeof whatsappAdapter?.enviarImagemUniversal === 'function') {
        for (let i = 0; i < imagens.length; i++) {
          const legenda = i === 0 ? mensagemFinal : '';
          await whatsappAdapter.enviarImagemUniversal(destinoLimpo, imagens[i], legenda);
        }
      } else if (typeof whatsappAdapter?.enviarTextoUniversal === 'function') {
        await whatsappAdapter.enviarTextoUniversal(destinoLimpo, mensagemFinal);
      } else {
        return res.status(503).json({ error: 'Adaptador WhatsApp indisponível.' });
      }

      return res.json({
        ok: true,
        destino: destinoLimpo,
        imagensEnviadas: imagens.length,
        mensagem: `Prévia enviada para ${destinoLimpo}`,
      });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  router.post('/campanha/programar', async (req, res) => {
    try {
      const titulo = String(req.body?.titulo || 'Oferta / Encarte App').trim();
      const texto = String(req.body?.texto || '').trim();
      const tipoCoorte = String(req.body?.tipoCoorte || 'OFERTA_RELAMPAGO_CHEFE').trim() || 'OFERTA_RELAMPAGO_CHEFE';
      const imagens = (Array.isArray(req.body?.imagensBase64) ? req.body.imagensBase64 : [])
        .map((x) => String(x || '').trim())
        .filter(Boolean)
        .slice(0, 15);
      const publicarStatus = Boolean(req.body?.publicarStatus);

      if (!texto && imagens.length === 0) {
        return res.status(400).json({ error: 'Informe a legenda ou selecione ao menos 1 imagem.' });
      }

      const janelaAbertaAgora = Boolean(disparoHumanizadoService?.isJanelaComercialPermitida?.());
      let iniciarEmMs = Date.now() + 60 * 1000;
      let proximaJanelaLabel = 'Em ~1 minuto (janela aberta)';
      if (!janelaAbertaAgora && typeof disparoHumanizadoService?.calcularProximaJanelaComercialBRT === 'function') {
        const prox = disparoHumanizadoService.calcularProximaJanelaComercialBRT();
        iniciarEmMs = Number(prox?.timestampMs || iniciarEmMs);
        proximaJanelaLabel = prox?.label || 'Próxima janela comercial';
      }

      if (typeof redisService?.definirAbortarCampanha === 'function') {
        await redisService.definirAbortarCampanha(false).catch(() => {});
      }

      const loteDiarioMax = Math.min(Math.max(Number(req.body?.loteDiarioMax) || 250, 10), 350);
      const metaTotal = Math.max(0, Number(req.body?.metaTotal) || 0);

      const campanha = {
        id: `APP-${Date.now()}`,
        status: 'AGENDADA',
        tipoCoorte,
        titulo,
        texto,
        imagemBase64: imagens[0] || null,
        imagensBase64: imagens,
        loteDiarioMax,
        metaTotal,
        enviadosAcumulados: 0,
        iniciarEmMs,
        destinoNotificacao: '5522999766763',
        contatosSincronizados: false,
        criadoEm: new Date().toISOString(),
        origem: 'APP_GESTOR',
      };

      if (typeof redisService?.salvarCampanhaProgramada !== 'function') {
        return res.status(503).json({ error: 'Redis indisponível para agendar campanha.' });
      }
      await redisService.salvarCampanhaProgramada(campanha);

      let statusPublicado = false;
      if (publicarStatus && typeof whatsappAdapter?.publicarStatusWhatsApp === 'function') {
        try {
          const rSt = await whatsappAdapter.publicarStatusWhatsApp({
            texto: texto.replace(/\{nome\}/gi, 'amigo(a)'),
            base64OuUrlImagem: imagens[0] || null,
          });
          statusPublicado = Boolean(rSt?.ok);
        } catch (_) {
          statusPublicado = false;
        }
      }

      return res.json({
        ok: true,
        campanha: resumirCampanhaSegura(campanha),
        proximaJanelaLabel,
        statusPublicado,
      });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  router.post('/campanha/revisar-antiban', async (req, res) => {
    try {
      const mensagem = String(req.body?.mensagem || '').trim();
      const tema = String(req.body?.tema || '').trim();
      const tom = String(req.body?.tom || 'amigavel').trim();
      const resultado = revisarMensagemAntiBan(mensagem, tema, tom);
      return res.json(resultado);
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  router.post('/campanha/parar', async (req, res) => {
    try {
      if (typeof redisService?.definirAbortarCampanha === 'function') {
        await redisService.definirAbortarCampanha(true).catch(() => {});
      }
      if (typeof redisService?.obterCampanhaProgramada === 'function' && typeof redisService?.salvarCampanhaProgramada === 'function') {
        const atual = await redisService.obterCampanhaProgramada().catch(() => null);
        if (atual && typeof atual === 'object') {
          atual.status = 'CANCELADA';
          atual.canceladaEm = new Date().toISOString();
          await redisService.salvarCampanhaProgramada(atual);
        }
      }
      return res.json({ ok: true, mensagem: 'Disparo pausado e cancelado com sucesso.' });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  return router;
}

module.exports = {
  criarRotasGestorWhatsapp,
  gerarVCardContatos,
  CORTES_RAPIDOS_PADRAO,
  autenticarGestorOpcional,
  decodificarEscPosParaTexto,
  revisarMensagemAntiBan,
};
