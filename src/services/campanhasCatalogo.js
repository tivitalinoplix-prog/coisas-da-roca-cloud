/**
 * campanhasCatalogo.js
 * ============================================================================
 * Catálogo centralizado das campanhas prontas (Spintax comprovado e preços oficiais).
 * Compartilhado entre cronService.js e operacoesHibridasDiogoService.js (#campanha).
 * ============================================================================
 */

const CAMPANHAS_PRONTAS = {
  CHURRASCO_SEXTA: {
    id: 'CHURRASCO_SEXTA',
    tipoCoorte: 'CHURRASCO_SEXTA',
    titulo: 'Campanha do Churrasco (Fim de Semana)',
    aliases: ['churrasco', 'sexta', 'churrasco_sexta', 'churras'],
    limitePadrao: 350,
    templateSpintax:
      '{Olá|Oi|Bom dia}, {nome}! {Sextou com muita carne boa no Coisas da Roça!|O fim de semana chegou no Coisas da Roça!|Preparando o churrasco do fim de semana?} 🥩 {Chegaram cortes nobres de Contra Filé Chorizo, Picanha bovina e Alcatra com maminha|Recebemos picanha fresquinha, linguiças artesanais e queijo coalho de primeira|Temos carvão especial, queijos da roça e cortes nobres fresquinhos}. Quer que a gente já adiante o seu pedido para entrega hoje aí na sua casa? É só mandar mensagem ou áudio que já organizamos tudo no balcão! 👍',
  },
  REATIVACAO_D15: {
    id: 'REATIVACAO_D15',
    tipoCoorte: 'REATIVACAO_D15',
    titulo: 'Reativação D+15 (Clientes Inativos)',
    aliases: ['reativacao', 'd15', 'reativacao_d15', 'd+15', 'inativos'],
    limitePadrao: 250,
    templateSpintax:
      '{Bom dia|Olá|Oi, tudo bem?}, {nome}! {Aqui é a equipe do Açougue e Mercearia Coisas da Roça|Aqui é do Coisas da Roça|Aqui é a Jussara do balcão do Coisas da Roça}. {Notamos que já faz uns dias que você não passa por aqui|Sentimos sua falta por aqui no balcão|Passando para saber como você e a família estão}! {Hoje recebemos cortes fresquinhos de primeira, moída bem magrinha e produtos artesanais da roça|Chegaram carnes selecionadas fresquinhas e queijos da roça|Temos cortes especiais fresquinhos prontos para o almoço}. Se quiser que a gente separe algo para entrega na sua casa ou retirada, é só mandar uma mensagem ou áudio por aqui! 🥩👍',
  },
  AGUA_20L: {
    id: 'AGUA_20L',
    tipoCoorte: 'AGUA_20L',
    titulo: 'Reposição Galão de Água Mineral 20L',
    aliases: ['agua', 'galao', 'agua_20l', '20l'],
    limitePadrao: 250,
    templateSpintax:
      '{Bom dia|Olá|Oi}, {nome}! {Passando para lembrar da água mineral para o fim de semana!|Já conferiu como está o galão de água em casa?|Aqui é do Coisas da Roça com água mineral fresquinha!} {Temos refil de 20L para troca: Areia Branca R$ 13,00 e Serra do Segredo R$ 13,50|Galões de 20L prontos para entrega imediata em Macaé: Areia Branca R$ 13,00 e Serra do Segredo R$ 13,50}. Se precisar repor o galão para o fim de semana, é só avisar por aqui que o motoboy já leva aí para você! 🛵',
  },
};

function normalizarAliasCampanha(alias = '') {
  return String(alias || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, '_');
}

/**
 * Resolve uma campanha pronta por alias amigável ('churrasco', 'sexta', 'reativacao', 'd15', 'agua', 'galao').
 */
