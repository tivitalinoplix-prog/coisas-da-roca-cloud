/**
 * ADAPTADOR UNIVERSAL DE WHATSAPP GATEWAY (W-API PRO / EVOLUTION) - COISAS DA ROÇA
 * IMPORTANTE: Nenhuma função ou parâmetro de rejeição de chamadas (rejectCalls) é utilizado.
 * Chamadas telefônicas no chip físico da loja tocam normalmente.
 */

const GATEWAY_TYPE = (process.env.WHATSAPP_GATEWAY_TYPE || 'WAPI').toUpperCase();
const WAPI_BASE_URL = (process.env.WAPI_BASE_URL || 'https://api.w-api.app/v1').replace(/\/$/, '');
const WAPI_INSTANCE_ID = process.env.WAPI_INSTANCE_ID || '';
const WAPI_TOKEN = process.env.WAPI_TOKEN || '';

const EVOLUTION_URL = (process.env.EVOLUTION_API_URL || 'http://localhost:8080').replace(/\/$/, '');
const EVOLUTION_KEY = process.env.EVOLUTION_API_KEY || '';
const EVOLUTION_INSTANCE = process.env.EVOLUTION_INSTANCE_NAME || 'coisasdaroca_balcao';

const LOJA_PADRAO_LOCALIZACAO = {
  latitude: -22.3789,
  longitude: -41.7832,
  name: 'Açougue e Mercearia Coisas da Roça',
  address: 'Rua Ferreira Viana, 136 - Centro, Macaé/RJ',
};

function normalizarJid(jidOrPhone) {
  if (!jidOrPhone) return '';
  const str = String(jidOrPhone).trim();
  if (/^lid:/i.test(str)) {
    const lidDigits = str.replace(/^lid:/i, '').split('@')[0].replace(/[^0-9]/g, '');
    return lidDigits ? `${lidDigits}@lid` : str;
  }
  if (/@lid/i.test(str) || /@s\.whatsapp\.net/i.test(str) || /@g\.us/i.test(str)) {
    return str;
  }
  const apenasNumeros = str.replace(/[^0-9]/g, '');
  if (!apenasNumeros) return str;
  return `${apenasNumeros}@s.whatsapp.net`;
}

function formatarDestinoGateway(target) {
  const raw = String(target || '').trim();
  if (!raw) return '';
  if (/@lid/i.test(raw) || /^lid:/i.test(raw)) {
    const lidDigits = raw.replace(/^lid:/i, '').split('@')[0].replace(/[^0-9]/g, '');
    return lidDigits ? `${lidDigits}@lid` : raw;
  }
  return raw.replace(/@s\.whatsapp\.net|@c\.us/gi, '').replace(/[^0-9]/g, '');
}

function extrairChaveSessao(target) {
  const raw = String(target || '').trim();
  if (!raw) return '';
  if (/@lid/i.test(raw) || /^lid:/i.test(raw)) {
    const lidDigits = raw.replace(/^lid:/i, '').split('@')[0].replace(/[^0-9]/g, '');
    return lidDigits ? `lid:${lidDigits}` : '';
  }
  return raw.replace(/@s\.whatsapp\.net|@c\.us/gi, '').replace(/[^0-9]/g, '');
}

async function lerRespostaGatewaySegura(res, contexto) {
  const rawText = await res.text();
  let parsed = null;
  try {
    parsed = rawText ? JSON.parse(rawText) : {};
  } catch {
    parsed = { raw: rawText };
  }

  if (!res.ok) {
    throw new Error(`[${contexto}] HTTP ${res.status}: ${rawText.slice(0, 200)}`);
  }
  return parsed;
}

/**
 * Envia indicador de presença ('composing' ou 'recording') com timeout de 4s.
 * Falhas nunca travam o fluxo principal.
 */
async function enviarPresencaUniversal(to, presence = 'composing') {
  const destino = formatarDestinoGateway(to);
  if (!destino || GATEWAY_TYPE !== 'WAPI' || !WAPI_INSTANCE_ID || !WAPI_TOKEN) return false;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4000);

  try {
    const url = `${WAPI_BASE_URL}/chat/send-presence?instanceId=${WAPI_INSTANCE_ID}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${WAPI_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        phone: destino,
        presence: presence === 'recording' ? 'recording' : 'composing',
        delay: 3000,
      }),
      signal: controller.signal,
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Envia reação com emoji (ex: 📝, ✅, 👍) para uma mensagem específica.
 */
async function enviarReacaoUniversal(telefone, messageId, emoji = '✅') {
  const destino = formatarDestinoGateway(telefone);
  if (!destino || !messageId || GATEWAY_TYPE !== 'WAPI' || !WAPI_INSTANCE_ID || !WAPI_TOKEN) return false;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4000);

  try {
    const url = `${WAPI_BASE_URL}/message/send-reaction?instanceId=${WAPI_INSTANCE_ID}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${WAPI_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        phone: destino,
        messageId: String(messageId),
        reaction: emoji,
      }),
      signal: controller.signal,
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Marca mensagem recebida como lida (tique azul humanizado).
 */
async function marcarMensagemComoLida(to, messageId) {
  const destino = formatarDestinoGateway(to);
  if (!destino || !messageId || GATEWAY_TYPE !== 'WAPI' || !WAPI_INSTANCE_ID || !WAPI_TOKEN) {
    return false;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4000);

  try {
    const url = `${WAPI_BASE_URL}/chat/mark-message-as-read?instanceId=${WAPI_INSTANCE_ID}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${WAPI_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ phone: destino, messageId }),
      signal: controller.signal,
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Consulta nome/perfil do contato na W-API quando o pushName vier ausente.
 */
async function obterDadosContato(to) {
  const destino = formatarDestinoGateway(to);
  if (!destino || destino.includes('@lid') || GATEWAY_TYPE !== 'WAPI' || !WAPI_INSTANCE_ID || !WAPI_TOKEN) {
    return null;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4000);

  try {
    const url = `${WAPI_BASE_URL}/contact/fetch-contact?instanceId=${WAPI_INSTANCE_ID}&phone=${encodeURIComponent(destino)}`;
    const res = await fetch(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${WAPI_TOKEN}` },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

async function enviarTextoUniversal(telefone, texto) {
  const destino = formatarDestinoGateway(telefone);
  if (!destino || !texto) return null;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);

  try {
    if (GATEWAY_TYPE === 'WAPI') {
      if (!WAPI_INSTANCE_ID || !WAPI_TOKEN) {
        throw new Error('Credenciais WAPI_INSTANCE_ID / WAPI_TOKEN não configuradas.');
      }
      const url = `${WAPI_BASE_URL}/message/send-text?instanceId=${WAPI_INSTANCE_ID}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${WAPI_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ phone: destino, message: texto, delayMessage: 0 }),
        signal: controller.signal,
      });
      return await lerRespostaGatewaySegura(res, 'WAPI send-text');
    }

    if (GATEWAY_TYPE === 'EVOLUTION') {
      const url = `${EVOLUTION_URL}/message/sendText/${EVOLUTION_INSTANCE}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', apikey: EVOLUTION_KEY },
        body: JSON.stringify({ number: destino, text: texto, delay: 0 }),
        signal: controller.signal,
      });
      return await lerRespostaGatewaySegura(res, 'EVOLUTION sendText');
    }

    throw new Error(`Gateway não suportado: ${GATEWAY_TYPE}`);
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Envia imagem (base64 ou URL) com fallback automático para texto caso a imagem falhe.
 */
