
import { afterEach, describe, expect, it, vi } from "vitest";

class FakeElement {
  constructor(tag = "div") {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.listeners = {};
    this.dataset = {};
    this.style = {};
    this.value = "";
    this.textContent = "";
    this.srcdoc = "";
    const classes = new Set();
    this.classList = {
      toggle: vi.fn(name => {
        if (classes.has(name)) {
          classes.delete(name);
          return false;
        }
        classes.add(name);
        return true;
      })
    };
  }
  addEventListener(event, handler) {
    (this.listeners[event] ??= []).push(handler);
  }
  async fire(event) {
    for (const handler of this.listeners[event] ?? []) {
      await handler({ currentTarget: this });
    }
  }
  click() { return this.fire("click"); }
  append(...children) { this.children.push(...children); }
  appendChild(child) { this.append(child); }
  replaceChildren(...children) { this.children = [...children]; }
  setAttribute(key, value) { (this.attrs ??= {})[key] = value; }
  remove() { this.removed = true; }
  closest() { return null; }
}

function store(seed = {}) {
  const values = new Map(Object.entries(seed));
  return {
    values,
    getItem: vi.fn(key => values.has(key) ? values.get(key) : null),
    setItem: vi.fn((key, value) => values.set(key, String(value))),
    removeItem: vi.fn(key => values.delete(key))
  };
}

