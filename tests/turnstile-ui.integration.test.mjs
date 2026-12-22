import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TURNSTILE_TEST_SECRET,
  isLoopbackHostname,
  turnstileConfig,
  validTurnstileResult
} from "../worker/turnstile-config.js";

async function runWidget({ hostname = "example.test", width = 300, widgets = [{}], hasStatus = true } = {}) {
  const attributes = {};
  const widgetElements = widgets.map(() => ({
    clientWidth: width,
    setAttribute: (name, value) => { attributes[name] = value; }
  }));
  const scripts = [];
  const status = { textContent: "" };
  const window = { location: { hostname } };
  const document = {
    querySelectorAll: () => widgetElements,
    getElementById: id => hasStatus && id === "status" ? status : null,
    createElement: () => ({}),
    head: { appendChild: script => scripts.push(script) }
  };
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  await import("../public/js/turnstile.js");
  return { attributes, scripts, status, window };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("configuração Turnstile e callbacks da interface", () => {
  it("distingue modo local, segredos ausentes e resultados inválidos", () => {
    expect(isLoopbackHostname("localhost")).toBe(true);
    expect(isLoopbackHostname("public.example")).toBe(false);
    expect(turnstileConfig({}, "localhost")).toEqual({ testMode: false, secret: undefined });
    expect(turnstileConfig({
      TURNSTILE_TEST_MODE: "true",
      TURNSTILE_SECRET_KEY: ` ${TURNSTILE_TEST_SECRET} `
    }, "localhost")).toEqual({ testMode: true, secret: TURNSTILE_TEST_SECRET });
    expect(turnstileConfig({
      TURNSTILE_TEST_MODE: "true",
      TURNSTILE_SECRET_KEY: " real-secret "
    }, "public.example")).toEqual({ testMode: false, secret: "real-secret" });
    expect(turnstileConfig({
      TURNSTILE_SECRET_KEY: TURNSTILE_TEST_SECRET
    }, "public.example").secret).toBe("");
    expect(validTurnstileResult(null, {
      hostname: "localhost", testMode: true
    })).toBe(false);
    expect(validTurnstileResult({
      success: true, hostname: "wrong.example"
    }, { hostname: "localhost", testMode: true })).toBe(false);
    expect(validTurnstileResult({
      success: true, hostname: "example.com"
    }, { hostname: "localhost", testMode: false })).toBe(false);
    expect(validTurnstileResult({
      success: true, hostname: "public.example", action: "wrong"
    }, { hostname: "public.example", testMode: false, action: "login" })).toBe(false);
    expect(validTurnstileResult({
      success: true, hostname: "public.example"
    }, { hostname: "public.example", testMode: false })).toBe(true);
  });

  it("não carrega script sem widget e cobre erros, sucesso, expiração e layout compacto", async () => {
    const empty = await runWidget({ widgets: [] });
    expect(empty.scripts).toHaveLength(0);
    expect(empty.window.thiagoTurnstileError).toBeUndefined();

    vi.resetModules();
    const local = await runWidget({ hostname: "127.0.0.1", width: 280 });
    expect(local.attributes).toMatchObject({
      "data-sitekey": "1x00000000000000000000AA",
      "data-size": "compact",
      "data-error-callback": "thiagoTurnstileError",
      "data-callback": "thiagoTurnstileSuccess",
      "data-expired-callback": "thiagoTurnstileExpired"
    });
    expect(local.status.textContent).toContain("teste local");
    for (const code of ["110100", "110110"]) {
      local.window.thiagoTurnstileError(code);
      expect(local.status.textContent).toContain("chave pública");
    }
    local.window.thiagoTurnstileError("unknown");
    expect(local.status.textContent).toContain("verificação de segurança falhou");
    local.window.thiagoTurnstileSuccess();
    expect(local.status.textContent).toBe("");
    local.window.thiagoTurnstileError("network");
    local.status.textContent = "Outra mensagem";
    local.window.thiagoTurnstileSuccess();
    expect(local.status.textContent).toBe("Outra mensagem");
    local.window.thiagoTurnstileExpired();
    expect(local.status.textContent).toContain("expirou");
    local.scripts[0].onerror();
    expect(local.status.textContent).toContain("challenges.cloudflare.com");

    vi.resetModules();
    const noStatus = await runWidget({ hostname: "public.example", width: 0, hasStatus: false });
    expect(noStatus.attributes["data-sitekey"]).toBeUndefined();
    expect(noStatus.attributes["data-size"]).toBeUndefined();
    noStatus.window.thiagoTurnstileExpired();
    expect(noStatus.scripts).toHaveLength(1);
  });
});