async function enviarImagemUniversal(telefone, base64OuUrl, caption = '', opcoes = {}) {
  const destino = formatarDestinoGateway(telefone);
  if (!destino) return null;
  if (!base64OuUrl) {
    return caption ? enviarTextoUniversal(telefone, caption) : null;
  }

  if (GATEWAY_TYPE === 'WAPI' && WAPI_INSTANCE_ID && WAPI_TOKEN) {
    const rawImg = String(base64OuUrl).trim();
    const candidatosSet = new Set();
    if (/^https?:\/\//i.test(rawImg)) {
      candidatosSet.add(rawImg);
    } else {
      const semPrefixo = rawImg.replace(/^data:image\/[a-z0-9+.-]+;base64,/i, '');
      const comPrefixoDataUri = /^data:image\//i.test(rawImg) ? rawImg : `data:image/jpeg;base64,${semPrefixo}`;
      candidatosSet.add(rawImg);
      candidatosSet.add(comPrefixoDataUri);
      candidatosSet.add(semPrefixo);
    }
    if (opcoes && typeof opcoes === 'object' && opcoes.fallbackUrl) {
      candidatosSet.add(String(opcoes.fallbackUrl).trim());
    }
    const candidatos = Array.from(candidatosSet).filter(Boolean);

    for (const imgPayload of candidatos) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10000);
      try {
        const url = `${WAPI_BASE_URL}/message/send-image?instanceId=${WAPI_INSTANCE_ID}`;
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${WAPI_TOKEN}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ phone: destino, image: imgPayload, imageUrl: imgPayload, url: imgPayload, caption }),
          signal: controller.signal,
        });
        clearTimeout(timeout);
        if (res.ok) {
          return await lerRespostaGatewaySegura(res, 'WAPI send-image');
        }
      } catch (err) {
        clearTimeout(timeout);
        console.warn('[WAPI Imagem] Tentativa falhou:', err.message);
      }
    }
  }

  if (caption) {
    return enviarTextoUniversal(telefone, caption);
  }
  return null;
}

/**
 * Envia vídeo (URL ou base64 MP4) via W-API (/message/send-video) ou Evolution,
 * com timeout de 30s para vídeos de ~6-15MB e fallback gracioso para texto somente se falhar completamente.
 */
async function enviarVideoUniversal(telefone, videoBase64OuUrl, caption = '', opcoes = {}) {
  const destino = formatarDestinoGateway(telefone);
  if (!destino) return null;

  let videoEntrada = videoBase64OuUrl ? String(videoBase64OuUrl).trim() : '';
  const videoObj = opcoes && typeof opcoes === 'object' ? opcoes.videoObj : null;
  const mimetype = String(opcoes?.mimetype || videoObj?.mimetype || 'video/mp4').trim();
  const timeoutMs = Math.max(10000, Number(opcoes?.timeoutMs) || 30000);

  if (!videoEntrada && videoObj && GATEWAY_TYPE === 'WAPI') {
    const linkInfo = await baixarLinkMidiaWAPI(videoObj, 'video');
    videoEntrada = linkInfo?.fileLink || linkInfo?.base64 || '';
  }

  if (!videoEntrada) {
    return caption && !opcoes?.semFallbackTexto ? enviarTextoUniversal(telefone, caption) : null;
  }

  if (GATEWAY_TYPE === 'WAPI' && WAPI_INSTANCE_ID && WAPI_TOKEN) {
    const montarCandidatosVideo = (rawVal) => {
      const set = new Set();
      const limpo = String(rawVal || '').trim();
      if (!limpo) return [];
      if (/^https?:\/\//i.test(limpo)) {
        set.add(limpo);
      } else {
        const semPrefixo = limpo.replace(/^data:video\/[a-z0-9+.-]+;base64,/i, '');
        const comPrefixoDataUri = /^data:video\//i.test(limpo) ? limpo : `data:${mimetype};base64,${semPrefixo}`;
        set.add(comPrefixoDataUri);
        set.add(limpo);
        set.add(semPrefixo);
      }
      return Array.from(set).filter(Boolean);
    };

    const candidatosSet = new Set(montarCandidatosVideo(videoEntrada));
    if (opcoes && typeof opcoes === 'object' && opcoes.fallbackUrl) {
      candidatosSet.add(String(opcoes.fallbackUrl).trim());
    }

    const tentarEnvioWapiVideo = async (videoPayload) => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const url = `${WAPI_BASE_URL}/message/send-video?instanceId=${WAPI_INSTANCE_ID}`;
        const bodyObj = {
          phone: destino,
          video: videoPayload,
          caption: caption || '',
        };
        if (opcoes?.messageId) bodyObj.messageId = String(opcoes.messageId);
        if (typeof opcoes?.delayMessage === 'number') bodyObj.delayMessage = opcoes.delayMessage;

        const res = await fetch(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${WAPI_TOKEN}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(bodyObj),
          signal: controller.signal,
        });
        clearTimeout(timeout);
        if (res.ok) {
          return await lerRespostaGatewaySegura(res, 'WAPI send-video');
        }
        const errBody = await res.text().catch(() => '');
        console.warn(`[WAPI Vídeo] HTTP ${res.status}:`, errBody.slice(0, 200));
        return null;
      } catch (err) {
        clearTimeout(timeout);
        console.warn('[WAPI Vídeo] Tentativa falhou:', err.message);
        return null;
      }
    };

    for (const videoPayload of Array.from(candidatosSet).filter(Boolean)) {
      const enviado = await tentarEnvioWapiVideo(videoPayload);
      if (enviado) return enviado;
    }

    // Se o link temporário expirou e temos videoObj, tenta re-obter fileLink uma vez
    if (videoObj) {
      const refreshed = await baixarLinkMidiaWAPI(videoObj, 'video', { forcarRefresh: true });
      if (refreshed?.fileLink && !candidatosSet.has(refreshed.fileLink)) {
        const enviadoRefresh = await tentarEnvioWapiVideo(refreshed.fileLink);
        if (enviadoRefresh) return enviadoRefresh;
      }
    }
  } else if (GATEWAY_TYPE === 'EVOLUTION') {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const url = `${EVOLUTION_URL}/message/sendMedia/${EVOLUTION_INSTANCE}`;
      const mediaVal = /^https?:\/\//i.test(videoEntrada)
        ? videoEntrada
        : videoEntrada.replace(/^data:video\/[a-z0-9+.-]+;base64,/i, '');
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', apikey: EVOLUTION_KEY },
        body: JSON.stringify({
          number: destino,
          mediatype: 'video',
          mimetype,
          caption: caption || '',
          media: mediaVal,
          fileName: opcoes?.fileName || 'video.mp4',
        }),
        signal: controller.signal,
      });
      clearTimeout(timeout);
      if (res.ok) {
        return await lerRespostaGatewaySegura(res, 'EVOLUTION sendMedia (video)');
      }
    } catch (err) {
      clearTimeout(timeout);
      console.warn('[EVOLUTION Vídeo] Tentativa falhou:', err.message);
    }
  }

  if (caption && !opcoes?.semFallbackTexto) {
    return enviarTextoUniversal(telefone, caption);
  }
  return null;
}