function setup(ids, opts = {}) {
  const nodes = new Map(ids.map(id => [id, new FakeElement()]));
  const body = new FakeElement("body");
  const devices = [new FakeElement("button"), new FakeElement("button")];
  devices[0].dataset.device = "desktop";
  devices[1].dataset.device = "mobile";
  const panel = new FakeElement();
  const workspace = new FakeElement();
  const history = { replaceState: vi.fn() };
  const document = {
    body,
    getElementById: id => nodes.get(id) ?? null,
    createElement: tag => new FakeElement(tag),
    addEventListener: vi.fn(),
    querySelectorAll: selector => selector === "[data-device]" ? devices : [],
    querySelector: selector =>
      selector === ".editor-panel" ? panel : selector === ".workspace" ? workspace : null
  };
  const local = store(opts.local);
  const session = store(opts.session);
  const location = { search: opts.search ?? "", assign: vi.fn() };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { location, history, turnstile: opts.turnstile });
  vi.stubGlobal("localStorage", local);
  vi.stubGlobal("sessionStorage", session);
  vi.stubGlobal("prompt", vi.fn());
  vi.stubGlobal("setTimeout", vi.fn());
  class FakeDOMParser {
    parseFromString(html) {
      const title = /<title>([^<]*)<\/title>/i.exec(html)?.[1] ?? "";
      const tags = Array.from(html.matchAll(/<(h1|h2|p|a|button|li)[^>]*>([^<]*)<\/\1>/gi))
        .map(m => {
          const el = new FakeElement(m[1]);
          el.textContent = m[2];
          return el;
        });
      const styles = [];
      return {
        title,
        body: { querySelectorAll: () => tags },
        head: { append: style => styles.push(style) },
        getElementById: id => styles.find(s => s.id === id),
        createElement: tag => new FakeElement(tag),
        documentElement: {
          get outerHTML() {
            let value = html;
            tags.forEach((tag, i) => {
              const matches = Array.from(value.matchAll(new RegExp("<" + tag.tagName + "[^>]*>[^<]*<\\/" + tag.tagName + ">", "gi")));
              if (matches[i]) value = value.replace(matches[i][0], "<" + tag.tagName.toLowerCase() + ">" + tag.textContent + "</" + tag.tagName.toLowerCase() + ">");
            });
            if (styles.length) value = value.replace("</head>", "<style>" + styles.map(s => s.textContent).join("") + "</style></head>");
            return value;
          }
        }
      };
    }
  }
  vi.stubGlobal("DOMParser", FakeDOMParser);
  return { nodes, document, local, session, location, history, devices, panel, workspace };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("JavaScript da interface: comportamento real com DOM isolado", () => {
  it("gerador exige captcha, valida descricao, processa sucesso e abre editor", async () => {
    const ui = setup(["btnGerar", "prompt", "status", "resultado", "preview"], {
      turnstile: { getResponse: vi.fn(() => "captcha-valido"), reset: vi.fn() }
    });
    ui.nodes.get("prompt").value = "abc";
    await import("../public/js/script.js");
    const callback = ui.document.addEventListener.mock.calls.find(([name]) => name === "DOMContentLoaded")?.[1];
    expect(callback).toBeTypeOf("function");
    callback();
    await ui.nodes.get("btnGerar").fire("click");
    expect(ui.nodes.get("status").textContent).toContain("entre 5 e 500");
    ui.nodes.get("prompt").value = "Criar landing page premium de software";
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ codigo: "<html><body>Gerado</body></html>" })));
    await ui.nodes.get("btnGerar").fire("click");
    expect(ui.nodes.get("preview").srcdoc).toContain("Gerado");
    expect(ui.nodes.get("status").textContent).toContain("Sua página está pronta");
    expect(ui.nodes.get("status").attrs["data-state"]).toBe("success");
    const edit = ui.nodes.get("resultado").children[0];
    expect(edit.hidden).toBe(false);
    await edit.fire("click");
    expect(ui.session.getItem("thiagoia-editor-html-v1")).toContain("Gerado");
    expect(ui.location.assign).toHaveBeenCalledWith("/editor.html");
  });

  it("gerador bloqueia captcha ausente, falhas JSON, falhas HTTP e HTML vazio", async () => {
    const captcha = { getResponse: vi.fn(() => ""), reset: vi.fn() };
    const ui = setup(["btnGerar", "prompt", "status", "resultado", "preview"], { turnstile: captcha });
    ui.nodes.get("prompt").value = "Uma landing page de exemplos";
    await import("../public/js/script.js");
    ui.document.addEventListener.mock.calls.find(([name]) => name === "DOMContentLoaded")[1]();
    await ui.nodes.get("btnGerar").fire("click");
    expect(ui.nodes.get("status").textContent).toContain("verificação de segurança");
    captcha.getResponse.mockReturnValue("valido");
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response("<html>", { status: 200, headers: { "Content-Type": "text/html" } }))
      .mockResolvedValueOnce(new Response("{", { headers: { "Content-Type": "application/json" } }))
      .mockResolvedValueOnce(Response.json({ erro: "Limite atingido" }, { status: 429 }))
      .mockResolvedValueOnce(Response.json({ codigo: "" }))
      .mockRejectedValueOnce(new Error("Indisponível"));
    vi.stubGlobal("fetch", fetcher);
    for (const expected of ["resposta inesperada", "JSON inválido", "Limite atingido",
      "não retornou código", "Indisponível"]) {
      await ui.nodes.get("btnGerar").fire("click");
      expect(ui.nodes.get("status").textContent).toContain(expected);
      expect(ui.nodes.get("btnGerar").disabled).toBe(false);
    }
    expect(captcha.reset).toHaveBeenCalledTimes(5);
  });

  it("listagem migra projeto legado, duplica, renomeia e protege exclusao", async () => {
    const projectHtml = "<html><head><title>Legado</title></head><body><h1>Site</h1></body></html>";
    const ui = setup(["projects", "message"], { local: {
      "thiagoia-editor-html-v1": projectHtml
    }});
    await import("../public/js/projetos.js");
    const projectsKey = "thiagoia-projects-v1";
    expect(JSON.parse(ui.local.getItem(projectsKey))).toHaveLength(1);
    const projectArea = ui.nodes.get("projects");
    let buttons = projectArea.children[0].children[3].children;
    expect(buttons.map(x => x.textContent)).toContain("Duplicar");
    await buttons[2].fire("click");
    expect(JSON.parse(ui.local.getItem(projectsKey))).toHaveLength(2);
    buttons = projectArea.children[0].children[3].children;
    vi.stubGlobal("prompt", vi.fn(() => "Nome Atualizado"));
    await buttons[1].fire("click");
    expect(JSON.parse(ui.local.getItem(projectsKey)).some(p => p.name === "Nome Atualizado")).toBe(true);
    buttons = projectArea.children[0].children[3].children;
    vi.stubGlobal("prompt", vi.fn(() => "nome incorreto"));
    await buttons[4].fire("click");
    expect(JSON.parse(ui.local.getItem(projectsKey))).toHaveLength(2);
  });

  it("lista vazia e dados locais corrompidos nao geram codigo perigoso", async () => {
    const ui = setup(["projects", "message"], { local: {
      "thiagoia-projects-v1": "{nao-json"
    }});
    await import("../public/js/projetos.js");
    expect(ui.nodes.get("projects").children[0].textContent).toContain("Nenhum projeto salvo");
  });

  it("preserva estruturas inválidas e recusa identificador legado sem fonte aleatória segura", async () => {
    const invalid = setup(["projects", "message"], { local: {
      "thiagoia-legacy-imported-v1": "yes",
      "thiagoia-projects-v1": JSON.stringify([null])
    } });
    await import("../public/js/projetos.js");
    expect(invalid.nodes.get("projects").children[0].textContent)
      .toContain("Nenhum projeto salvo pôde ser exibido");
    expect(invalid.local.getItem("thiagoia-projects-v1")).toBe("[null]");

    vi.resetModules();
    const legacy = setup(["projects", "message"], { local: {
      "thiagoia-editor-html-v1": "<html><head><title>Projeto legado</title></head></html>"
    } });
    vi.stubGlobal("crypto", {});
    await import("../public/js/projetos.js");
    expect(legacy.nodes.get("message").textContent)
      .toContain("Não foi possível ler os projetos");
    expect(legacy.local.getItem("thiagoia-editor-html-v1"))
      .toContain("Projeto legado");
  });

  it("usa UUID criptográfico alternativo e trata falhas de persistência na lista de projetos", async () => {
    const legacyHtml = "<html><head><title>Projeto legado</title></head><body></body></html>";
    const ui = setup(["projects", "message"], { local: {
      "thiagoia-editor-html-v1": legacyHtml
    } });
    const getRandomValues = vi.fn(bytes => {
      bytes.fill(1);
      return bytes;
    });
    vi.stubGlobal("crypto", { getRandomValues });
    await import("../public/js/projetos.js");
    const [project] = JSON.parse(ui.local.getItem("thiagoia-projects-v1"));
    expect(project.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(getRandomValues).toHaveBeenCalledOnce();

    ui.local.setItem.mockImplementation(() => { throw new Error("storage full"); });
    await ui.nodes.get("projects").children[0].children[3].children[2].fire("click");
    expect(ui.nodes.get("message").textContent).toContain("Não foi possível duplicar");
  });

  it("mantém lista intacta ao cancelar ações ou falhar gravação de renomeação e remoção", async () => {
    const project = {
      id: "p1",
      name: "Primeiro",
      html: "<html><body>Conteúdo</body></html>",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-02T00:00:00Z"
    };
    const ui = setup(["projects", "message"], { local: {
      "thiagoia-legacy-imported-v1": "yes",
      "thiagoia-projects-v1": JSON.stringify([project])
    } });
    await import("../public/js/projetos.js");
    let buttons = ui.nodes.get("projects").children[0].children[3].children;
    vi.stubGlobal("prompt", vi.fn(() => null));
    await buttons[1].fire("click");
    expect(ui.nodes.get("message").textContent).toBe("");
    await buttons[4].fire("click");
    expect(JSON.parse(ui.local.getItem("thiagoia-projects-v1"))).toHaveLength(1);

    vi.stubGlobal("prompt", vi.fn(() => "Novo nome válido"));
    ui.local.setItem.mockImplementation(() => { throw new Error("storage full"); });
    await buttons[1].fire("click");
    expect(ui.nodes.get("message").textContent).toContain("Não foi possível renomear");
    vi.stubGlobal("prompt", vi.fn(() => "Primeiro"));
    await buttons[4].fire("click");
    expect(ui.nodes.get("message").textContent).toContain("Não foi possível excluir");
  });

  it("editor sem projeto usa rascunho e salva somente o rascunho", async () => {
    const html = "<html><head></head><body><h1>Bem-vindo</h1><p>Conteudo</p></body></html>";
    const ui = setup([
      "code", "preview", "status", "element-choice", "element-text", "save",
      "refresh", "apply-text", "apply-colors", "color-primary", "color-background",
      "mode-code", "download"
    ], { session: { "thiagoia-editor-html-v1": html } });
    await import("../public/js/editor.js");
    expect(ui.nodes.get("code").value).toBe(html);
    expect(ui.session.getItem("thiagoia-editor-html-v1")).toBeNull();
    expect(ui.nodes.get("preview").attrs.sandbox).toBe("");
    expect(ui.nodes.get("element-choice").children).toHaveLength(2);
    ui.nodes.get("code").value = html;
    await ui.nodes.get("save").fire("click");
    expect(ui.local.getItem("thiagoia-editor-html-v1")).toBe(html);
    ui.nodes.get("color-primary").value = "#123456";
    ui.nodes.get("color-background").value = "#abcdef";
    await ui.nodes.get("apply-colors").fire("click");
    expect(ui.nodes.get("status").textContent).toContain("Cores aplicadas");
    await ui.nodes.get("apply-text").fire("click");
    expect(ui.nodes.get("status").textContent).toContain("Texto atualizado");
    await ui.devices[1].fire("click");
    expect(ui.nodes.get("preview").dataset.device).toBe("mobile");
    await ui.nodes.get("mode-code").fire("click");
    expect(ui.nodes.get("mode-code").textContent).toContain("Mostrar HTML");
  });

  it("editor nunca sobrescreve projeto ausente e bloqueia salvamento", async () => {
    const ui = setup(["code", "preview", "status", "element-choice", "element-text", "save"], {
      search: "?project=nao-existe", local: { "thiagoia-projects-v1": "[]" }
    });
    await import("../public/js/editor.js");
    expect(ui.nodes.get("save").disabled).toBe(true);
    expect(ui.nodes.get("code").readOnly).toBe(true);
    expect(ui.nodes.get("status").textContent).toContain("Projeto não encontrado");
    expect(ui.local.setItem).not.toHaveBeenCalled();
  });

  it("editor carrega e salva apenas o projeto selecionado", async () => {
    const html = "<html><head></head><body><h1>Projeto principal</h1></body></html>";
    const project = { id: "id-projeto", name: "Projeto principal", html };
    const another = { id: "outro", name: "Outro", html: "<html>Outro</html>" };
    const ui = setup(["code", "preview", "status", "element-choice", "element-text", "save"], {
      search: "?project=id-projeto", local: {
        "thiagoia-projects-v1": JSON.stringify([project, another])
      }
    });
    await import("../public/js/editor.js");
    expect(ui.nodes.get("code").value).toBe(html);
    ui.nodes.get("code").value = "<html><head></head><body><h1>Alterado</h1></body></html>";
    await ui.nodes.get("save").fire("click");
    const projects = JSON.parse(ui.local.getItem("thiagoia-projects-v1"));
    expect(projects[0].html).toContain("Alterado");
    expect(projects[1].html).toBe(another.html);
    expect(ui.nodes.get("status").textContent).toContain("somente neste projeto");
  });

  it("projetos validam renomeacao, exclusao e exportacao sem perder outras entradas", async () => {
    const project = { id: "p1", name: "Primeiro", html: "<html><body><h1>Primeiro</h1></body></html>",
      createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-02T00:00:00Z" };
    const other = { id: "p2", name: "Outro", html: "<html><body>Outro</body></html>",
      createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
    const ui = setup(["projects", "message"], { local: {
      "thiagoia-legacy-imported-v1": "yes",
      "thiagoia-projects-v1": JSON.stringify([project, other])
    } });
    const OriginalURL = globalThis.URL;
    class ObjectURL extends OriginalURL {}
    ObjectURL.createObjectURL = vi.fn(() => "blob:teste");
    ObjectURL.revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", ObjectURL);
    await import("../public/js/projetos.js");
    const area = ui.nodes.get("projects");
    const buttons = () => area.children[0].children[3].children;
    vi.stubGlobal("prompt", vi.fn(() => " "));
    await buttons()[1].fire("click");
    expect(ui.nodes.get("message").textContent).toContain("nome de 1 a 80");
    await buttons()[3].fire("click");
    expect(ObjectURL.createObjectURL).toHaveBeenCalledTimes(1);
    expect(ui.nodes.get("message").textContent).toContain("Download solicitado");
    vi.stubGlobal("prompt", vi.fn(() => "nao coincide"));
    await buttons()[4].fire("click");
    expect(JSON.parse(ui.local.getItem("thiagoia-projects-v1"))).toHaveLength(2);
    vi.stubGlobal("prompt", vi.fn(() => "Primeiro"));
    await buttons()[4].fire("click");
    expect(JSON.parse(ui.local.getItem("thiagoia-projects-v1"))).toHaveLength(1);
    expect(JSON.parse(ui.local.getItem("thiagoia-projects-v1"))[0].id).toBe("p2");
  });

  it("lista recusa backup sem codigo e nome muito grande", async () => {
    const project = { id: "vazio", name: "Vazio", html: "",
      createdAt: "2026-01-01T00:00:00Z" };
    const ui = setup(["projects", "message"], { local: {
      "thiagoia-legacy-imported-v1": "yes",
      "thiagoia-projects-v1": JSON.stringify([project])
    } });
    await import("../public/js/projetos.js");
    const buttons = ui.nodes.get("projects").children[0].children[3].children;
    await buttons[3].fire("click");
    expect(ui.nodes.get("message").textContent).toContain("não contém HTML");
    vi.stubGlobal("prompt", vi.fn(() => "x".repeat(81)));
    await buttons[1].fire("click");
    expect(ui.nodes.get("message").textContent).toContain("1 a 80");
  });

  it("editor trata rascunho vazio, campos invalidos e bloqueia download sem HTML", async () => {
    const ui = setup([
      "code", "preview", "status", "element-choice", "element-text",
      "save", "apply-text", "apply-colors", "color-primary", "color-background", "download"
    ]);
    await import("../public/js/editor.js");
    expect(ui.nodes.get("element-choice").children[0].textContent).toBe("Nenhum texto encontrado");
    await ui.nodes.get("apply-text").fire("click");
    expect(ui.nodes.get("status").textContent).toBe("Nenhum texto disponível.");
    await ui.nodes.get("save").fire("click");
    expect(ui.nodes.get("status").textContent).toBe("Não há um site para salvar.");
    await ui.nodes.get("download").fire("click");
    expect(ui.nodes.get("status").textContent).toBe("Não há código para baixar.");
    ui.nodes.get("code").value = "<html><body><h1>Site de exemplo</h1></body></html>";
    ui.nodes.get("color-primary").value = "vermelho";
    ui.nodes.get("color-background").value = "#ffffff";
    await ui.nodes.get("apply-colors").fire("click");
    expect(ui.nodes.get("status").textContent).toBe("Escolha cores válidas.");
  });

  it("editor exporta HTML e captura erro de armazenamento", async () => {
    const ui = setup([
      "code", "preview", "status", "element-choice", "element-text", "save", "download"
    ], { local: { "thiagoia-editor-html-v1": "<html><body><h1>Site</h1></body></html>" } });
    const OriginalURL = globalThis.URL;
    class ObjectURL extends OriginalURL {}
    ObjectURL.createObjectURL = vi.fn(() => "blob:teste");
    ObjectURL.revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", ObjectURL);
    await import("../public/js/editor.js");
    await ui.nodes.get("download").fire("click");
    expect(ObjectURL.createObjectURL).toHaveBeenCalledTimes(1);
    expect(ui.nodes.get("status").textContent).toContain("Download solicitado.");
    ui.local.setItem.mockImplementation(() => { throw new Error("Sem espaço"); });
    await ui.nodes.get("save").fire("click");
    expect(ui.nodes.get("status").textContent).toContain("Sem espaço");
  });

  it("cria projeto com UUID seguro, tolera falhas auxiliares e mantém URL sincronizada", async () => {
    const html = "<html><head><title>Projeto novo</title></head><body><h1>Rascunho</h1></body></html>";
    const ui = setup([
      "code", "preview", "status", "element-choice", "element-text", "save"
    ], { local: { "thiagoia-editor-html-v1": html } });
    ui.session.getItem.mockImplementation(() => { throw new Error("session indisponível"); });
    const getRandomValues = vi.fn(bytes => {
      bytes.fill(7);
      return bytes;
    });
    vi.stubGlobal("crypto", { getRandomValues });
    const originalSetItem = ui.local.setItem.getMockImplementation();
    ui.local.setItem.mockImplementation((key, value) => {
      if (key === "thiagoia-editor-html-v1") throw new Error("rascunho indisponível");
      return originalSetItem(key, value);
    });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    await import("../public/js/editor.js");
    expect(ui.nodes.get("code").value).toBe(html);
    await ui.nodes.get("save").fire("click");
    const [project] = JSON.parse(ui.local.getItem("thiagoia-projects-v1"));
    expect(project.name).toBe("Projeto novo");
    expect(project.html).toBe(html);
    expect(project.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(getRandomValues).toHaveBeenCalledOnce();
    expect(ui.history.replaceState).toHaveBeenCalledWith(
      null, "", "?project=" + encodeURIComponent(project.id)
    );
    expect(warning).toHaveBeenCalledWith(
      "Não foi possível atualizar o rascunho legado:",
      expect.any(Error)
    );
  });

  it("recusa UUID sem fonte segura e não sobrescreve projeto removido após abertura", async () => {
    const unsafe = setup([
      "code", "preview", "status", "element-choice", "element-text", "save"
    ]);
    vi.stubGlobal("crypto", {});
    await import("../public/js/editor.js");
    unsafe.nodes.get("code").value = "<html>Conteúdo</html>";
    await unsafe.nodes.get("save").fire("click");
    expect(unsafe.nodes.get("status").textContent)
      .toContain("não oferece geração segura");
    expect(unsafe.local.setItem).not.toHaveBeenCalled();

    vi.resetModules();
    const project = { id: "removed", name: "Removido", html: "<html>Original</html>" };
    const opened = setup([
      "code", "preview", "status", "element-choice", "element-text", "save"
    ], { search: "?project=removed", local: {
      "thiagoia-projects-v1": JSON.stringify([project])
    } });
    await import("../public/js/editor.js");
    opened.local.setItem("thiagoia-projects-v1", "[]");
    opened.nodes.get("code").value = "<html>Alterado</html>";
    await opened.nodes.get("save").fire("click");
    expect(opened.nodes.get("status").textContent).toContain("Nada foi sobrescrito");
  });

  it("gerador recusa uso sem componentes e captcha ausente", async () => {
    const ui = setup(["btnGerar", "prompt", "status", "resultado", "preview"]);
    ui.nodes.get("prompt").value = "Landing page de servicos";
    await import("../public/js/script.js");
    ui.document.addEventListener.mock.calls.find(([name]) => name === "DOMContentLoaded")[1]();
    await ui.nodes.get("btnGerar").fire("click");
    expect(ui.nodes.get("status").textContent).toContain("verificação de segurança não carregou");
  });

});