function obterCampanhaPorAlias(alias = '') {
  const norm = normalizarAliasCampanha(alias);
  if (!norm) return null;

  if (norm === 'churrasco' || norm === 'sexta' || norm === 'churrasco_sexta' || norm === 'churras') {
    return CAMPANHAS_PRONTAS.CHURRASCO_SEXTA;
  }
  if (norm === 'reativacao' || norm === 'd15' || norm === 'reativacao_d15' || norm === 'd+15' || norm === 'inativos') {
    return CAMPANHAS_PRONTAS.REATIVACAO_D15;
  }
  if (norm === 'agua' || norm === 'galao' || norm === 'agua_20l' || norm === '20l') {
    return CAMPANHAS_PRONTAS.AGUA_20L;
  }

  for (const camp of Object.values(CAMPANHAS_PRONTAS)) {
    if (camp.aliases.includes(norm) || camp.id.toLowerCase() === norm) {
      return camp;
    }
  }
  return null;
}

function listarCampanhasDisponiveis() {
  return Object.values(CAMPANHAS_PRONTAS);
}

/**
 * Gera sugestão tática do dia da semana (America/Sao_Paulo) para o comando #planejar.
 */
function gerarPlanoPromocionalDoDia(dataRef = new Date()) {
  const opcoes = { timeZone: 'America/Sao_Paulo' };
  const diaCurto = new Intl.DateTimeFormat('en-US', { ...opcoes, weekday: 'short' }).format(dataRef);
  const mapa = {
    Sun: {
      diaNome: 'Domingo',
      foco: 'Almoço de Família & Retirada Rápida no Balcão',
      campanhaSugerida: CAMPANHAS_PRONTAS.CHURRASCO_SEXTA,
      dicaDiogo: 'Bom dia para cortes práticos de domingo ou oferta relâmpago via *#oferta* + foto da vitrine.',
    },
    Mon: {
      diaNome: 'Segunda-feira',
      foco: 'Abertura da Semana (Carnes do Dia a Dia & Mercearia)',
      campanhaSugerida: CAMPANHAS_PRONTAS.REATIVACAO_D15,
      dicaDiogo: 'Excelente dia para oferecer moída magra fresquinha, bifes da semana e itens básicos com entrega rápida.',
    },
    Tue: {
      diaNome: 'Terça-feira',
      foco: 'Terça de Reativação (Clientes Sumidos D+15)',
      campanhaSugerida: CAMPANHAS_PRONTAS.REATIVACAO_D15,
      dicaDiogo: 'Ideal para reativar quem não compra há 15 dias ou disparar um giro de mercearia (ex: Macarrão / Farinha) via *#oferta*.',
    },
    Wed: {
      diaNome: 'Quarta-feira',
      foco: 'Quarta da Carne Fresca & Reposição da Semana',
      campanhaSugerida: CAMPANHAS_PRONTAS.REATIVACAO_D15,
      dicaDiogo: 'Boa janela no meio da semana para reativar clientes fiéis e puxar pedidos de bife, patinho moído e galão 20L.',
    },
    Thu: {
      diaNome: 'Quinta-feira',
      foco: 'Quinta Pré-Churrasco & Encomendas de Fim de Semana',
      campanhaSugerida: CAMPANHAS_PRONTAS.CHURRASCO_SEXTA,
      dicaDiogo: 'Ótimo momento para já aquecer os clientes de churrasco e evitar gargalo na sexta-feira.',
    },
    Fri: {
      diaNome: 'Sexta-feira',
      foco: 'Sextou do Churrasco (Cortes Nobres + Carvão + Linguiça)',
      campanhaSugerida: CAMPANHAS_PRONTAS.CHURRASCO_SEXTA,
      dicaDiogo: 'Campanha campeã de retorno às sextas: Picanha, Contra Filé Chorizo, Alcatra, carvão e queijo coalho.',
    },
    Sat: {
      diaNome: 'Sábado',
      foco: 'Sábado de Churrasco + Reposição de Galão de Água 20L',
      campanhaSugerida: CAMPANHAS_PRONTAS.AGUA_20L,
      dicaDiogo: 'Disparo de alto giro pela manhã: Areia Branca R$ 13,00 e Serra do Segredo R$ 13,50 + puxada para carnes do fim de semana.',
    },
  };

  return mapa[diaCurto] || mapa.Wed;
}

module.exports = {
  CAMPANHAS_PRONTAS,
  obterCampanhaPorAlias,
  listarCampanhasDisponiveis,
  gerarPlanoPromocionalDoDia,
};
