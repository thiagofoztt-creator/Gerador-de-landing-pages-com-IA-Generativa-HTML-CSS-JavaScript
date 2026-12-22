import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../worker/index.js";

const ORIGEM = "https://preview.example";
const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const DESCRICAO = "Criar uma landing page de tecnologia";
const HTML_VALIDO = "<html><body>Site de teste</body></html>";
const ERRO_TURNSTILE = "Verificação de segurança inválida ou expirada.";

afterEach(() => {
  vi.restoreAllMocks();
});

function ambiente(overrides = {}) {
  return {
    ENABLE_GENERATION: "true",
    GEMINI_API_KEY: "chave-ficticia-para-testes",
    LIMITE_GERACAO: {
      limit: vi.fn(async ({ key }) => {
        expect(key).toBe("landing-pages-global");
        return { success: true };
      })
    },
    ...overrides
  };
}

function ambienteComTurnstile(overrides = {}) {
  return ambiente({
    TURNSTILE_SECRET_KEY: "segredo-ficticio",
    ...overrides
  });
}

async function gerar({
  env = ambiente(),
  origin = ORIGEM,
  contentType = "application/json",
  body = { descricao: DESCRICAO, turnstileToken: "token-ficticio" }
} = {}) {
  const headers = { "Content-Type": contentType };
  if (origin !== null) headers.Origin = origin;

  const payload = typeof body === "string" ? body : JSON.stringify(body);
  return worker.fetch(
    new Request(ORIGEM + "/gerar", {
      method: "POST",
      headers,
      body: payload
    }),
    env
  );
}

function simularRede({ respostaTurnstile, respostaGemini } = {}) {
  let tentativaGemini = 0;
  return vi.spyOn(globalThis, "fetch").mockImplementation(async endereco => {
    const url = String(endereco);
    if (url === SITEVERIFY) {
      if (respostaTurnstile instanceof Error) throw respostaTurnstile;
      return respostaTurnstile?.clone() ?? Response.json({
        success: true,
        hostname: "preview.example"
      });
    }
    if (url.includes("generateContent") && respostaGemini !== undefined) {
      const resposta = Array.isArray(respostaGemini)
        ? respostaGemini[tentativaGemini++]
        : respostaGemini;
      if (resposta instanceof Error) throw resposta;
      if (resposta instanceof Response) return resposta.clone();
    }
    throw new Error("Chamada externa inesperada: " + url);
  });
}

function contadorTeste({ confirmar = true } = {}) {
  const reservaId = crypto.randomUUID();
  const contador = {
    reservar: vi.fn(async () => ({
      permitido: true,
      reservaId,
      utilizadas: 1,
      limite: 50
    })),
    confirmar: vi.fn(async () => ({ confirmada: confirmar })),
    cancelar: vi.fn(async () => ({ cancelada: true, utilizadas: 0 }))
  };
  return { contador, reservaId };
}

function dadosGemini(html) {
  return Response.json({
    candidates: [{
      content: { parts: [{ text: html }] }
    }]
  });
}