/**
 * Envia pino de localização da loja no WhatsApp com fallback automático para link do Google Maps.
 */
async function enviarLocalizacaoUniversal(to, loc = {}) {
  const destino = formatarDestinoGateway(to);
  if (!destino) return null;

  const latitude = loc.latitude ?? LOJA_PADRAO_LOCALIZACAO.latitude;
  const longitude = loc.longitude ?? LOJA_PADRAO_LOCALIZACAO.longitude;
  const name = loc.name || LOJA_PADRAO_LOCALIZACAO.name;
  const address = loc.address || LOJA_PADRAO_LOCALIZACAO.address;

  if (GATEWAY_TYPE === 'WAPI' && WAPI_INSTANCE_ID && WAPI_TOKEN) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
      const url = `${WAPI_BASE_URL}/message/send-location?instanceId=${WAPI_INSTANCE_ID}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${WAPI_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          phone: destino,
          latitude,
          longitude,
          name,
          address,
        }),
        signal: controller.signal,
      });
      if (res.ok) {
        return await lerRespostaGatewaySegura(res, 'WAPI send-location');
      }
    } catch (err) {
      console.warn('[WAPI Location] Fallback para link de localização:', err.message);
    } finally {
      clearTimeout(timeout);
    }
  }

  const mapsLink = `https://www.google.com/maps/search/?api=1&query=${latitude},${longitude}`;
  return enviarTextoUniversal(
    to,
    `📍 *${name}*\n${address}\nMapa: ${mapsLink}`
  );
}

/**
 * Envia botões interativos com fallback gracioso para opções numéricas.
 */
async function enviarBotoesUniversal(telefone, texto, botoes = [], rodape = 'Coisas da Roça • Macaé/RJ') {
  const destino = formatarDestinoGateway(telefone);
  if (!destino || !texto) return null;
  if (!Array.isArray(botoes) || botoes.length === 0) {
    return enviarTextoUniversal(telefone, texto);
  }

  if (GATEWAY_TYPE === 'WAPI' && WAPI_INSTANCE_ID && WAPI_TOKEN) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
      const url = `${WAPI_BASE_URL}/message/send-button?instanceId=${WAPI_INSTANCE_ID}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${WAPI_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          phone: destino,
          message: texto,
          footer: rodape,
          buttons: botoes.slice(0, 3).map((b, idx) => ({
            id: b.id || `btn_${idx + 1}`,
            text: b.label || b.texto || b.text || `Opção ${idx + 1}`,
          })),
        }),
        signal: controller.signal,
      });
      if (res.ok) {
        return await lerRespostaGatewaySegura(res, 'WAPI send-button');
      }
    } catch (err) {
      console.warn('[WAPI Botões] Falha no envio de botões, usando fallback texto:', err.message);
    } finally {
      clearTimeout(timeout);
    }
  }

  const opcoesTexto = botoes
    .slice(0, 3)
    .map((b, idx) => `*${idx + 1}* - ${b.label || b.texto || b.text}`)
    .join('\n');
  return enviarTextoUniversal(telefone, `${texto}\n\n${opcoesTexto}`);
}

/**
 * Envia cobrança Pix com chave da loja e suporte nativo W-API PRO.
 */
async function enviarPixUniversal(telefone, valor, chavePix = '22998586180', nomeRecebedor = 'Coisas da Roça', textoResumo = '') {
  const destino = formatarDestinoGateway(telefone);
  if (!destino) return null;

  if (GATEWAY_TYPE === 'WAPI' && WAPI_INSTANCE_ID && WAPI_TOKEN && valor > 0) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
      const url = `${WAPI_BASE_URL}/message/send-pix?instanceId=${WAPI_INSTANCE_ID}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${WAPI_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          phone: destino,
          key: chavePix,
          name: nomeRecebedor,
          amount: Number(valor).toFixed(2),
        }),
        signal: controller.signal,
      });
      if (res.ok) {
        return await lerRespostaGatewaySegura(res, 'WAPI send-pix');
      }
    } catch (err) {
      console.warn('[WAPI Pix] Falha no envio nativo de Pix:', err.message);
    } finally {
      clearTimeout(timeout);
    }
  }

  const msgPix = `${textoResumo ? textoResumo + '\n\n' : ''}🔑 *Chave Pix (Telefone):* \`${chavePix}\`\n👤 *Favorecido:* ${nomeRecebedor}${valor > 0 ? `\n💰 *Valor:* R$ ${Number(valor).toFixed(2).replace('.', ',')}` : ''}`;
  return enviarTextoUniversal(telefone, msgPix);
}

/**
 * Envia menu em lista (List Message) com fallback para lista de marcadores bullet (•).
 */
