import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createApp } from "../server.js";

const HTML = "<!DOCTYPE html><html><body>Teste</body></html>";

async function localServer(t, { env = {}, network } = {}) {
  const calls = [];
  const app = createApp({
    env: { ENABLE_GENERATION: "true", GEMINI_API_KEY: "chave-ficticia", TURNSTILE_SECRET_KEY: "segredo-ficticio", ...env },
    fetchImpl: async (url, options) => {
      calls.push({ url: String(url), options });
      if (network) return network(String(url), options);
      if (String(url).includes("siteverify")) return Response.json({ success: true, hostname: "127.0.0.1" });
      return Response.json({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: HTML }] } }] });
    }
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve, reject) => {
    server.closeAllConnections();
    server.close(error => error ? reject(error) : resolve());
  }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    calls, origin,
    get: pathname => fetch(origin + pathname),
    post: (body = { descricao: "Uma página de testes", turnstileToken: "token" }, headers = {}) => fetch(origin + "/gerar", {
      method: "POST", headers: { Origin: origin, "Content-Type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body)
    })
  };
}

test("servidor local atende as páginas e recursos do diretório public", async t => {
  const local = await localServer(t);
  for (const pathname of ["/", "/style.css", "/js/script.js", "/editor.html", "/projetos.html", "/planos/"]) {
    const response = await local.get(pathname);
    assert.equal(response.status, 200, pathname);
    assert.equal(response.headers.get("x-powered-by"), null);
  }
  const plans = await local.get("/api/plans");
  assert.equal((await plans.json()).planos.length, 3);
  assert.equal((await local.get("/api/projects")).status, 503);
  assert.equal((await local.get("/api/desconhecida")).status, 404);
});

test("arquivos privados não são publicados pelo servidor Express", async t => {
  const local = await localServer(t);
  for (const pathname of ["/.env", "/server.js", "/package.json", "/DataBase/projetos.db"]) {
    assert.equal((await local.get(pathname)).status, 404, pathname);
  }
});

test("geração local recusa origem externa, entradas inválidas e corpo grande antes da API", async t => {
  const local = await localServer(t);
  assert.equal((await local.post(undefined, { Origin: "https://externo.example" })).status, 403);
  assert.equal((await local.post(null)).status, 400);
  assert.equal((await local.post({ descricao: "abc" })).status, 400);
  assert.equal((await local.post({ descricao: "a".repeat(501) })).status, 400);
  assert.equal((await local.post("{invalido")).status, 400);
  assert.equal((await local.post("texto", { "Content-Type": "text/plain" })).status, 415);
  assert.equal((await local.post("{}", { "Content-Type": "application/json; charset=iso-8859-1" })).status, 415);
  assert.equal((await local.post("{}", { "Content-Encoding": "unsupported" })).status, 415);
  assert.equal((await local.post({ descricao: "á".repeat(3000) })).status, 413);
  assert.equal((await local.get("/gerar")).status, 405);
  assert.equal(local.calls.length, 0);
});

test("geração exige ativação, configuração e token Turnstile", async t => {
  for (const env of [{ ENABLE_GENERATION: "false" }, { GEMINI_API_KEY: " " }, { TURNSTILE_SECRET_KEY: "" }]) {
    const local = await localServer(t, { env });
    assert.equal((await local.post()).status, 503);
    assert.equal(local.calls.length, 0);
  }
  const local = await localServer(t);
  assert.equal((await local.post({ descricao: "Uma página de teste" })).status, 403);
  assert.equal(local.calls.length, 0);
});

test("Turnstile de outro hostname impede o consumo da API Gemini", async t => {
  const local = await localServer(t, { network: () => Response.json({ success: true, hostname: "externo.example" }) });
  assert.equal((await local.post()).status, 403);
  assert.equal(local.calls.length, 1);
});

test("geração retorna HTML completo e remove Markdown sem incluir pensamentos", async t => {
  const local = await localServer(t, { network: url => url.includes("siteverify")
    ? Response.json({ success: true, hostname: "127.0.0.1" })
    : Response.json({ candidates: [{ finishReason: "STOP", content: { parts: [
      { thought: true, text: "Raciocínio interno" }, { text: "```html\n" + HTML + "\n```" }
    ] } }] }) });
  const response = await local.post();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { codigo: HTML });
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(local.calls.length, 2);
});

test("indisponibilidade do modelo principal usa outro Gemini e entrega a página", async t => {
  const local = await localServer(t, { network: url => {
    if (url.includes('siteverify')) return Response.json({ success: true, hostname: '127.0.0.1' });
    if (url.includes('/gemini-2.5-flash:')) return Response.json({ error: { status: 'UNAVAILABLE' } }, { status: 503 });
    return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: HTML }] } }] });
  } });
  const response = await local.post();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { codigo: HTML });
  assert.equal(local.calls.length, 3);
  assert.match(local.calls[1].url, /gemini-2\.5-flash:generateContent$/);
  assert.match(local.calls[2].url, /gemini-3\.5-flash-lite:generateContent$/);
  const primary = JSON.parse(local.calls[1].options.body);
  const fallback = JSON.parse(local.calls[2].options.body);
  assert.deepEqual(fallback.contents, primary.contents);
  assert.deepEqual(fallback.generationConfig.thinkingConfig, { thinkingLevel: 'MINIMAL' });
  assert.equal('temperature' in fallback.generationConfig, false);
});

