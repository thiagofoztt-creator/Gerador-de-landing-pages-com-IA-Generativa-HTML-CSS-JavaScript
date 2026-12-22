// Só devolve mensagens fixas: respostas externas podem conter dados privados.
export function geminiErrorResponse(httpStatus, payload) {
  const error = payload?.error;
  const reasons = Array.isArray(error?.details)
    ? error.details.map(detail => detail?.reason).filter(reason => typeof reason === 'string')
    : [];
  const invalidKey = reasons.includes('API_KEY_INVALID') || reasons.includes('API_KEY_EXPIRED') ||
    (httpStatus === 400 && /api key (?:not valid|is invalid|is expired)/i.test(error?.message || ''));
  let codigo = 'GEMINI_UPSTREAM_ERROR';
  let erro = 'Falha na comunicação com a IA. Tente novamente.';
  if (invalidKey || httpStatus === 401) {
    codigo = 'GEMINI_API_KEY_INVALID';
    erro = 'A chave Gemini é inválida ou expirou. Atualize GEMINI_API_KEY no arquivo usado pelo servidor e reinicie-o.';
  } else if (httpStatus === 403) {
    codigo = 'GEMINI_PERMISSION_DENIED';
    erro = 'O Google recusou a chave Gemini. Confira as permissões e o status da chave no Google AI Studio.';
  } else if (httpStatus === 402) {
    codigo = 'GEMINI_BILLING_REQUIRED';
    erro = 'O projeto Gemini precisa de créditos ou faturamento habilitado. Confira o Google AI Studio.';
  } else if (httpStatus === 404) {
    codigo = 'GEMINI_MODEL_UNAVAILABLE';
    erro = 'O modelo Gemini configurado não está disponível para esta chave. Confira o modelo configurado no servidor.';
  } else if (httpStatus === 429) {
    codigo = 'GEMINI_QUOTA_EXCEEDED';
    erro = 'A cota da API Gemini foi atingida. Confira os limites e o faturamento do projeto no Google AI Studio.';
  } else if (httpStatus === 400) {
    codigo = 'GEMINI_REQUEST_INVALID';
    erro = 'O Gemini recusou os parâmetros de geração. Confira a configuração do modelo no servidor.';
  } else if (httpStatus >= 500) {
    codigo = 'GEMINI_UNAVAILABLE';
    erro = 'O Gemini está indisponível no momento. Tente novamente em instantes.';
  }
  return { status: httpStatus === 429 ? 429 : 502, erro, codigo };
}

export function externalServiceError(error, service) {
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
    return { status: 504, erro: 'O serviço demorou para responder. Tente novamente.', codigo: 'UPSTREAM_TIMEOUT' };
  }
  const code = error?.cause?.code || error?.code;
  const networkCodes = ['EACCES', 'EPERM', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT'];
  if (networkCodes.includes(code) || (error?.name === 'TypeError' && /fetch/i.test(error.message || ''))) {
    const name = service === 'gemini' ? 'Google Gemini' : 'Cloudflare Turnstile';
    return {
      status: 502,
      erro: `O servidor não conseguiu conectar ao ${name}. Verifique a conexão e as permissões de rede do servidor.`,
      codigo: 'UPSTREAM_NETWORK_ERROR'
    };
  }
  return { status: 502, erro: 'Não foi possível gerar a página.', codigo: 'GENERATION_FAILED' };
}