async function enviarListaUniversal(to, { title = '', description = '', buttonText = 'Ver opções', sections = [] } = {}) {
  const destino = formatarDestinoGateway(to);
  if (!destino) return null;

  if (GATEWAY_TYPE === 'WAPI' && WAPI_INSTANCE_ID && WAPI_TOKEN && Array.isArray(sections) && sections.length > 0) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
      const url = `${WAPI_BASE_URL}/message/send-list?instanceId=${WAPI_INSTANCE_ID}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${WAPI_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          phone: destino,
          title,
          description,
          buttonText,
          sections,
        }),
        signal: controller.signal,
      });
      if (res.ok) {
        return await lerRespostaGatewaySegura(res, 'WAPI send-list');
      }
    } catch (err) {
      console.warn('[WAPI Lista] Aplicando fallback bullet list:', err.message);
    } finally {
      clearTimeout(timeout);
    }
  }

  const linhas = [];
  if (title) linhas.push(`*${title}*`);
  if (description) linhas.push(description);

  for (const sec of sections || []) {
    if (sec.title) linhas.push(`\n*${sec.title}*`);
    for (const row of sec.rows || []) {
      const desc = row.description ? ` — ${row.description}` : '';
      linhas.push(`• *${row.title}*${desc}`);
    }
  }

  return enviarTextoUniversal(to, linhas.join('\n').trim());
}

function obterMimetypePadraoMidia(tipo = 'audio') {
  if (tipo === 'audio') return 'audio/ogg; codecs=opus';
  if (tipo === 'sticker') return 'image/webp';
  if (tipo === 'video') return 'video/mp4';
  return 'image/jpeg';
}

/**
 * Resolve o link temporário (fileLink) de uma mídia na W-API (/message/download-media).
 * Para vídeos (~6-15MB), evita carregar o binário inteiro em base64 a menos que `opcoes.incluirBase64 === true`.
 */
async function baixarLinkMidiaWAPI(mediaObj, tipo = 'video', opcoes = {}) {
  if (!mediaObj || typeof mediaObj !== 'object') return null;

  const mimetype = String(mediaObj.mimetype || obterMimetypePadraoMidia(tipo)).trim();
  const linkDireto = mediaObj.fileLink && /^https?:\/\//i.test(String(mediaObj.fileLink))
    ? String(mediaObj.fileLink).trim()
    : null;

  if (linkDireto && !opcoes?.forcarRefresh && !opcoes?.incluirBase64) {
    return {
      fileLink: linkDireto,
      base64: mediaObj.base64 || null,
      mimetype,
    };
  }

  if (!mediaObj.mediaKey || !WAPI_INSTANCE_ID || !WAPI_TOKEN) {
    if (linkDireto) {
      return { fileLink: linkDireto, base64: mediaObj.base64 || null, mimetype };
    }
    return null;
  }

  const tiposTentativa = tipo === 'sticker' ? ['sticker', 'image'] : [tipo];
  const timeoutDownloadLinkMs = tipo === 'video' ? 20000 : 10000;
  const timeoutBinarioMs = tipo === 'video' ? 30000 : 15000;

  for (const tipoAtual of tiposTentativa) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutDownloadLinkMs);
    try {
      const url = `${WAPI_BASE_URL}/message/download-media?instanceId=${WAPI_INSTANCE_ID}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${WAPI_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          mediaKey: mediaObj.mediaKey,
          directPath: mediaObj.directPath,
          url: mediaObj.URL || mediaObj.url,
          mimetype,
          type: tipoAtual,
        }),
        signal: controller.signal,
      });

      clearTimeout(timeout);
      if (!res.ok) continue;
      const data = await res.json();
      if (!data?.fileLink) continue;

      const fileLink = String(data.fileLink).trim();
      let base64 = mediaObj.base64 || null;

      if (opcoes?.incluirBase64 && !base64) {
        const binController = new AbortController();
        const binTimeout = setTimeout(() => binController.abort(), timeoutBinarioMs);
        try {
          const mediaRes = await fetch(fileLink, { signal: binController.signal });
          if (mediaRes.ok) {
            const arrayBuffer = await mediaRes.arrayBuffer();
            base64 = Buffer.from(arrayBuffer).toString('base64');
          }
        } finally {
          clearTimeout(binTimeout);
        }
      }

      return { fileLink, base64, mimetype };
    } catch (err) {
      clearTimeout(timeout);
      console.warn(`[WAPI Media Link] Falha ao resolver ${tipoAtual}:`, err.message);
    }
  }
  return null;
}

async function baixarMidiaWAPI(mediaObj, tipo = 'audio') {
  if (!mediaObj || !mediaObj.mediaKey || !WAPI_INSTANCE_ID || !WAPI_TOKEN) return null;
  const tiposTentativa = tipo === 'sticker' ? ['sticker', 'image'] : [tipo];
  const timeoutMs = tipo === 'video' ? 30000 : 10000;

  for (const tipoAtual of tiposTentativa) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const url = `${WAPI_BASE_URL}/message/download-media?instanceId=${WAPI_INSTANCE_ID}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${WAPI_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          mediaKey: mediaObj.mediaKey,
          directPath: mediaObj.directPath,
          url: mediaObj.URL || mediaObj.url,
          mimetype: mediaObj.mimetype || obterMimetypePadraoMidia(tipo),
          type: tipoAtual,
        }),
        signal: controller.signal,
      });

      if (!res.ok) continue;
      const data = await res.json();
      if (!data.fileLink) continue;

      const mediaRes = await fetch(data.fileLink, { signal: controller.signal });
      if (!mediaRes.ok) continue;
      const arrayBuffer = await mediaRes.arrayBuffer();
      return Buffer.from(arrayBuffer).toString('base64');
    } catch (err) {
      console.warn(`[WAPI Media] Falha ao baixar ${tipoAtual}:`, err.message);
    } finally {
      clearTimeout(timeout);
    }
  }
  return null;
}

/**
 * Consulta W-API (/contacts/phone-exists) para validar se um número possui WhatsApp e obter seu @lid real.
 */
async function verificarTelefoneWAPI(phoneNumber) {
  const digits = String(phoneNumber || '').replace(/\D/g, '');
  if (digits.length < 10 || GATEWAY_TYPE !== 'WAPI' || !WAPI_INSTANCE_ID || !WAPI_TOKEN) {
    return null;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4500);
  try {
    const url = `${WAPI_BASE_URL}/contacts/phone-exists?instanceId=${encodeURIComponent(WAPI_INSTANCE_ID)}&phoneNumber=${encodeURIComponent(digits)}`;
    const res = await fetch(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${WAPI_TOKEN}` },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (data && data.exists) {
      return {
        exists: true,
        phoneNumber: String(data.phoneNumber || digits).replace(/\D/g, '') || digits,
        lid: data.lid ? String(data.lid).trim() : null,
      };
    }
    return { exists: false, lid: null, phoneNumber: digits };
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Lista página de contatos da agenda WhatsApp na W-API (/contacts/fetch-contacts).
 */
