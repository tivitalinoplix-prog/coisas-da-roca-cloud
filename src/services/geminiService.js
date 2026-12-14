const fs = require('fs');
const path = require('path');

// Carregar dicionário gastronômico local
const dictPath = path.join(__dirname, '..', '..', 'config', 'dicionario_gastronomico.json');
let dicionario = {};
if (fs.existsSync(dictPath)) {
  try {
    dicionario = JSON.parse(fs.readFileSync(dictPath, 'utf-8'));
  } catch (e) {
    console.error('Erro ao ler dicionario_gastronomico.json:', e.message);
  }
}

let geminiKeyCursor = 0;

function obterChavesGeminiRotacionadas(apiKey = null) {
  const base = Array.from(new Set([
    apiKey,
    process.env.GEMINI_API_KEY,
    process.env.GEMINI_API_KEY_FALLBACK,
    process.env.GOOGLE_API_KEY,
  ].filter((k) => Boolean(k && String(k).trim()))));
  if (base.length <= 1) return base;
  const offset = geminiKeyCursor % base.length;
  geminiKeyCursor = (geminiKeyCursor + 1) % 100000;
  return [...base.slice(offset), ...base.slice(0, offset)];
}

async function processarAudioComGemini(base64Audio, clienteTelefone, apiKey = null) {
  if (!base64Audio) return null;
  const chaves = obterChavesGeminiRotacionadas(apiKey);
  if (!chaves.length && !String(process.env.GROQ_API_KEY || '').trim()) return null;

  const envExecutor = process.env.GEMINI_MODEL_EXECUTOR || process.env.GEMINI_MODEL;
  const modelosAudio = Array.from(new Set([
    (envExecutor && /^gemini-3\.5-flash(?:-lite)?$/i.test(envExecutor)) ? envExecutor : 'gemini-3.5-flash-lite',
    'gemini-3.5-flash-lite',
    'gemini-3.5-flash',
  ]));

  const promptSystem = `Você é o Principal Especialista de Balcão e Ingestão Multimodal do Açougue e Mercearia Coisas da Roça (Macaé/RJ).
Sua missão é ouvir este áudio enviado por uma cliente ou atendente do balcão, transcrever com absoluta fidelidade e extrair os dados em formato JSON estrito.

Regras Culinárias do Coisas da Roça:
1. Normalizar fracionamento: Se disser "2 saquinhos de meio quilo", são 2 unidades de 500g (total 1000g).
2. Se pedir cortes finos, marcar "bife fino p/ almoço".
3. Separar nitidamente carnes (câmara fria) de mercearia seca (carvão, queijos, doces, bebidas).
4. Identificar bairro de Macaé (Centro, Cavaleiros, Glória, etc.) e forma de pagamento (maquininha na entrega, dinheiro com troco, Pix).

Responda APENAS com um objeto JSON válido (sem markdown, sem backticks):
{
  "cliente_telefone": "${clienteTelefone}",
  "transcricao_literal": "...",
  "itens_acougue": [
    {
      "produto": "Patinho Moído",
      "quantidade_saquinhos": 2,
      "peso_por_saquinho_gramas": 500,
      "peso_total_estimado_gramas": 1000,
      "especificacao_corte": "moído 2 vezes"
    }
  ],
  "itens_mercearia": [
    { "produto": "Queijo Minas Artesanal", "unidades": 1 }
  ],
  "bairro_macae": "Centro",
  "forma_pagamento": "Maquininha Entrega",
  "observacoes": "..."
}`;

  const cleanAudio = String(base64Audio).replace(/^data:audio\/[a-z0-9+.-]+;base64,/i, '');

  for (let idx = 0; idx < chaves.length; idx++) {
    const chave = chaves[idx];
    for (const mod of modelosAudio) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 13000);
      try {
        const generationConfig = {
          temperature: 0.1,
          responseMimeType: 'application/json',
        };

        const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${mod}:generateContent?key=${chave}`;
        const response = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [
              {
                parts: [
                  { text: promptSystem },
                  {
                    inline_data: {
                      mime_type: 'audio/ogg',
                      data: cleanAudio,
                    },
                  },
                ],
              },
            ],
            generationConfig,
          }),
          signal: controller.signal,
        });
        if (!response.ok) continue;
        const data = await response.json();
        const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (rawText) {
          const limpo = String(rawText).replace(/```json/gi, '').replace(/```/g, '').trim();
          return JSON.parse(limpo);
        }
      } catch (_) {
      } finally {
        clearTimeout(timeout);
      }
    }
  }

  return transcreverAudioComGroqWhisper(cleanAudio, clienteTelefone);
}

async function transcreverAudioComGroqWhisper(cleanAudio, clienteTelefone) {
  const groqKey = String(process.env.GROQ_API_KEY || '').trim();
  if (!groqKey || !cleanAudio) return null;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  try {
    const buffer = Buffer.from(cleanAudio, 'base64');
    const formData = new FormData();
    formData.append('file', new Blob([buffer], { type: 'audio/ogg' }), 'audio.ogg');
    formData.append('model', process.env.GROQ_WHISPER_MODEL || 'whisper-large-v3-turbo');
    formData.append('language', 'pt');

    const response = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${groqKey}` },
      body: formData,
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const data = await response.json();
    const transcricao = String(data?.text || '').trim();
    if (!transcricao) return null;

    console.log('[geminiService] Áudio transcrito com sucesso via Groq Whisper.');
    return {
      cliente_telefone: clienteTelefone,
      transcricao_literal: transcricao,
      itens_acougue: [],
      itens_mercearia: [],
      observacoes: 'Transcrito via Groq Whisper',
    };
  } catch (err) {
    console.warn(`[geminiService] Falha no fallback Groq Whisper: ${err.message}`);
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

async function lerListaComprasImagem(imageUrl) {
  if (!imageUrl) return '';
  const chaves = obterChavesGeminiRotacionadas();
  if (!chaves.length) return '';

  try {
    let base64Img = '';
    let contentType = 'image/jpeg';
    if (imageUrl.startsWith('data:')) {
      const match = imageUrl.match(/^data:([^;]+);base64,(.+)$/);
      if (match) {
        contentType = match[1];
        base64Img = match[2];
      }
    } else if (/^https?:\/\//i.test(imageUrl)) {
      const respImg = await fetch(imageUrl);
      if (!respImg.ok) return '';
      contentType = respImg.headers.get('content-type') || 'image/jpeg';
      base64Img = Buffer.from(await respImg.arrayBuffer()).toString('base64');
    } else {
      base64Img = imageUrl;
    }

    if (!base64Img) return '';

    const modelosVision = ['gemini-3.5-flash-lite', 'gemini-3.5-flash'];
    for (const apiKey of chaves) {
      for (const mod of modelosVision) {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 8000);
        try {
          const url = `https://generativelanguage.googleapis.com/v1beta/models/${mod}:generateContent?key=${apiKey}`;
          const r = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{
                parts: [
                  { text: 'Transcreva fielmente os itens e quantidades desta lista de compras de açougue/mercearia escrita pelo cliente. Retorne apenas os itens em linha simples.' },
                  { inlineData: { mimeType: contentType, data: base64Img } }
                ]
              }]
            }),
            signal: controller.signal,
          });
          if (!r.ok) continue;
          const data = await r.json();
          const txt = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
          if (txt.trim()) return txt.trim();
        } catch (_) {
        } finally {
          clearTimeout(timeout);
        }
      }
    }
  } catch (_) {}
  return '';
}

