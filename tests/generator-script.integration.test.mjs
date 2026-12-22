import { afterEach, describe, expect, it, vi } from "vitest";

class FakeElement {
  constructor(tag = "div") {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.listeners = {};
    this.attrs = {};
    this.dataset = {};
    this.style = {};
    this.hidden = false;
    this.disabled = false;
    this.value = "";
    this.textContent = "";
    this.srcdoc = "";
    this.classList = { toggle: vi.fn() };
    this.focus = vi.fn();
    this.scrollIntoView = vi.fn();
  }

  addEventListener(type, handler) {
    (this.listeners[type] ??= []).push(handler);
  }

  async fire(type, details = {}) {
    const event = {
      currentTarget: this,
      preventDefault: vi.fn(),
      ...details
    };
    for (const handler of this.listeners[type] ?? []) await handler(event);
    return event;
  }

  click() {
    return this.fire("click");
  }

  append(...children) {
    this.children.push(...children);
  }

  appendChild(child) {
    this.append(child);
  }

  replaceChildren(...children) {
    this.children = [...children];
  }

  setAttribute(name, value) {
    this.attrs[name] = String(value);
  }

  getAttribute(name) {
    return this.attrs[name] ?? null;
  }

  querySelectorAll(selector) {
    return selector === "a" ? this.links ?? [] : [];
  }

  remove() {
    this.removed = true;
  }
}

function setup(options = {}) {
  const ids = options.ids ?? [
    "btnGerar", "prompt", "status", "resultado", "preview", "prompt-count",
    "download-site", "generate-label", "menu-toggle", "mobile-menu"
  ];
  const nodes = new Map(ids.map(id => [id, new FakeElement()]));
  if (nodes.has("mobile-menu")) {
    nodes.get("mobile-menu").links = (options.menuLinks ?? []).map(() => new FakeElement("a"));
  }
  const body = new FakeElement("body");
  const suggestions = (options.prompts ?? []).map(prompt => {
    const element = new FakeElement("button");
    element.dataset.prompt = prompt;
    return element;
  });
  const document = {
    readyState: options.readyState,
    body,
    addEventListener: vi.fn(),
    getElementById: id => nodes.get(id) ?? null,
    createElement: tag => new FakeElement(tag),
    querySelectorAll: selector => selector === "[data-prompt]" ? suggestions : []
  };
  const windowListeners = {};
  const location = { hostname: options.hostname ?? "example.test", assign: vi.fn() };
  const window = {
    location,
    turnstile: options.turnstile,
    thiagoTurnstileErrorMessage: options.turnstileError,
    addEventListener: (type, handler) => (windowListeners[type] ??= []).push(handler),
    matchMedia: vi.fn(() => ({ matches: Boolean(options.reduceMotion) }))
  };
  const sessionStorage = options.sessionStorage ?? {
    setItem: vi.fn(),
    getItem: vi.fn(),
    removeItem: vi.fn()
  };
  class FakeURL extends URL {}
  FakeURL.createObjectURL = options.createObjectURL === false
    ? undefined
    : options.createObjectURL ?? vi.fn(() => "blob:test");
  FakeURL.revokeObjectURL = vi.fn();
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", window);
  vi.stubGlobal("sessionStorage", sessionStorage);
  vi.stubGlobal("setTimeout", vi.fn());
  vi.stubGlobal("URL", FakeURL);
  return { body, document, location, nodes, sessionStorage, suggestions, window, windowListeners };
}

