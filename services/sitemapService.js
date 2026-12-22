import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { escaparMarkup } from "./escapeService.js";

function dominioBase(dominio) {
  const url = new URL(dominio);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("Domínio inválido.");
  }
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/`;
  return url;
}

export async function gerarSitemap({ pasta, dominio, paginas }) {
  const base = dominioBase(dominio);
  if (!Array.isArray(paginas) || paginas.some(pagina => typeof pagina !== "string")) {
    throw new Error("Lista de páginas inválida.");
  }
  const urls = paginas.map(pagina => {
    const url = new URL(pagina, base);
    if (url.origin !== base.origin || url.username || url.password) throw new Error("Página fora do domínio.");
    url.hash = "";
    return `  <url><loc>${escaparMarkup(url.href)}</loc></url>`;
  }).join("\n");
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
  await mkdir(pasta, { recursive: true });
  await writeFile(path.join(pasta, "sitemap.xml"), xml, "utf8");
}

export async function gerarRobots({ pasta, dominio }) {
  const base = dominioBase(dominio);
  const robots = `User-agent: *\nAllow: /\n\nSitemap: ${new URL("sitemap.xml", base).href}\n`;
  await mkdir(pasta, { recursive: true });
  await writeFile(path.join(pasta, "robots.txt"), robots, "utf8");
}
