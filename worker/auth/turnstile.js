import { turnstileConfig, validTurnstileResult } from "../turnstile-config.js";
export async function validateAuthTurnstile(
  request,
  env,
  token,
  expectedAction = "register"
) {
  const hostname = new URL(request.url).hostname;
  const config = turnstileConfig(env, hostname);
  if (!config.secret) {
    console.error("Turnstile de autenticação não configurado.");
    return false;
  }

  if (
    typeof token !== "string" ||
    token.length === 0 ||
    token.length > 2048
  ) {
    return false;
  }

  try {
    const response = await fetch(
      "https://challenges.cloudflare.com/turnstile/v0/siteverify",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          secret: config.secret,
          response: token,
          remoteip:
            request.headers.get("CF-Connecting-IP") ||
            undefined
        }),
        signal: AbortSignal.timeout(10000)
      }
    );

    if (!response.ok) return false;

    const result = await response.json();

    return validTurnstileResult(result, { hostname, testMode: config.testMode, action: expectedAction });
  } catch (error) {
    console.error("Falha na validação do Turnstile.");
    return false;
  }
}
