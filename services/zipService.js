import { createWriteStream } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { ZipArchive } from "archiver";

async function escreverZip(arquivoZip, preencher) {
  const archive = new ZipArchive({ zlib: { level: 9 } });
  archive.on("warning", error => archive.destroy(error));
  const output = createWriteStream(arquivoZip, { flags: "wx" });
  const complete = pipeline(archive, output);
  try {
    preencher(archive);
    await Promise.all([archive.finalize(), complete]);
  } catch (error) {
    archive.destroy(error);
    await complete.catch(() => {});
    throw error;
  }
  return arquivoZip;
}

export async function gerarZip(pastaOrigem, arquivoZip) {
  const origem = path.resolve(pastaOrigem);
  const destino = path.resolve(arquivoZip);
  if (!(await stat(origem)).isDirectory()) throw new Error("Pasta de origem inválida.");
  const relativo = path.relative(origem, destino);
  if (!relativo.startsWith(`..${path.sep}`) && relativo !== ".." && !path.isAbsolute(relativo)) {
    throw new Error("O ZIP deve ficar fora da pasta de origem.");
  }
  await mkdir(path.dirname(destino), { recursive: true });
  return escreverZip(destino, archive => archive.directory(origem, false));
}

export async function gerarZipProjeto({ nomeProjeto, html, css = "", js = "" }) {
  if (typeof nomeProjeto !== "string" || !/^[\p{L}\p{N}][\p{L}\p{N} _-]{0,79}$/u.test(nomeProjeto)) {
    throw new Error("Nome de projeto inválido.");
  }
  if (typeof html !== "string" || !html.trim() || typeof css !== "string" || typeof js !== "string") {
    throw new Error("Conteúdo do projeto inválido.");
  }
  const estilos = '<link rel="stylesheet" href="style.css">';
  const script = '<script src="script.js" defer></script>';
  let documento = html;
  if (!/<html[\s>]/i.test(documento)) {
    documento = `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">${estilos}</head><body>${html}${script}</body></html>`;
  } else {
    const links = documento.match(/<link\b[^>]*>/gi) || [];
    if (!links.some(tag => /\brel\s*=\s*["']stylesheet["']/i.test(tag) && /\bhref\s*=\s*["'](?:\.\/)?style\.css["']/i.test(tag))) {
      documento = /<\/head\s*>/i.test(documento)
        ? documento.replace(/<\/head\s*>/i, `${estilos}</head>`)
        : documento.replace(/<html\b[^>]*>/i, match => `${match}<head>${estilos}</head>`);
    }
    if (!/<script\b[^>]*\bsrc\s*=\s*["'](?:\.\/)?script\.js["'][^>]*>/i.test(documento)) {
      documento = /<\/body\s*>/i.test(documento)
        ? documento.replace(/<\/body\s*>/i, `${script}</body>`)
        : documento.replace(/<\/html\s*>/i, `${script}</html>`);
    }
  }
  const pasta = path.resolve("exports");
  await mkdir(pasta, { recursive: true });
  const zipPath = path.join(pasta, `${nomeProjeto}-${randomUUID()}.zip`);
  return escreverZip(zipPath, archive => {
    archive.append(documento, { name: "index.html" });
    archive.append(css, { name: "style.css" });
    archive.append(js, { name: "script.js" });
  });
}
