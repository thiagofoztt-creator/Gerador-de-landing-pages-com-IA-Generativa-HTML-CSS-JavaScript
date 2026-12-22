import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { inflateRawSync } from "node:zlib";
import { gerarZip, gerarZipProjeto } from "../services/zipService.js";
import { gerarSitemap, gerarRobots } from "../services/sitemapService.js";
import { prepararDeploy } from "../services/deployService.js";
import { gerarLogoSVG } from "../services/logoService.js";
import { gerarSEO } from "../services/seoService.js";

async function temporaryDirectory(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "gerador-services-"));
  t.after(async () => {
    assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith("gerador-services-"));
    await rm(directory, { recursive: true, force: true });
  });
  return directory;
}

// Lê o diretório central e descompacta os arquivos para conferir conteúdo e fechamento.
function zipEntries(buffer) {
  const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(end >= 0, "ZIP precisa estar finalizado antes de retornar");
  const count = buffer.readUInt16LE(end + 10);
  let offset = buffer.readUInt32LE(end + 16);
  const files = new Map();
  for (let index = 0; index < count; index++) {
    assert.equal(buffer.readUInt32LE(offset), 0x02014b50);
    const compression = buffer.readUInt16LE(offset + 10);
    const size = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString("utf8", offset + 46, offset + 46 + nameLength);
    const contentOffset = localOffset + 30 + buffer.readUInt16LE(localOffset + 26) + buffer.readUInt16LE(localOffset + 28);
    const compressed = buffer.subarray(contentOffset, contentOffset + size);
    files.set(name, (compression === 8 ? inflateRawSync(compressed) : compressed).toString("utf8"));
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return files;
}

test("ZIP de projeto é finalizado, independente e liga HTML a CSS/JS", async t => {
  const filename = await gerarZipProjeto({ nomeProjeto: "Projeto teste", html: "<main>Olá</main>", css: "main {color:red}", js: "console.log('oi')" });
  t.after(async () => {
    assert.equal(path.dirname(filename), path.resolve("exports"));
    await rm(filename, { force: true });
  });
  const files = zipEntries(await readFile(filename));
  assert.deepEqual([...files.keys()].sort(), ["index.html", "script.js", "style.css"]);
  assert.match(files.get("index.html"), /href="style\.css"/);
  assert.match(files.get("index.html"), /src="script\.js"/);
  assert.match(files.get("index.html"), /<main>Olá<\/main>/);
  assert.equal(files.get("style.css"), "main {color:red}");
  assert.equal(files.get("script.js"), "console.log('oi')");
});

test("exportação rejeita nomes que escapam do diretório e conteúdo vazio", async () => {
  for (const nomeProjeto of ["../segredo", "..", "a/b", "a\\b", "C:teste", ""]) {
    await assert.rejects(gerarZipProjeto({ nomeProjeto, html: "<p>teste</p>" }), /Nome de projeto inválido/);
  }
  await assert.rejects(gerarZipProjeto({ nomeProjeto: "teste", html: " " }), /Conteúdo/);
});

test("links de download não suprimem os recursos CSS e JS da página exportada", async t => {
  const filename = await gerarZipProjeto({
    nomeProjeto: "Recursos",
    html: '<html><head></head><body><a href="style.css">CSS</a><img src="script.js"></body></html>',
    css: "body {color:red}", js: "console.log('teste')"
  });
  t.after(async () => {
    assert.equal(path.dirname(filename), path.resolve("exports"));
    await rm(filename, { force: true });
  });
  const html = zipEntries(await readFile(filename)).get("index.html");
  assert.match(html, /<link rel="stylesheet" href="style\.css">/);
  assert.match(html, /<script src="script\.js" defer><\/script>/);
});

test("ZIP de pasta aguarda escrita e propaga erros de destino", async t => {
  const temporary = await temporaryDirectory(t);
  const source = path.join(temporary, "source");
  await mkdir(source);
  await writeFile(path.join(source, "index.html"), "<p>Teste</p>");
  const filename = path.join(temporary, "site.zip");
  await gerarZip(source, filename);
  assert.equal(zipEntries(await readFile(filename)).get("index.html"), "<p>Teste</p>");
  await assert.rejects(gerarZip(source, filename), { code: "EEXIST" });
  await assert.rejects(gerarZip(source, path.join(source, "auto.zip")), /fora da pasta/);
  await assert.rejects(gerarZip(path.join(temporary, "missing"), filename), { code: "ENOENT" });
});

test("sitemap e robots têm URLs válidas, XML escapado e diretório criado", async t => {
  const temporary = await temporaryDirectory(t);
  const folder = path.join(temporary, "site");
  await gerarSitemap({ pasta: folder, dominio: "https://example.com/", paginas: ["", "busca?a=1&b=2"] });
  const xml = await readFile(path.join(folder, "sitemap.xml"), "utf8");
  assert.match(xml, /<loc>https:\/\/example\.com\/<\/loc>/);
  assert.match(xml, /busca\?a=1&amp;b=2/);
  assert.doesNotMatch(xml, /example\.com\/\//);
  await gerarRobots({ pasta: folder, dominio: "https://example.com/" });
  assert.match(await readFile(path.join(folder, "robots.txt"), "utf8"), /^Sitemap: https:\/\/example\.com\/sitemap\.xml$/m);
  await assert.rejects(gerarSitemap({ pasta: folder, dominio: "https://example.com", paginas: ["https://externo.example/"] }), /fora do domínio/);
  await assert.rejects(gerarRobots({ pasta: folder, dominio: "javascript:alert(1)" }), /Domínio/);
});

test("deploy grava JSON válido em uma pasta ainda inexistente", async t => {
  const temporary = await temporaryDirectory(t);
  const folder = path.join(temporary, "deploy");
  const result = await prepararDeploy({ pastaProjeto: folder });
  assert.equal((await stat(folder)).isDirectory(), true);
  assert.deepEqual(JSON.parse(await readFile(path.join(folder, "deploy.json"), "utf8")), result);
});

test("logo e SEO escapam texto e atributos fornecidos pelo usuário", () => {
  const malicious = '\"><script>alert(1)</script>&';
  const logo = gerarLogoSVG(malicious);
  assert.doesNotMatch(logo, /<script>/);
  assert.match(logo, /&lt;script&gt;/);
  const seo = gerarSEO({ titulo: malicious, descricao: malicious, imagem: malicious, url: malicious });
  assert.doesNotMatch(seo, /<script>/);
  assert.match(seo, /&quot;&gt;&lt;script&gt;/);
});