describe("Protecao de origem da rota /gerar", () => {
  it("bloqueia origem externa", async () => {
    const resposta = await gerar({
      origin: "https://externo.example",
      contentType: "text/plain",
      body: "teste"
    });
    expect(resposta.status).toBe(403);
    expect(await resposta.json()).toEqual({ erro: "Origem não autorizada." });
  });

  it("bloqueia requisicao sem Origin", async () => {
    const resposta = await gerar({ origin: null, contentType: "text/plain", body: "teste" });
    expect(resposta.status).toBe(403);
  });

  it("permite origem legitima e valida o conteudo", async () => {
    const resposta = await gerar({ contentType: "text/plain", body: "teste" });
    expect(resposta.status).toBe(415);
    expect(await resposta.json()).toEqual({ erro: "Envie um JSON válido." });
  });

  it("bloqueia geracao sem token Turnstile", async () => {
    const env = ambiente();
    const resposta = await gerar({ env, body: { descricao: DESCRICAO } });
    expect(resposta.status).toBe(403);
    expect(await resposta.json()).toEqual({ erro: "Verificação de segurança obrigatória." });
    expect(env.LIMITE_GERACAO.limit).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      nome: "token Turnstile invalido",
      turnstile: Response.json({ success: false, hostname: "preview.example" }),
      status: 403,
      erro: ERRO_TURNSTILE
    },
    {
      nome: "Turnstile de outro dominio",
      turnstile: Response.json({ success: true, hostname: "outro-dominio.example" }),
      status: 403,
      erro: ERRO_TURNSTILE
    },
    {
      nome: "Turnstile indisponivel",
      turnstile: Response.json({ erro: "Servico indisponivel" }, { status: 503 }),
      status: 502,
      erro: "Não foi possível verificar o Turnstile."
    },
    {
      nome: "falha na conexao Turnstile",
      turnstile: new TypeError("Falha de conexao simulada"),
      status: 500,
      erro: "Não foi possível gerar a página."
    }
  ])("bloqueia $nome", async ({ turnstile, status, erro }) => {
    const fetchSimulado = simularRede({ respostaTurnstile: turnstile });
    const resposta = await gerar({ env: ambienteComTurnstile() });
    expect(resposta.status).toBe(status);
    expect(await resposta.json()).toEqual({ erro });
    expect(fetchSimulado).toHaveBeenCalledTimes(1);
    expect(fetchSimulado.mock.calls[0][0]).toBe(SITEVERIFY);
  });

  it("bloqueia geracao quando rate limit e atingido", async () => {
    const env = ambiente({
      LIMITE_GERACAO: {
        limit: vi.fn(async ({ key }) => {
          expect(key).toBe("landing-pages-global");
          return { success: false };
        })
      }
    });
    const resposta = await gerar({ env, body: { descricao: DESCRICAO } });
    expect(resposta.status).toBe(429);
    expect(await resposta.json()).toEqual({
      erro: "Limite de 20 requisições por minuto atingido."
    });
    expect(env.LIMITE_GERACAO.limit).toHaveBeenCalledTimes(1);
  });

  it("bloqueia geracao quando a cota diaria acaba", async () => {
    const fetchSimulado = simularRede();
    const reservar = vi.fn(async () => ({
      permitido: false,
      utilizadas: 50,
      limite: 50
    }));
    const env = ambienteComTurnstile({
      COTA_DIARIA: {
        getByName: vi.fn(nome => {
          expect(nome).toBe("gerador-global");
          return { reservar };
        })
      }
    });
    const resposta = await gerar({ env });
    expect(resposta.status).toBe(429);
    expect(await resposta.json()).toEqual({
      erro: "Limite diário de 50 gerações atingido."
    });
    expect(reservar).toHaveBeenCalledTimes(1);
    expect(fetchSimulado).toHaveBeenCalledTimes(1);
    expect(fetchSimulado.mock.calls[0][0]).toBe(SITEVERIFY);
  });

  it.each([
    {
      nome: "HTML valido",
      gemini: dadosGemini(HTML_VALIDO),
      confirmar: true,
      status: 200,
      erro: null,
      confirma: true
    },
    {
      nome: "erro HTTP do Gemini",
      gemini: Response.json({ error: { status: "UNAVAILABLE" } }, { status: 503 }),
      confirmar: true,
      status: 502,
      erro: "O Gemini está indisponível no momento. Tente novamente em instantes.",
      codigo: "GEMINI_UNAVAILABLE",
      chamadasRede: 3,
      confirma: false
    },
    {
      nome: "HTML incompleto",
      gemini: dadosGemini("<html><body>Pagina incompleta"),
      confirmar: true,
      status: 502,
      erro: "A IA não retornou HTML completo.",
      confirma: false
    },
    {
      nome: "HTML encerrado com resposta truncada",
      gemini: Response.json({ candidates: [{
        finishReason: "MAX_TOKENS",
        content: { parts: [{ text: HTML_VALIDO }] }
      }] }),
      confirmar: true,
      status: 502,
      erro: "A IA não retornou HTML completo.",
      confirma: false
    },
    {
      nome: "falha na confirmacao da reserva",
      gemini: dadosGemini(HTML_VALIDO),
      confirmar: false,
      status: 500,
      erro: "Não foi possível gerar a página.",
      confirma: true
    }
  ])("controla reserva quando $nome", async ({
    gemini, confirmar, status, erro, codigo, chamadasRede = 2, confirma
  }) => {
    const { contador, reservaId } = contadorTeste({ confirmar });
    const fetchSimulado = simularRede({ respostaGemini: gemini });
    const env = ambienteComTurnstile({
      COTA_DIARIA: {
        getByName: vi.fn(nome => {
          expect(nome).toBe("gerador-global");
          return contador;
        })
      }
    });
    const resposta = await gerar({ env });
    expect(resposta.status).toBe(status);

    const dados = await resposta.json();
    if (erro === null) {
      expect(dados.codigo).toContain("<html>");
      expect(dados.codigo).toContain("</html>");
    } else {
      expect(dados).toEqual(codigo ? { erro, codigo } : { erro });
    }

    expect(contador.reservar).toHaveBeenCalledTimes(1);
    if (confirma) {
      expect(contador.confirmar).toHaveBeenCalledWith(reservaId);
    } else {
      expect(contador.confirmar).not.toHaveBeenCalled();
    }
    if (status === 200) {
      expect(contador.cancelar).not.toHaveBeenCalled();
    } else {
      expect(contador.cancelar).toHaveBeenCalledTimes(1);
      expect(contador.cancelar).toHaveBeenCalledWith(reservaId);
    }
    expect(fetchSimulado).toHaveBeenCalledTimes(chamadasRede);
    expect(fetchSimulado.mock.calls[0][0]).toBe(SITEVERIFY);
  });

  it("usa modelo alternativo após 503 com uma única reserva e confirmação", async () => {
    const { contador, reservaId } = contadorTeste();
    const fetchSimulado = simularRede({ respostaGemini: [
      Response.json({ error: { status: "UNAVAILABLE" } }, { status: 503 }),
      dadosGemini(HTML_VALIDO)
    ] });
    const env = ambienteComTurnstile({
      COTA_DIARIA: { getByName: () => contador }
    });
    const resposta = await gerar({ env });
    expect(resposta.status).toBe(200);
    expect(await resposta.json()).toEqual({ codigo: HTML_VALIDO });
    expect(fetchSimulado).toHaveBeenCalledTimes(3);
    expect(fetchSimulado.mock.calls[0][0]).toBe(SITEVERIFY);
    const [principal, alternativa] = fetchSimulado.mock.calls.slice(1);
    expect(principal[0]).toMatch(/\/gemini-2\.5-flash:generateContent$/);
    expect(alternativa[0]).toMatch(/\/gemini-3\.5-flash-lite:generateContent$/);
    const corpoPrincipal = JSON.parse(principal[1].body);
    const corpoAlternativa = JSON.parse(alternativa[1].body);
    expect(corpoAlternativa.contents).toEqual(corpoPrincipal.contents);
    expect(corpoAlternativa.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "MINIMAL" });
    expect(corpoAlternativa.generationConfig).not.toHaveProperty("temperature");
    expect(corpoAlternativa.generationConfig.maxOutputTokens).toBeGreaterThan(0);
    expect(alternativa[1].headers).toEqual(principal[1].headers);
    expect(contador.reservar).toHaveBeenCalledTimes(1);
    expect(contador.confirmar).toHaveBeenCalledTimes(1);
    expect(contador.confirmar).toHaveBeenCalledWith(reservaId);
    expect(contador.cancelar).not.toHaveBeenCalled();
    expect(env.LIMITE_GERACAO.limit).toHaveBeenCalledTimes(1);
  });

  it.each([
    { status: 400, codigo: "GEMINI_REQUEST_INVALID", erro: "O Gemini recusou os parâmetros de geração. Confira a configuração do modelo no servidor." },
    { status: 401, codigo: "GEMINI_API_KEY_INVALID", erro: "A chave Gemini é inválida ou expirou. Atualize GEMINI_API_KEY no arquivo usado pelo servidor e reinicie-o." },
    { status: 402, codigo: "GEMINI_BILLING_REQUIRED", erro: "O projeto Gemini precisa de créditos ou faturamento habilitado. Confira o Google AI Studio." },
    { status: 403, codigo: "GEMINI_PERMISSION_DENIED", erro: "O Google recusou a chave Gemini. Confira as permissões e o status da chave no Google AI Studio." },
    { status: 404, codigo: "GEMINI_MODEL_UNAVAILABLE", erro: "O modelo Gemini configurado não está disponível para esta chave. Confira o modelo configurado no servidor." },
    { status: 429, codigo: "GEMINI_QUOTA_EXCEEDED", erro: "A cota da API Gemini foi atingida. Confira os limites e o faturamento do projeto no Google AI Studio." }
  ])("HTTP $status não repete a geração nem expõe mensagem externa", async ({ status, codigo, erro }) => {
    const { contador, reservaId } = contadorTeste();
    const mensagemExterna = "diagnóstico externo privado chave-ficticia-para-testes";
    const fetchSimulado = simularRede({ respostaGemini: Response.json({
      error: { message: mensagemExterna, details: [{ debugInfo: mensagemExterna }] }
    }, { status }) });
    const resposta = await gerar({ env: ambienteComTurnstile({
      COTA_DIARIA: { getByName: () => contador }
    }) });
    expect(resposta.status).toBe(status === 429 ? 429 : 502);
    const dados = await resposta.json();
    expect(dados).toEqual({ erro, codigo });
    expect(JSON.stringify(dados)).not.toContain(mensagemExterna);
    expect(JSON.stringify(dados)).not.toContain("chave-ficticia-para-testes");
    expect(fetchSimulado).toHaveBeenCalledTimes(2);
    expect(contador.reservar).toHaveBeenCalledTimes(1);
    expect(contador.confirmar).not.toHaveBeenCalled();
    expect(contador.cancelar).toHaveBeenCalledTimes(1);
    expect(contador.cancelar).toHaveBeenCalledWith(reservaId);
  });

  it.each([
    {
      nome: "rede",
      falha: new TypeError("fetch failed: diagnóstico privado"),
      status: 502,
      codigo: "UPSTREAM_NETWORK_ERROR",
      erro: "O servidor não conseguiu conectar ao Google Gemini. Verifique a conexão e as permissões de rede do servidor."
    },
    {
      nome: "timeout",
      falha: new DOMException("diagnóstico privado", "TimeoutError"),
      status: 504,
      codigo: "UPSTREAM_TIMEOUT",
      erro: "O serviço demorou para responder. Tente novamente."
    }
  ])("falha de $nome nos dois modelos devolve diagnóstico seguro e libera reserva", async ({ falha, status, codigo, erro }) => {
    const { contador, reservaId } = contadorTeste();
    const fetchSimulado = simularRede({ respostaGemini: falha });
    const resposta = await gerar({ env: ambienteComTurnstile({
      COTA_DIARIA: { getByName: () => contador }
    }) });
    expect(resposta.status).toBe(status);
    expect(await resposta.json()).toEqual({ erro, codigo });
    expect(fetchSimulado).toHaveBeenCalledTimes(3);
    expect(contador.reservar).toHaveBeenCalledTimes(1);
    expect(contador.confirmar).not.toHaveBeenCalled();
    expect(contador.cancelar).toHaveBeenCalledTimes(1);
    expect(contador.cancelar).toHaveBeenCalledWith(reservaId);
  });

  it("remove Markdown e ignora partes de raciocinio da resposta Gemini", async () => {
    const { contador } = contadorTeste();
    simularRede({ respostaGemini: Response.json({ candidates: [{
      finishReason: "STOP",
      content: { parts: [
        { thought: true, text: "Raciocinio interno que nao pertence ao HTML" },
        { text: "```html\n" + HTML_VALIDO + "\n```" }
      ] }
    }] }) });
    const resposta = await gerar({ env: ambienteComTurnstile({
      COTA_DIARIA: { getByName: () => contador }
    }) });
    expect(resposta.status).toBe(200);
    expect(await resposta.json()).toEqual({ codigo: HTML_VALIDO });
    expect(contador.confirmar).toHaveBeenCalledTimes(1);
    expect(contador.cancelar).not.toHaveBeenCalled();
  });

  it("limita o corpo da geracao em bytes antes de consumir cota ou rede", async () => {
    const fetchSimulado = simularRede();
    const env = ambienteComTurnstile();
    const resposta = await gerar({ env, body: { descricao: DESCRICAO, extra: "🔐".repeat(1100) } });
    expect(resposta.status).toBe(413);
    expect(env.LIMITE_GERACAO.limit).not.toHaveBeenCalled();
    expect(fetchSimulado).not.toHaveBeenCalled();
  });
});