test("erros, resposta malformada e truncamento do Gemini não geram páginas de sucesso", async t => {
  const cases = [
    [() => new Response("limite", { status: 429 }), 429],
    [() => new Response("erro interno", { status: 500 }), 502],
    [() => new Response("<html>Erro</html>"), 502],
    [() => Response.json(null), 502],
    [() => Response.json({ candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [{ text: HTML }] } }] }), 502],
    [() => Response.json({ candidates: [{ content: { parts: [{ text: "<html><body>incompleto" }] } }] }), 502]
  ];
  for (const [reply, status] of cases) {
    const local = await localServer(t, { network: url => url.includes("siteverify")
      ? Response.json({ success: true, hostname: "127.0.0.1" }) : reply() });
    assert.equal((await local.post()).status, status);
  }
});

test("timeout externo retorna erro HTTP 504", async t => {
  const local = await localServer(t, { network: () => { throw new DOMException("tempo esgotado", "TimeoutError"); } });
  assert.equal((await local.post()).status, 504);
});

test("modo local usa Siteverify com secret de teste e contrato dummy sem depender da chave de produção", async t => {
  const local = await localServer(t, {
    env: { TURNSTILE_TEST_MODE: 'true', TURNSTILE_SECRET_KEY: '' },
    network: url => url.includes('siteverify')
      ? Response.json({ success: true, hostname: 'example.com' })
      : Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: HTML }] } }] })
  });
  assert.equal((await local.post({ descricao: 'Site de teste local', turnstileToken: 'XXXX.DUMMY.TOKEN.XXXX' })).status, 200);
  assert.equal(local.calls.length, 2);
  assert.equal(new URLSearchParams(local.calls[0].options.body).get('secret'), '1x0000000000000000000000000000000AA');
});

test('falhas Gemini retornam diagnóstico acionável sem expor mensagem ou detalhes externos', async t => {
  const cases = [
    [400, 'API_KEY_INVALID', 'GEMINI_API_KEY_INVALID', /GEMINI_API_KEY/],
    [401, undefined, 'GEMINI_API_KEY_INVALID', /GEMINI_API_KEY/],
    [403, undefined, 'GEMINI_PERMISSION_DENIED', /permissões/],
    [402, undefined, 'GEMINI_BILLING_REQUIRED', /créditos/],
    [404, undefined, 'GEMINI_MODEL_UNAVAILABLE', /modelo/],
    [429, undefined, 'GEMINI_QUOTA_EXCEEDED', /cota/],
    [400, undefined, 'GEMINI_REQUEST_INVALID', /parâmetros/],
    [503, undefined, 'GEMINI_UNAVAILABLE', /indisponível/]
  ];
  for (const [httpStatus, reason, code, message] of cases) {
    const local = await localServer(t, { network: url => url.includes('siteverify')
      ? Response.json({ success: true, hostname: '127.0.0.1' })
      : Response.json({ error: { message: 'DADO-PRIVADO-SIMULADO', details: [{ reason, secret: 'DADO-PRIVADO-SIMULADO' }] } }, { status: httpStatus }) });
    const response = await local.post();
    const body = await response.json();
    assert.equal(response.status, httpStatus === 429 ? 429 : 502);
    assert.equal(body.codigo, code);
    assert.match(body.erro, message);
    assert.doesNotMatch(JSON.stringify(body), /DADO-PRIVADO-SIMULADO/);
    assert.equal(local.calls.length, httpStatus === 503 ? 3 : 2);
  }
});

test('erro de permissão de rede identifica o serviço sem revelar detalhes internos', async t => {
  for (const blockedService of ['turnstile', 'gemini']) {
    const local = await localServer(t, { network: url => {
      if (url.includes('siteverify') && blockedService === 'gemini') return Response.json({ success: true, hostname: '127.0.0.1' });
      throw new TypeError('fetch failed DADO-PRIVADO-SIMULADO', { cause: Object.assign(new Error('interno'), { code: 'EACCES' }) });
    } });
    const response = await local.post();
    const body = await response.json();
    assert.equal(response.status, 502);
    assert.equal(body.codigo, 'UPSTREAM_NETWORK_ERROR');
    assert.match(body.erro, blockedService === 'gemini' ? /Google Gemini/ : /Cloudflare Turnstile/);
    assert.doesNotMatch(JSON.stringify(body), /DADO-PRIVADO-SIMULADO|EACCES/);
  }
});
