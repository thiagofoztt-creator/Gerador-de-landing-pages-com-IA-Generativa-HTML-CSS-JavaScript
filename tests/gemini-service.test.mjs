import test, { afterEach, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { gerarSite } from "../services/geminiService.js";
import { gerarSite as gerarSiteLegado } from "../iaService.js";

const DESCRICAO = "Landing page de uma cafeteria";
const SITE = {
  html: "<main><h1>Café especial</h1></main>",
  css: "main { color: #321; }",
  js: ""
};
const chaveOriginal = process.env.GEMINI_API_KEY;

beforeEach(() => {
  process.env.GEMINI_API_KEY = "chave-ficticia-sem-acesso-a-api";
});

afterEach(() => {
  mock.restoreAll();
  if (chaveOriginal === undefined) delete process.env.GEMINI_API_KEY;
  else process.env.GEMINI_API_KEY = chaveOriginal;
});

function resposta(texto = JSON.stringify(SITE), finishReason = "STOP") {
  return Response.json({
    candidates: [{ content: { parts: [{ text: texto }] }, finishReason }]
  });
}

test("serviço legado usa a mesma integração compatível com o SDK instalado", () => {
  assert.equal(gerarSiteLegado, gerarSite);
});

test("solicita JSON estruturado e retorna os componentes sem campos extras", async () => {
  const rede = mock.method(globalThis, "fetch", async (url, opcoes) => {
    assert.match(String(url), /^https:\/\/generativelanguage\.googleapis\.com\/.*gemini-2\.5-flash:generateContent$/);
    assert.equal(new Headers(opcoes.headers).get("x-goog-api-key"), "chave-ficticia-sem-acesso-a-api");
    assert.ok(opcoes.signal instanceof AbortSignal);
    const pedido = JSON.parse(opcoes.body);
    assert.equal(pedido.generationConfig.responseMimeType, "application/json");
    assert.deepEqual(pedido.generationConfig.responseSchema.required, ["html", "css", "js"]);
    assert.equal(pedido.generationConfig.responseSchema.properties.html.type, "STRING");
    assert.match(pedido.contents[0].parts[0].text, /Template:\s*stripe\s*$/);
    return resposta(JSON.stringify({ ...SITE, extra: "não deve vazar" }));
  });
  assert.deepEqual(await gerarSite(`  ${DESCRICAO}  `), SITE);
  assert.equal(rede.mock.callCount(), 1);
});

test("aceita JSON em bloco Markdown completo sem alterar crases do código", async () => {
  const site = { ...SITE, js: 'const texto = "```json";' };
  mock.method(globalThis, "fetch", async () => resposta("```json\n" + JSON.stringify(site) + "\n```"));
  assert.deepEqual(await gerarSite(DESCRICAO), site);
});

test("valida descrições e templates antes de chamar a API", async () => {
  const rede = mock.method(globalThis, "fetch", () => { throw new Error("Rede inesperada"); });
  for (const descricao of [undefined, null, {}, 123, "", "    ", "abcd", "x".repeat(501)]) {
    await assert.rejects(gerarSite(descricao), /entre 5 e 500/);
  }
  for (const template of [null, {}, 123, "", "   ", "x".repeat(101)]) {
    await assert.rejects(gerarSite(DESCRICAO, template), /template.*entre 1 e 100/);
  }
  assert.equal(rede.mock.callCount(), 0);
});

test("valida a chave ausente ou em branco antes de chamar a API", async () => {
  const rede = mock.method(globalThis, "fetch", () => { throw new Error("Rede inesperada"); });
  delete process.env.GEMINI_API_KEY;
  await assert.rejects(gerarSite(DESCRICAO), /GEMINI_API_KEY não configurada/);
  process.env.GEMINI_API_KEY = "  ";
  await assert.rejects(gerarSite(DESCRICAO), /GEMINI_API_KEY não configurada/);
  assert.equal(rede.mock.callCount(), 0);
});

test("aceita os limites válidos de descrição e templates sem espaços", async () => {
  const rede = mock.method(globalThis, "fetch", async (_url, opcoes) => {
    assert.match(JSON.parse(opcoes.body).contents[0].parts[0].text, /Template:\s*apple\s*$/);
    return resposta();
  });
  assert.deepEqual(await gerarSite("x".repeat(5), "  apple  "), SITE);
  assert.deepEqual(await gerarSite("x".repeat(500), "apple"), SITE);
  assert.equal(rede.mock.callCount(), 2);
});

test("rejeita JSON malformado e texto extra em vez de extrair um objeto arbitrário", async () => {
  for (const texto of ['{"html":', `Segue o resultado: ${JSON.stringify(SITE)}`, `${JSON.stringify(SITE)} lixo`]) {
    mock.method(globalThis, "fetch", async () => resposta(texto));
    await assert.rejects(gerarSite(DESCRICAO), /JSON inválido retornado pelo Gemini/);
    mock.restoreAll();
  }
});

test("rejeita tipos inválidos, campos ausentes e HTML vazio", async () => {
  for (const site of [null, [SITE], {}, { ...SITE, css: null }, { ...SITE, js: false },
    { ...SITE, html: " " }, { ...SITE, html: "apenas texto" }]) {
    mock.method(globalThis, "fetch", async () => resposta(JSON.stringify(site)));
    await assert.rejects(gerarSite(DESCRICAO), /estrutura de site inválida/);
    mock.restoreAll();
  }
});

test("rejeita documento HTML incompleto mesmo quando o JSON é válido", async () => {
  for (const html of ["<html><body>Incompleto", "<html><body>Incompleto</html>", "<head><title>Site</title>"]) {
    mock.method(globalThis, "fetch", async () => resposta(JSON.stringify({ ...SITE, html })));
    await assert.rejects(gerarSite(DESCRICAO), /HTML incompleto/);
    mock.restoreAll();
  }
});

test("rejeita respostas vazias, bloqueadas e truncadas antes de aceitar o site", async () => {
  const casos = [
    [Response.json({ candidates: [] }), /Resposta vazia/],
    [resposta("  "), /Resposta vazia/],
    [Response.json({ promptFeedback: { blockReason: "SAFETY" } }), /bloqueou a geração/],
    [resposta(JSON.stringify(SITE), "MAX_TOKENS"), /Resposta truncada/],
    [resposta(JSON.stringify(SITE), "SAFETY"), /não concluiu a geração/]
  ];
  for (const [retorno, erro] of casos) {
    mock.method(globalThis, "fetch", async () => retorno);
    await assert.rejects(gerarSite(DESCRICAO), erro);
    mock.restoreAll();
  }
});

test("preserva o erro HTTP da API sem repetir a geração", async () => {
  const rede = mock.method(globalThis, "fetch", async () => Response.json({
    error: { code: 429, message: "Cota de teste esgotada", status: "RESOURCE_EXHAUSTED" }
  }, { status: 429 }));
  await assert.rejects(gerarSite(DESCRICAO), erro => erro.status === 429);
  assert.equal(rede.mock.callCount(), 1);
});

test("interrompe a requisição ao vencer o timeout de 60 segundos", async () => {
  const temporizadorOriginal = globalThis.setTimeout;
  let abortar;
  mock.method(globalThis, "setTimeout", (callback, demora, ...args) => {
    if (demora !== 60_000) return temporizadorOriginal(callback, demora, ...args);
    abortar = callback;
    return { unref() {} };
  });
  const rede = mock.method(globalThis, "fetch", async (_url, { signal }) => {
    assert.equal(typeof abortar, "function");
    const pendente = new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new DOMException("Tempo esgotado", "AbortError")), { once: true });
    });
    abortar();
    return pendente;
  });
  await assert.rejects(gerarSite(DESCRICAO), { name: "AbortError" });
  assert.equal(rede.mock.callCount(), 1);
});