async function verificarFigurinhaPedidoConfirmado(base64Sticker, mimeType = 'image/webp') {
  if (!base64Sticker) return false;
  const chaves = Array.from(new Set([
    process.env.GEMINI_API_KEY,
    process.env.GEMINI_API_KEY_FALLBACK,
    process.env.GOOGLE_API_KEY,
  ].filter((k) => Boolean(k && String(k).trim()))));
  if (!chaves.length) return false;

  const cleanBase64 = String(base64Sticker).replace(/^data:image\/[a-z0-9+.-]+;base64,/i, '');
  const cleanMime = String(mimeType || 'image/webp').split(';')[0].trim() || 'image/webp';
  const modelos = ['gemini-2.5-flash', 'gemini-3.5-flash-lite', 'gemini-3.5-flash'];
  const prompt =
    'Analise esta figurinha/imagem de WhatsApp. Ela é a figurinha de confirmação de pedido da loja "Açougue e Mercearia Coisas da Roça" / "ACR" contendo o texto "Pedido Confirmado" (ou equivalente inequívoco de pedido confirmado)? Responda ESTRITAMENTE JSON: {"ehFigurinhaPedidoConfirmado": boolean, "texto": "..."}';

  for (const apiKey of chaves) {
    for (const mod of modelos) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10000);
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${mod}:generateContent?key=${apiKey}`;
        const r = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{
              role: 'user',
              parts: [
                { inlineData: { mimeType: cleanMime, data: cleanBase64 } },
                { text: prompt },
              ],
            }],
            generationConfig: {
              temperature: 0.0,
              responseMimeType: 'application/json',
              maxOutputTokens: 150,
            },
          }),
          signal: controller.signal,
        });
        if (!r.ok) continue;
        const data = await r.json();
        const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
        if (!raw) continue;
        const parsed = JSON.parse(raw.replace(/```json/gi, '').replace(/```/g, '').trim());
        return Boolean(parsed?.ehFigurinhaPedidoConfirmado);
      } catch (_) {
      } finally {
        clearTimeout(timeout);
      }
    }
  }
  return false;
}

module.exports = {
  processarAudioComGemini,
  lerListaComprasImagem,
  verificarFigurinhaPedidoConfirmado,
  dicionario,
};
