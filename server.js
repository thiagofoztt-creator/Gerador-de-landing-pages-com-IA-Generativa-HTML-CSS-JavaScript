import express from "express";
import "./env.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { rateLimit } from "express-rate-limit";
import { PLANOS } from "./worker/billing/plans.js";
import { isLoopbackHostname, turnstileConfig, validTurnstileResult } from "./worker/turnstile-config.js";
import { geminiErrorResponse, externalServiceError } from "./services/geminiErrors.js";
import { generateGeminiContent } from "./services/geminiHttp.js";
import { GEMINI_MODEL, GEMINI_FALLBACK_MODEL, geminiGenerationConfig } from "./services/geminiConfig.js";

const raiz = path.dirname(fileURLToPath(import.meta.url));
const MODELO = GEMINI_MODEL;
const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

// O servidor Express atende desenvolvimento local; D1 e Durable Objects usam npm run dev.
export function createApp({ env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const app = express();
  app.disable("x-powered-by");
  app.use((req, res, next) => {
    res.set("X-Content-Type-Options", "nosniff");
    if (req.path === "/gerar" || req.path.startsWith("/api/")) res.set("Cache-Control", "no-store");
    next();
  });
  app.use(express.json({ limit: "4kb" }));

  app.get("/api/plans", (req, res) => res.json({
    status: "pre_lancamento", checkoutDisponivel: false, planos: PLANOS
  }));
  app.use(["/api/auth", "/api/projects"], (req, res) => res.status(503).json({
    erro: "Este recurso usa o Cloudflare Worker. Inicie com npm run dev."
  }));
  app.use("/api", (req, res) => res.status(404).json({ erro: "Rota não encontrada." }));

  const limiteGeracao = rateLimit({
    windowMs: 60 * 1000,
    limit: 20,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { erro: "Limite de solicitações atingido. Tente novamente mais tarde." }
  });

  app.post("/gerar", limiteGeracao, async (req, res) => {
    let service = 'turnstile';
    try {
      if (req.get("Origin") !== `${req.protocol}://${req.get("host")}`) {
        return res.status(403).json({ erro: "Origem não autorizada." });
      }
      if (!req.is("application/json")) return res.status(415).json({ erro: "Envie um JSON válido." });
      const descricao = req.body?.descricao;
      if (typeof descricao !== "string" || descricao.trim().length < 5 || descricao.trim().length > 500) {
        return res.status(400).json({ erro: "A descrição deve conter entre 5 e 500 caracteres." });
      }
      if (env.ENABLE_GENERATION !== "true") {
        return res.status(503).json({ erro: "Geração temporariamente desativada." });
      }
      const apiKey = env.GEMINI_API_KEY?.trim();
      const hostname = new URL(req.get("Origin")).hostname;
      const turnstile = turnstileConfig(env, hostname);
      if (turnstile.testMode && !isLoopbackHostname(req.socket.remoteAddress?.replace(/^::ffff:/, ''))) {
        return res.status(403).json({ erro: "Modo de teste disponível somente no computador local." });
      }
      const turnstileSecret = turnstile.secret;
      if (!apiKey || !turnstileSecret) return res.status(503).json({ erro: "Serviço de IA ou verificação não configurado." });
      const turnstileToken = req.body?.turnstileToken;
      if (typeof turnstileToken !== "string" || !turnstileToken.trim() || turnstileToken.length > 2048) {
        return res.status(403).json({ erro: "Verificação de segurança obrigatória." });
      }
      const verificacao = await fetchImpl(SITEVERIFY_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ secret: turnstileSecret, response: turnstileToken }),
        signal: AbortSignal.timeout(10000)
      });
      let desafio;
      try { desafio = await verificacao.json(); } catch { /* Resposta inválida será rejeitada. */ }
      if (!verificacao.ok) return res.status(502).json({ erro: "Não foi possível verificar o Turnstile." });
      if (!validTurnstileResult(desafio, { hostname, testMode: turnstile.testMode })) {
        return res.status(403).json({ erro: "Verificação de segurança inválida ou expirada." });
      }

      const prompt = `Você é um desenvolvedor frontend e designer UI/UX experiente.
Crie uma landing page profissional, moderna e responsiva, com header, hero, cards, botões e footer.
Retorne somente um documento HTML completo, com CSS dentro de <style>.
Não utilize JavaScript, scripts, iframes, imagens ou recursos externos, nem blocos Markdown.
Utilize gradientes e elementos visuais em CSS.
DESCRIÇÃO DO USUÁRIO:
${descricao.trim()}`;
      service = 'gemini';
      const { response: resposta } = await generateGeminiContent({
        apiKey,
        model: GEMINI_MODEL,
        fallbackModel: GEMINI_FALLBACK_MODEL,
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: model => geminiGenerationConfig(model),
        fetchImpl
      });
      if (!resposta.ok) {
        const payload = await resposta.json().catch(() => null);
        const { status, ...body } = geminiErrorResponse(resposta.status, payload);
        return res.status(status).json(body);
      }
      let dados;
      try { dados = await resposta.json(); } catch {
        return res.status(502).json({ erro: "A IA enviou uma resposta inválida." });
      }
      const candidato = dados?.candidates?.[0];
      if (dados?.promptFeedback?.blockReason || (candidato?.finishReason && candidato.finishReason !== "STOP")) {
        return res.status(502).json({ erro: "A IA não concluiu a geração da página." });
      }
      const partes = candidato?.content?.parts;
      const codigo = (Array.isArray(partes) ? partes : [])
        .filter(parte => !parte.thought && typeof parte.text === "string")
        .map(parte => parte.text).join("").trim()
        .replace(/^```(?:html)?\s*/i, "").replace(/\s*```$/, "").trim();
      if (!/<html[\s>]/i.test(codigo) || !/<\/body\s*>/i.test(codigo) || !/<\/html\s*>/i.test(codigo)) {
        return res.status(502).json({ erro: "A IA não retornou uma página HTML completa." });
      }
      return res.json({ codigo });
    } catch (erro) {
      const { status, ...body } = externalServiceError(erro, service);
      return res.status(status).json(body);
    }
  });
  app.all("/gerar", (req, res) => res.status(405).set("Allow", "POST").json({ erro: "Método não permitido." }));

  app.use(express.static(path.join(raiz, "public"), { dotfiles: "deny" }));
  app.use((req, res) => res.status(404).json({ erro: "Rota não encontrada." }));
  app.use((erro, req, res, next) => {
    if (erro.type === "entity.too.large") return res.status(413).json({ erro: "Solicitação muito grande." });
    if (erro.type === "entity.parse.failed") return res.status(400).json({ erro: "JSON inválido." });
    if (erro.status === 415) return res.status(415).json({ erro: "Codificação de conteúdo não suportada." });
    return res.status(500).json({ erro: "Erro interno do servidor." });
  });
  return app;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = process.env.PORT || 3000;
  const host = process.env.HOST || "127.0.0.1";
  createApp().listen(port, host, () => {
    console.log(`Servidor disponível em http://${host}:${port}`);
    console.log(`Modelo configurado: ${MODELO}`);
  });
}