async function initialize(options) {
  vi.resetModules();
  const ui = setup(options);
  await import("../public/js/script.js");
  const ready = ui.document.addEventListener.mock.calls
    .find(([event]) => event === "DOMContentLoaded")?.[1];
  if (ready) ready();
  return ui;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("gerador principal: inicialização e interações", () => {
  it("inicializa imediatamente, atualiza contador, sugestões e fecha o menu acessível", async () => {
    const ui = await initialize({
      readyState: "complete",
      prompts: ["x".repeat(510)],
      menuLinks: ["/"],
      turnstile: { getResponse: vi.fn(() => "token"), reset: vi.fn() }
    });
    const prompt = ui.nodes.get("prompt");
    const menuButton = ui.nodes.get("menu-toggle");
    const menu = ui.nodes.get("mobile-menu");
    const link = menu.links[0];

    expect(ui.document.addEventListener).not.toHaveBeenCalled();
    expect(ui.nodes.get("preview").attrs.sandbox).toBe("");
    expect(ui.nodes.get("prompt-count").textContent).toBe("0");

    prompt.value = "abc";
    await prompt.fire("input");
    expect(ui.nodes.get("prompt-count").textContent).toBe("3");
    await ui.suggestions[0].fire("click");
    expect(prompt.value).toHaveLength(500);
    expect(ui.nodes.get("prompt-count").textContent).toBe("500");
    expect(prompt.focus).toHaveBeenCalled();

    menu.hidden = true;
    await menuButton.fire("click");
    expect(menu.hidden).toBe(false);
    expect(menuButton.attrs["aria-expanded"]).toBe("true");
    expect(menuButton.attrs["aria-label"]).toBe("Fechar menu");
    await link.fire("click");
    expect(menu.hidden).toBe(true);
    expect(menuButton.attrs["aria-label"]).toBe("Abrir menu");
    await menuButton.fire("click");
    for (const handler of ui.windowListeners.keydown) await handler({ key: "Escape" });
    expect(menu.hidden).toBe(true);
  });

  it("trata DOM incompleto e requisitos do formulário sem enviar requisições", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const missing = await initialize({ ids: ["btnGerar"] });
    expect(error).toHaveBeenCalledWith("Elementos da interface não encontrados.");

    const ui = await initialize({ turnstile: undefined, turnstileError: "Turnstile indisponível" });
    const button = ui.nodes.get("btnGerar");
    const prompt = ui.nodes.get("prompt");
    vi.stubGlobal("fetch", vi.fn());
    prompt.value = "abc";
    await button.fire("click");
    expect(ui.nodes.get("status").textContent).toContain("entre 5 e 500");
    prompt.value = "a".repeat(501);
    await button.fire("click");
    expect(ui.nodes.get("status").textContent).toContain("entre 5 e 500");
    prompt.value = "Uma descrição válida para a página";
    await button.fire("click");
    expect(ui.nodes.get("status").textContent).toContain("não carregou");
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(missing.nodes.get("btnGerar")).toBeTruthy();
  });

  it("valida Turnstile ausente, exceção e token vazio sem iniciar geração", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const ui = await initialize({
      turnstile: { getResponse: vi.fn(() => { throw new Error("widget quebrado"); }) },
      turnstileError: "Valide o captcha"
    });
    ui.nodes.get("prompt").value = "Descrição válida para uma página";
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);

    await ui.nodes.get("btnGerar").fire("click");
    expect(ui.nodes.get("status").textContent).toBe("Valide o captcha");
    expect(error).toHaveBeenCalledWith("Erro no Turnstile:", expect.any(Error));
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([400, 401, 403, 429, 500])("mostra a mensagem da API para HTTP %s e restaura controles", async status => {
    const turnstile = { getResponse: vi.fn(() => "token"), reset: vi.fn() };
    const ui = await initialize({ turnstile, prompts: ["prompt sugerido"] });
    const fetcher = vi.fn(async () => Response.json(
      { erro: `Falha ${status}` },
      { status }
    ));
    vi.stubGlobal("fetch", fetcher);
    ui.nodes.get("prompt").value = "Descrição válida para uma página";

    await ui.nodes.get("btnGerar").fire("click");

    expect(ui.nodes.get("status").textContent).toContain(`Falha ${status}`);
    expect(ui.nodes.get("status").attrs["data-state"]).toBe("error");
    expect(ui.nodes.get("btnGerar").disabled).toBe(false);
    expect(ui.nodes.get("prompt").readOnly).toBe(false);
    expect(ui.nodes.get("generate-label").textContent).toBe("Gerar minha página");
    expect(ui.nodes.get("btnGerar").attrs["aria-busy"]).toBe("false");
    expect(ui.suggestions[0].disabled).toBe(false);
    expect(turnstile.reset).toHaveBeenCalledOnce();
  });

  it("trata formatos inválidos, erros genéricos, timeout e cancelamento preservando a prévia", async () => {
    const turnstile = {
      getResponse: vi.fn(() => "token"),
      reset: vi.fn(() => { throw new Error("reset falhou"); })
    };
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const ui = await initialize({ turnstile, hostname: "localhost" });
    ui.nodes.get("prompt").value = "Descrição válida para uma página";
    ui.nodes.get("preview").srcdoc = "<h1>Anterior</h1>";
    const timeout = new DOMException("tempo esgotado", "TimeoutError");
    const aborted = new DOMException("cancelada", "AbortError");
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response("<html>", { status: 404 }))
      .mockResolvedValueOnce(new Response("<html>", {
        status: 500, headers: { "content-type": "text/html" }
      }))
      .mockResolvedValueOnce(new Response("{", { headers: { "content-type": "application/json" } }))
      .mockResolvedValueOnce(Response.json({ aviso: "sem erro" }, { status: 500 }))
      .mockResolvedValueOnce(Response.json({ codigo: " " }))
      .mockRejectedValueOnce(timeout)
      .mockRejectedValueOnce(aborted);
    vi.stubGlobal("fetch", fetcher);

    for (const expected of [
      "servidor local não oferece a API",
      "resposta inesperada",
      "JSON inválido",
      "Não foi possível criar",
      "código válido",
      "tempo esgotado",
      "cancelada"
    ]) {
      await ui.nodes.get("btnGerar").fire("click");
      expect(ui.nodes.get("status").textContent).toContain(expected);
      expect(ui.nodes.get("status").textContent).toContain("página anterior foi preservada");
      expect(ui.nodes.get("preview").srcdoc).toBe("<h1>Anterior</h1>");
    }
    expect(log).toHaveBeenCalled();
    expect(ui.nodes.get("resultado").style.display).not.toBe("none");
  });

  it("processa sucesso com estado de carregamento, ignora cliques simultâneos e aplica redução de movimento", async () => {
    const turnstile = { getResponse: vi.fn(() => "token"), reset: vi.fn() };
    const ui = await initialize({ turnstile, prompts: ["Outra descrição"], reduceMotion: true });
    ui.nodes.get("prompt").value = "Descrição válida para uma página";
    let resolveFetch;
    const fetcher = vi.fn(() => new Promise(resolve => { resolveFetch = resolve; }));
    vi.stubGlobal("fetch", fetcher);

    const pending = ui.nodes.get("btnGerar").fire("click");
    expect(ui.nodes.get("status").attrs["data-state"]).toBe("loading");
    expect(ui.nodes.get("btnGerar").disabled).toBe(true);
    expect(ui.nodes.get("generate-label").textContent).toBe("Criando sua página...");
    expect(ui.suggestions[0].disabled).toBe(true);
    await ui.suggestions[0].fire("click");
    await ui.nodes.get("btnGerar").fire("click");
    expect(ui.nodes.get("prompt").value).toBe("Descrição válida para uma página");
    expect(fetcher).toHaveBeenCalledOnce();

    resolveFetch(Response.json({ codigo: "<html><body>Pronta</body></html>" }));
    await pending;
    expect(ui.nodes.get("preview").srcdoc).toContain("Pronta");
    expect(ui.nodes.get("resultado").style.display).toBe("block");
    expect(ui.nodes.get("resultado").children[0].hidden).toBe(false);
    expect(ui.nodes.get("resultado").scrollIntoView).toHaveBeenCalledWith({
      behavior: "auto",
      block: "start"
    });
    expect(ui.nodes.get("status").attrs["data-state"]).toBe("success");
    expect(ui.suggestions[0].disabled).toBe(false);
  });

  it("abre o editor com armazenamento válido e informa falha de armazenamento", async () => {
    const ui = await initialize({
      turnstile: { getResponse: vi.fn(() => "token"), reset: vi.fn() },
      sessionStorage: { setItem: vi.fn(() => { throw new Error("quota"); }) }
    });
    ui.nodes.get("prompt").value = "Descrição válida para uma página";
    vi.stubGlobal("fetch", vi.fn(async () =>
      Response.json({ codigo: "<html><body>Pronta</body></html>" })
    ));
    await ui.nodes.get("btnGerar").fire("click");
    await ui.nodes.get("resultado").children[0].fire("click");
    expect(ui.nodes.get("status").textContent).toContain("Armazenamento indisponível");
    expect(ui.location.assign).not.toHaveBeenCalled();
  });

  it("baixa HTML com limpeza do objeto e apresenta falhas de suporte e exportação", async () => {
    const ui = await initialize({
      turnstile: { getResponse: vi.fn(() => "token"), reset: vi.fn() },
      createObjectURL: false
    });
    const download = ui.nodes.get("download-site");
    ui.nodes.get("preview").srcdoc = "<html>exportável</html>";
    await download.fire("click");
    expect(ui.nodes.get("status").textContent).toContain("download não está disponível");

    const createUrl = vi.fn(() => "blob:test");
    const revokeUrl = vi.fn();
    class DownloadURL extends URL {}
    DownloadURL.createObjectURL = createUrl;
    DownloadURL.revokeObjectURL = revokeUrl;
    vi.stubGlobal("URL", DownloadURL);
    await download.fire("click");
    expect(ui.body.children.at(-1).download).toBe("meu-site.html");
    expect(ui.body.children.at(-1).removed).toBe(true);
    expect(ui.nodes.get("status").attrs["data-state"]).toBe("success");
    expect(globalThis.setTimeout).toHaveBeenCalledOnce();

    vi.stubGlobal("setTimeout", undefined);
    await download.fire("click");
    expect(revokeUrl).toHaveBeenCalledOnce();

    class BrokenDownloadURL extends URL {}
    BrokenDownloadURL.createObjectURL = () => { throw new Error("blob falhou"); };
    BrokenDownloadURL.revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", BrokenDownloadURL);
    await download.fire("click");
    expect(ui.nodes.get("status").textContent).toContain("Não foi possível baixar");
  });

  it("aciona geração por Ctrl/Command+Enter, mas não por Enter simples", async () => {
    const ui = await initialize({
      turnstile: { getResponse: vi.fn(() => "token"), reset: vi.fn() }
    });
    ui.nodes.get("prompt").value = "Descrição válida para uma página";
    const fetcher = vi.fn(async () => Response.json({ codigo: "<main>ok</main>" }));
    vi.stubGlobal("fetch", fetcher);
    const plainEnter = await ui.nodes.get("prompt").fire("keydown", {
      key: "Enter", ctrlKey: false, metaKey: false
    });
    expect(plainEnter.preventDefault).not.toHaveBeenCalled();
    await ui.nodes.get("prompt").fire("keydown", { key: "Enter", ctrlKey: true });
    expect(fetcher).toHaveBeenCalledOnce();
  });
});