async function listarContatosWAPI(page = 1, perPage = 500) {
  if (GATEWAY_TYPE !== 'WAPI' || !WAPI_INSTANCE_ID || !WAPI_TOKEN) {
    return { contacts: [], totalPages: 0 };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const url = `${WAPI_BASE_URL}/contacts/fetch-contacts?instanceId=${encodeURIComponent(WAPI_INSTANCE_ID)}&page=${page}&perPage=${perPage}`;
    const res = await fetch(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${WAPI_TOKEN}` },
      signal: controller.signal,
    });
    if (!res.ok) return { contacts: [], totalPages: 0 };
    const data = await res.json();
    return {
      contacts: Array.isArray(data?.contacts) ? data.contacts : [],
      totalPages: Number(data?.totalPages || 1),
    };
  } catch {
    return { contacts: [], totalPages: 0 };
  } finally {
    clearTimeout(timeout);
  }
}

function unwrapObjetoMensagemEditada(msgObj = {}, depth = 0) {
  if (!msgObj || typeof msgObj !== 'object' || depth > 5) return null;
  if (msgObj.editedMessage) {
    const interno = msgObj.editedMessage.message || msgObj.editedMessage;
    return unwrapObjetoMensagemEditada(interno, depth + 1) || interno;
  }
  if (msgObj.protocolMessage?.editedMessage) {
    const interno = msgObj.protocolMessage.editedMessage.message || msgObj.protocolMessage.editedMessage;
    return unwrapObjetoMensagemEditada(interno, depth + 1) || interno;
  }
  return msgObj;
}

function extrairEnvelopeEditado(rawMsg = {}, reqBody = {}) {
  const editedInnerDireto =
    rawMsg.editedMessage?.message?.protocolMessage?.editedMessage ||
    rawMsg.editedMessage?.message ||
    rawMsg.protocolMessage?.editedMessage ||
    reqBody.data?.message?.editedMessage?.message?.protocolMessage?.editedMessage ||
    reqBody.data?.message?.editedMessage?.message ||
    reqBody.data?.message?.protocolMessage?.editedMessage ||
    reqBody.data?.update?.message?.editedMessage?.message?.protocolMessage?.editedMessage ||
    reqBody.data?.update?.message?.editedMessage?.message ||
    reqBody.data?.update?.message?.protocolMessage?.editedMessage ||
    reqBody.update?.message?.editedMessage ||
    (typeof reqBody.editedMessage === 'object' ? (reqBody.editedMessage.message || reqBody.editedMessage) : null) ||
    null;

  const prot =
    rawMsg?.protocolMessage ||
    rawMsg?.editedMessage?.message?.protocolMessage ||
    reqBody.data?.message?.protocolMessage ||
    reqBody.data?.message?.editedMessage?.message?.protocolMessage ||
    reqBody.data?.update?.message?.protocolMessage ||
    null;

  const protoEhEdicao = Boolean(prot && (prot.editedMessage || prot.type === 14 || prot.type === 'MESSAGE_EDIT'));
  const isEdited = Boolean(
    editedInnerDireto ||
    protoEhEdicao ||
    reqBody.isEdited === true ||
    reqBody.event === 'webhookEdited' ||
    reqBody.event === 'message.edited' ||
    (typeof reqBody.editedMessage === 'string' && reqBody.editedMessage.trim())
  );

  const innerMessage = editedInnerDireto
    ? (unwrapObjetoMensagemEditada(editedInnerDireto) || editedInnerDireto)
    : null;

  const editedTargetId =
    prot?.key?.id ||
    rawMsg?.editedMessage?.key?.id ||
    reqBody.editedMessageId ||
    reqBody.originalMessageId ||
    null;

  return { isEdited, innerMessage, editedTargetId };
}

function extrairTextoDePayload(msgContent = {}, reqBody = {}, imageObj = null, depth = 0, videoObj = null) {
  if (depth <= 5) {
    const nested =
      msgContent?.editedMessage?.message?.protocolMessage?.editedMessage ||
      msgContent?.editedMessage?.message ||
      msgContent?.editedMessage ||
      msgContent?.protocolMessage?.editedMessage ||
      null;
    if (nested) {
      if (typeof nested === 'string' && nested.trim()) return nested.trim();
      const txtNested = extrairTextoDePayload(
        nested,
        {},
        nested?.imageMessage || imageObj,
        depth + 1,
        nested?.videoMessage || videoObj
      );
      if (txtNested) return txtNested;
    }
    if (depth === 0 && reqBody?.editedMessage) {
      if (typeof reqBody.editedMessage === 'string' && reqBody.editedMessage.trim()) {
        return reqBody.editedMessage.trim();
      }
      if (typeof reqBody.editedMessage === 'object') {
        const inner = reqBody.editedMessage.message || reqBody.editedMessage;
        const txtBodyEdit = extrairTextoDePayload(
          inner,
          {},
          inner?.imageMessage || imageObj,
          depth + 1,
          inner?.videoMessage || videoObj
        );
        if (txtBodyEdit) return txtBodyEdit;
      }
    }
    if (depth === 0 && reqBody?.data?.update?.message) {
      const txtUpd = extrairTextoDePayload(
        reqBody.data.update.message,
        {},
        reqBody.data.update.message?.imageMessage || imageObj,
        depth + 1,
        reqBody.data.update.message?.videoMessage || videoObj
      );
      if (txtUpd) return txtUpd;
    }
  }

  return (
    msgContent.extendedTextMessage?.text ||
    msgContent.conversation ||
    msgContent.text?.message ||
    (typeof msgContent.text === 'string' ? msgContent.text : '') ||
    msgContent.buttonsResponseMessage?.selectedDisplayText ||
    msgContent.buttonsResponseMessage?.selectedButtonId ||
    msgContent.templateButtonReplyMessage?.selectedDisplayText ||
    msgContent.templateButtonReplyMessage?.selectedId ||
    msgContent.listResponseMessage?.title ||
    msgContent.listResponseMessage?.singleSelectReply?.selectedRowId ||
    imageObj?.caption ||
    videoObj?.caption ||
    msgContent.videoMessage?.caption ||
    msgContent.message?.videoMessage?.caption ||
    reqBody.editedText ||
    reqBody.newText ||
    reqBody.body ||
    reqBody.text ||
    (typeof reqBody.message === 'string' ? reqBody.message : '') ||
    ''
  ).trim();
}

function extrairSelecaoInterativa(msgContent = {}, reqBody = {}) {
  const flatId =
    reqBody?.selectedButtonId ||
    reqBody?.buttonId ||
    reqBody?.selectedRowId ||
    reqBody?.rowId ||
    reqBody?.button?.id ||
    reqBody?.listResponse?.rowId ||
    reqBody?.listResponse?.id ||
    reqBody?.response?.selectedButtonId ||
    reqBody?.response?.selectedRowId ||
    null;

  if (flatId) {
    const flatText =
      reqBody?.selectedDisplayText ||
      reqBody?.buttonText ||
      reqBody?.button?.text ||
      reqBody?.listResponse?.title ||
      reqBody?.response?.title ||
      '';
    return {
      source: (reqBody?.selectedRowId || reqBody?.listResponse) ? 'list' : 'button',
      id: String(flatId).trim(),
      title: String(flatText).trim(),
    };
  }

  const msg = msgContent || {};
  if (msg.buttonsResponseMessage) {
    return {
      source: 'button',
      id: String(msg.buttonsResponseMessage.selectedButtonId || '').trim(),
      title: String(msg.buttonsResponseMessage.selectedDisplayText || '').trim(),
    };
  }
  if (msg.templateButtonReplyMessage) {
    return {
      source: 'button',
      id: String(msg.templateButtonReplyMessage.selectedId || '').trim(),
      title: String(msg.templateButtonReplyMessage.selectedDisplayText || '').trim(),
    };
  }
  if (msg.listResponseMessage) {
    return {
      source: 'list',
      id: String(msg.listResponseMessage.singleSelectReply?.selectedRowId || '').trim(),
      title: String(msg.listResponseMessage.title || '').trim(),
    };
  }
  if (msg.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson) {
    try {
      const parsed = JSON.parse(msg.interactiveResponseMessage.nativeFlowResponseMessage.paramsJson);
      if (parsed && (parsed.id || parsed.selectedId || parsed.rowId)) {
        return {
          source: 'interactive',
          id: String(parsed.id || parsed.selectedId || parsed.rowId).trim(),
          title: String(parsed.title || parsed.text || '').trim(),
        };
      }
    } catch (_) {}
  }

  return null;
}

async function normalizarPayloadWebhook(reqBody) {
  if (!reqBody || typeof reqBody !== 'object') return null;

  if (
    reqBody.status &&
    !reqBody.message &&
    !reqBody.msg &&
    !reqBody.body &&
    !reqBody.text &&
    !reqBody.msgContent &&
    !reqBody.editedMessage &&
    !reqBody.data?.update?.message
  ) {
    return null;
  }

  if (
    reqBody.event === 'webhookReceived' ||
    reqBody.event === 'webhookEdited' ||
    reqBody.event === 'message.edited' ||
    reqBody.instanceId ||
    reqBody.msgContent ||
    reqBody.editedMessage ||
    reqBody.connectedPhone
  ) {
    const rawChatId = String(reqBody.chat?.id || reqBody.remoteJid || reqBody.chatId || '');
    if (
      reqBody.isGroup ||
      reqBody.chat?.isGroup ||
      rawChatId.includes('@g.us') ||
      rawChatId.includes('status@broadcast')
    ) {
      return null;
    }

    if (reqBody.fromApi || reqBody.key?.fromApi || reqBody.data?.fromApi || reqBody.data?.key?.fromApi) {
      return null;
    }

    const fromMe = Boolean(reqBody.fromMe || reqBody.key?.fromMe || reqBody.data?.key?.fromMe);
    const lojaNum = String(reqBody.connectedPhone || '').replace(/[^0-9]/g, '');

    const rawSenderId = String(reqBody.sender?.id || '').trim();
    const candidatosTel = [
      reqBody.sender?.phone,
      !/@lid/i.test(rawSenderId) ? rawSenderId : '',
      reqBody.sender?.pn,
      reqBody.sender?.senderPn,
      reqBody.chat?.phone,
      reqBody.chat?.pn,
      reqBody.senderPhone,
      reqBody.phone,
      reqBody.key?.senderPn,
      reqBody.key?.remoteJidAlt,
      reqBody.data?.key?.senderPn,
      reqBody.data?.key?.remoteJidAlt,
    ];
    let senderPhone = '';
    for (const cand of candidatosTel) {
      const s = String(cand || '').trim();
      if (!s || /@lid|@g\.us|lid:/i.test(s)) continue;
      const dig = s.replace(/@s\.whatsapp\.net|@c\.us/gi, '').replace(/[^0-9]/g, '');
      if (dig.length >= 10 && dig.length <= 13 && (!fromMe || dig !== lojaNum)) {
        senderPhone = dig;
        break;
      }
    }

    const candidatosLid = [
      reqBody.sender?.senderLid,
      reqBody.senderLid,
      reqBody.sender?.lid,
      /@lid/i.test(rawSenderId) ? rawSenderId : '',
      /@lid/i.test(rawChatId) ? rawChatId : '',
    ];
    const senderLid = String(candidatosLid.find((x) => Boolean(x && String(x).trim())) || '').trim();

    let rawTarget = fromMe
      ? (reqBody.chat?.id || reqBody.data?.key?.remoteJid || reqBody.chatId || senderPhone || reqBody.phone || '')
      : (reqBody.chat?.id || senderPhone || reqBody.sender?.id || senderLid || reqBody.phone || '');

    if (lojaNum && String(rawTarget).replace(/[^0-9]/g, '') === lojaNum) {
      rawTarget = reqBody.chat?.id || reqBody.sender?.id || senderLid || rawTarget;
    }

    const replyTarget = formatarDestinoGateway(rawTarget);
    const sessionKey = extrairChaveSessao(rawTarget);
    if (!replyTarget || !sessionKey) return null;

    const messageId =
      reqBody.messageId || reqBody.msgId || reqBody.id || reqBody.data?.key?.id || null;

    const rawMsg = reqBody.msgContent || reqBody.message || reqBody.msg || {};
    const editInfo = extrairEnvelopeEditado(rawMsg, reqBody);
    const msgContent = editInfo.innerMessage || rawMsg;
    const imageObj = msgContent.imageMessage || rawMsg.imageMessage || reqBody.data?.message?.imageMessage || null;
    const videoObj =
      msgContent.videoMessage ||
      msgContent.message?.videoMessage ||
      rawMsg.videoMessage ||
      rawMsg.message?.videoMessage ||
      reqBody.data?.message?.videoMessage ||
      null;
    const stickerObj =
      msgContent.stickerMessage ||
      msgContent.message?.stickerMessage ||
      rawMsg.stickerMessage ||
      rawMsg.message?.stickerMessage ||
      reqBody.data?.message?.stickerMessage ||
      null;
    const audioObj =
      msgContent.audioMessage ||
      msgContent.pttMessage ||
      rawMsg.audioMessage ||
      rawMsg.pttMessage ||
      reqBody.data?.message?.audioMessage ||
      reqBody.data?.message?.pttMessage ||
      null;
    const text = extrairTextoDePayload(msgContent, reqBody, imageObj, 0, videoObj);
    const selecaoInterativa = extrairSelecaoInterativa(msgContent, reqBody);
    const interactiveId = selecaoInterativa?.id || null;
    const interactiveTitle = selecaoInterativa?.title || null;
    const interactiveSource = selecaoInterativa?.source || null;

    const isAudio = Boolean(audioObj || reqBody.isAudio || ['audio', 'ptt'].includes(reqBody.type));
    const isImage = Boolean(imageObj || reqBody.isImage || reqBody.type === 'image');
    const isVideo = Boolean(
      videoObj ||
      reqBody.isVideo ||
      reqBody.type === 'video' ||
      reqBody.messageType === 'videoMessage'
    );
    const videoMimeType = String(videoObj?.mimetype || 'video/mp4').trim();
    const isSticker = Boolean(stickerObj || reqBody.isSticker || reqBody.type === 'sticker' || reqBody.messageType === 'stickerMessage');
    const stickerSha256 = String(stickerObj?.fileSha256 || reqBody.fileSha256 || '').trim() || null;
    const stickerMimeType = String(stickerObj?.mimetype || 'image/webp').trim();
    const stickerAccessibilityLabel = String(stickerObj?.accessibilityLabel || reqBody.accessibilityLabel || '').trim();

    let base64Image = imageObj?.base64 || null;
    // Baixa imagem de cliente para OCR/lista de compras, fotos de comando com # ou fotos da loja
    const isChatPropriaLoja = Boolean(lojaNum && replyTarget.replace(/\D/g, '') === lojaNum);
    if (isImage && !base64Image && imageObj) {
      base64Image = (await baixarMidiaWAPI(imageObj, 'image')) || imageObj.jpegThumbnail || null;
    }

    // Evita baixar vídeos pesados (~6-15MB) de clientes aleatórios; resolve fileLink apenas para comandos #, fromMe ou chat da própria loja
    const ehComandoOperacionalVideo = /^#/i.test(String(text || '').trim());
    const deveResolverVideo = Boolean(isVideo && (ehComandoOperacionalVideo || fromMe || isChatPropriaLoja));
    let videoUrl = (videoObj?.fileLink && /^https?:\/\//i.test(String(videoObj.fileLink)))
      ? String(videoObj.fileLink).trim()
      : (reqBody.videoUrl && /^https?:\/\//i.test(String(reqBody.videoUrl)) ? String(reqBody.videoUrl).trim() : null);
    let base64Video = videoObj?.base64 || reqBody.videoBase64 || null;
    if (deveResolverVideo && !videoUrl && videoObj) {
      const linkInfo = await baixarLinkMidiaWAPI(videoObj, 'video');
      if (linkInfo?.fileLink) {
        videoUrl = linkInfo.fileLink;
      }
      if (!base64Video && linkInfo?.base64) {
        base64Video = linkInfo.base64;
      }
    }

    let base64Audio = audioObj?.base64 || reqBody.base64 || reqBody.audioBase64 || null;
    if (isAudio && !base64Audio && audioObj) {
      base64Audio = await baixarMidiaWAPI(audioObj, 'audio');
    }

    let pushName =
      reqBody.sender?.pushName ||
      reqBody.sender?.name ||
      reqBody.senderName ||
      reqBody.chat?.name ||
      reqBody.pushName ||
      '';

    if (fromMe) {
      return {
        origem: 'WAPI',
        fromMe: true,
        isChatPropriaLoja: Boolean(isChatPropriaLoja),
        lojaNum,
        messageId,
        editedMessageId: editInfo.editedTargetId || messageId || null,
        isEdited: editInfo.isEdited,
        replyTarget,
        sessionKey,
        rawChatId,
        senderPhone,
        senderLid,
        pushName,
        text,
        interactiveId,
        interactiveTitle,
        interactiveSource,
        isAudio,
        isImage,
        isVideo,
        videoObj,
        videoMimeType,
        videoUrl,
        base64Video,
        isSticker,
        stickerObj,
        stickerSha256,
        stickerMimeType,
        stickerAccessibilityLabel,
        base64Sticker: stickerObj?.base64 || null,
        base64Audio,
        base64Image,
      };
    }

    if (!pushName && (senderPhone || (replyTarget && !replyTarget.includes('@lid')))) {
      const dadosContato = await obterDadosContato(senderPhone || replyTarget);
      pushName = dadosContato?.name || dadosContato?.pushName || '';
    }

    if (!text && !interactiveId && !base64Audio && !isImage && !isSticker && !isVideo) return null;

    return {
      origem: 'WAPI',
      fromMe: false,
      isChatPropriaLoja,
      lojaNum,
      messageId,
      editedMessageId: editInfo.editedTargetId || messageId || null,
      isEdited: editInfo.isEdited,
      replyTarget,
      sessionKey,
      rawChatId,
      senderPhone,
      senderLid,
      pushName,
      text,
      interactiveId,
      interactiveTitle,
      interactiveSource,
      isAudio,
      isImage,
      isVideo,
      videoObj,
      videoMimeType,
      videoUrl,
      base64Video,
      isSticker,
      stickerObj,
      stickerSha256,
      stickerMimeType,
      stickerAccessibilityLabel,
      base64Sticker: stickerObj?.base64 || null,
      base64Audio,
      base64Image,
    };
  }

  if (reqBody.event === 'messages.upsert' || reqBody.event === 'messages.update' || reqBody.data?.key) {
    const msgData = reqBody.data || reqBody;
    const remoteJid = msgData.key?.remoteJid || reqBody.remoteJid || '';
    if (remoteJid.includes('@g.us') || remoteJid.includes('status@broadcast')) return null;

    const fromMe = Boolean(msgData.key?.fromMe ?? reqBody.fromMe ?? false);
    if (msgData.key?.fromApi || reqBody.fromApi || reqBody.data?.fromApi || reqBody.data?.key?.fromApi) return null;

    const replyTarget = formatarDestinoGateway(remoteJid);
    const sessionKey = extrairChaveSessao(remoteJid);
    if (!replyTarget || !sessionKey) return null;

    const rawMsgEvo = msgData.update?.message || msgData.message || {};
    const editInfoEvo = extrairEnvelopeEditado(rawMsgEvo, reqBody);
    const msgContentEvo = editInfoEvo.innerMessage || rawMsgEvo;
    const messageId = msgData.key?.id || reqBody.messageId || reqBody.id || null;
    const videoObjEvo =
      msgContentEvo?.videoMessage ||
      msgContentEvo?.message?.videoMessage ||
      rawMsgEvo?.videoMessage ||
      reqBody.data?.message?.videoMessage ||
      null;
    const text = extrairTextoDePayload(msgContentEvo, reqBody, msgContentEvo?.imageMessage, 0, videoObjEvo);
    const selecaoInterativaEvo = extrairSelecaoInterativa(msgContentEvo, reqBody);
    const interactiveIdEvo = selecaoInterativaEvo?.id || null;
    const interactiveTitleEvo = selecaoInterativaEvo?.title || null;
    const interactiveSourceEvo = selecaoInterativaEvo?.source || null;
    if (reqBody.event === 'messages.update' && !text && !interactiveIdEvo && !editInfoEvo.isEdited) return null;

    const stickerObjEvo = msgContentEvo?.stickerMessage || null;
    const isStickerEvo = Boolean(msgData.messageType === 'stickerMessage' || stickerObjEvo || reqBody.type === 'sticker');
    const isImage = Boolean(msgData.messageType === 'imageMessage' || reqBody.type === 'image');
    const isVideoEvo = Boolean(
      msgData.messageType === 'videoMessage' ||
      videoObjEvo ||
      reqBody.isVideo ||
      reqBody.type === 'video'
    );
    const videoMimeTypeEvo = String(videoObjEvo?.mimetype || 'video/mp4').trim();
    const videoUrlEvo = (videoObjEvo?.fileLink && /^https?:\/\//i.test(String(videoObjEvo.fileLink)))
      ? String(videoObjEvo.fileLink).trim()
      : (reqBody.videoUrl && /^https?:\/\//i.test(String(reqBody.videoUrl)) ? String(reqBody.videoUrl).trim() : null);
    const base64VideoEvo = isVideoEvo ? (videoObjEvo?.base64 || msgContentEvo?.base64 || reqBody.videoBase64 || null) : null;
    const base64Image = isImage ? (msgContentEvo?.base64 || null) : null;
    const isAudio = Boolean(
      msgData.messageType === 'audioMessage' ||
      msgContentEvo?.audioMessage ||
      reqBody.type === 'audio' ||
      reqBody.type === 'ptt'
    );
    const base64Audio = isAudio ? (msgContentEvo?.base64 || reqBody.base64 || reqBody.audioBase64 || null) : null;
    const pushName = msgData.pushName || reqBody.pushName || reqBody.senderName || '';
    const senderAltEvo = String(msgData.key?.senderPn || msgData.key?.remoteJidAlt || '').replace(/@s\.whatsapp\.net/gi, '').replace(/[^0-9]/g, '');
    const senderLidEvo = /@lid/i.test(remoteJid) ? remoteJid : '';

    if (fromMe) {
      return {
        origem: 'EVOLUTION',
        fromMe: true,
        isChatPropriaLoja: false,
        lojaNum: '',
        messageId,
        editedMessageId: editInfoEvo.editedTargetId || messageId || null,
        isEdited: editInfoEvo.isEdited,
        replyTarget,
        sessionKey,
        rawChatId: remoteJid,
        senderPhone: senderAltEvo,
        senderLid: senderLidEvo,
        pushName,
        text,
        interactiveId: interactiveIdEvo,
        interactiveTitle: interactiveTitleEvo,
        interactiveSource: interactiveSourceEvo,
        isAudio,
        isImage,
        isVideo: isVideoEvo,
        videoObj: videoObjEvo,
        videoMimeType: videoMimeTypeEvo,
        videoUrl: videoUrlEvo,
        base64Video: base64VideoEvo,
        isSticker: isStickerEvo,
        stickerObj: stickerObjEvo,
        stickerSha256: stickerObjEvo?.fileSha256 || null,
        stickerMimeType: stickerObjEvo?.mimetype || 'image/webp',
        stickerAccessibilityLabel: stickerObjEvo?.accessibilityLabel || '',
        base64Sticker: msgContentEvo?.base64 || stickerObjEvo?.base64 || null,
        base64Audio,
        base64Image,
      };
    }

    if (!text && !interactiveIdEvo && !base64Audio && !isImage && !isStickerEvo && !isVideoEvo) return null;

    return {
      origem: 'EVOLUTION',
      fromMe: false,
      isChatPropriaLoja: false,
      lojaNum: '',
      messageId,
      editedMessageId: editInfoEvo.editedTargetId || messageId || null,
      isEdited: editInfoEvo.isEdited,
      replyTarget,
      sessionKey,
      rawChatId: remoteJid,
      senderPhone: senderAltEvo,
      senderLid: senderLidEvo,
      pushName,
      text,
      interactiveId: interactiveIdEvo,
      interactiveTitle: interactiveTitleEvo,
      interactiveSource: interactiveSourceEvo,
      isAudio,
      isImage,
      isVideo: isVideoEvo,
      videoObj: videoObjEvo,
      videoMimeType: videoMimeTypeEvo,
      videoUrl: videoUrlEvo,
      base64Video: base64VideoEvo,
      isSticker: isStickerEvo,
      stickerObj: stickerObjEvo,
      stickerSha256: stickerObjEvo?.fileSha256 || null,
      stickerMimeType: stickerObjEvo?.mimetype || 'image/webp',
      stickerAccessibilityLabel: stickerObjEvo?.accessibilityLabel || '',
      base64Sticker: msgContentEvo?.base64 || stickerObjEvo?.base64 || null,
      base64Audio,
      base64Image,
    };
  }

  return null;
}


/**
 * Helper interno POST para rotas W-API (usado em publicação de Status e endpoints auxiliares).
 */
async function wapiPost(routePath, bodyObj = {}, timeoutMs = 8000) {
  if (GATEWAY_TYPE !== 'WAPI' || !WAPI_INSTANCE_ID || !WAPI_TOKEN) {
    return { ok: false, status: 0, data: null, error: 'CREDENCIAIS_WAPI_AUSENTES' };
  }

  const rota = String(routePath || '').startsWith('/') ? routePath : `/${routePath}`;
  const separador = rota.includes('?') ? '&' : '?';
  const url = `${WAPI_BASE_URL}${rota}${separador}instanceId=${encodeURIComponent(WAPI_INSTANCE_ID)}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), Math.max(1000, Number(timeoutMs) || 8000));

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${WAPI_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(bodyObj || {}),
      signal: controller.signal,
    });

    const rawText = await res.text();
    let data = null;
    try {
      data = rawText ? JSON.parse(rawText) : {};
    } catch {
      data = { raw: rawText };
    }

    return { ok: res.ok, status: res.status, data };
  } catch (err) {
    return { ok: false, status: 0, data: null, error: err.message };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * 12. [FASE 2 DIOGO] Publica Vídeo, Imagem ou Texto no Status do WhatsApp (Stories 24h)
 */
async function publicarStatusWhatsApp({ texto = '', base64OuUrlImagem = null, base64OuUrlVideo = null, videoObj = null } = {}) {
  if (GATEWAY_TYPE !== 'WAPI') return { ok: false, motivo: 'GATEWAY_NAO_WAPI' };

  // Tentativa de vídeo no Status (prioridade quando base64OuUrlVideo ou videoObj está presente)
  let videoEntrada = base64OuUrlVideo ? String(base64OuUrlVideo).trim() : '';
  if (!videoEntrada && videoObj) {
    const linkInfo = await baixarLinkMidiaWAPI(videoObj, 'video');
    videoEntrada = linkInfo?.fileLink || linkInfo?.base64 || '';
  }

  if (videoEntrada) {
    const mime = String(videoObj?.mimetype || 'video/mp4').trim();
    const normalizarVideoStatus = (rawVal) => {
      const limpo = String(rawVal || '').trim();
      if (!limpo) return '';
      if (/^https?:\/\//i.test(limpo) || /^data:video\//i.test(limpo)) return limpo;
      return `data:${mime};base64,${limpo}`;
    };

    const tentarPublicarVideo = async (videoPayload) => {
      const r1 = await wapiPost('/status/send-video', {
        video: videoPayload,
        caption: texto || '',
      }, 30000);
      if (r1.ok && r1.data && !r1.data.error) return { ok: true, rota: '/status/send-video', data: r1.data };

      const r2 = await wapiPost('/message/send-video', {
        phone: 'status@broadcast',
        video: videoPayload,
        caption: texto || '',
      }, 30000);
      if (r2.ok && r2.data && !r2.data.error) return { ok: true, rota: 'status@broadcast (video)', data: r2.data };
      return null;
    };

    const videoPayload = normalizarVideoStatus(videoEntrada);
    const resVid = await tentarPublicarVideo(videoPayload);
    if (resVid) return resVid;

    if (videoObj) {
      const refreshed = await baixarLinkMidiaWAPI(videoObj, 'video', { forcarRefresh: true });
      if (refreshed?.fileLink && refreshed.fileLink !== videoPayload) {
        const resRefresh = await tentarPublicarVideo(refreshed.fileLink);
        if (resRefresh) return resRefresh;
      }
    }
  } else if (base64OuUrlImagem) {
    const r1 = await wapiPost('/status/send-image', {
      image: base64OuUrlImagem,
      caption: texto || '',
    }, 10000);
    if (r1.ok && r1.data && !r1.data.error) return { ok: true, rota: '/status/send-image', data: r1.data };

    const r2 = await wapiPost('/message/send-image', {
      phone: 'status@broadcast',
      image: base64OuUrlImagem,
      caption: texto || '',
    }, 10000);
    if (r2.ok && r2.data && !r2.data.error) return { ok: true, rota: 'status@broadcast (image)', data: r2.data };
  } else if (texto) {
    const r1 = await wapiPost('/status/send-text', {
      message: texto,
      backgroundColor: '#7A1C1C',
      font: 1,
    }, 8000);
    if (r1.ok && r1.data && !r1.data.error) return { ok: true, rota: '/status/send-text', data: r1.data };

    const r2 = await wapiPost('/message/send-text', {
      phone: 'status@broadcast',
      message: texto,
    }, 8000);
    if (r2.ok && r2.data && !r2.data.error) return { ok: true, rota: 'status@broadcast (text)', data: r2.data };
  }

  return { ok: false, motivo: 'ROTA_STATUS_NAO_SUPORTADA_NA_INSTANCIA' };
}

module.exports = {
  publicarStatusWhatsApp,
  normalizarJid,
  enviarPresencaUniversal,
  enviarReacaoUniversal,
  marcarMensagemComoLida,
  obterDadosContato,
  enviarTextoUniversal,
  enviarImagemUniversal,
  enviarVideoUniversal,
  enviarLocalizacaoUniversal,
  enviarBotoesUniversal,
  enviarListaUniversal,
  enviarPixUniversal,
  normalizarPayloadWebhook,
  extrairSelecaoInterativa,
  baixarMidiaWAPI,
  baixarLinkMidiaWAPI,
  verificarTelefoneWAPI,
  listarContatosWAPI,
  formatarDestinoGateway,
  extrairChaveSessao,
};
