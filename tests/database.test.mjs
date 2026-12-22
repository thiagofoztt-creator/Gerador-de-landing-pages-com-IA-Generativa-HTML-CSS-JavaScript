import test from "node:test";
import assert from "node:assert/strict";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";

test("banco SQLite local usa o diretório do módulo e preserva registros ao reabrir", async t => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "gerador-database-"));
  t.after(async () => {
    assert.equal(path.dirname(folder), path.resolve(os.tmpdir()));
    assert.ok(path.basename(folder).startsWith("gerador-database-"));
    await rm(folder, { recursive: true, force: true });
  });
  const modulePath = path.join(folder, "database.mjs");
  await copyFile(new URL("../DataBase/database.js", import.meta.url), modulePath);
  const { default: db } = await import(pathToFileURL(modulePath).href);
  try {
    db.prepare("INSERT INTO projetos (nome, descricao, html) VALUES (?, ?, ?)").run("Teste", "Descrição", "<p>teste</p>");
    assert.equal(db.prepare("SELECT nome FROM projetos").get().nome, "Teste");
  } finally { db.close(); }
  const { default: reopened } = await import(pathToFileURL(modulePath).href + "?reopened");
  try { assert.equal(reopened.prepare("SELECT COUNT(*) AS total FROM projetos").get().total, 1); }
  finally { reopened.close(); }
});
