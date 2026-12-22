import { DatabaseSync } from "node:sqlite";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "node:url";

const DB_DIR = path.dirname(fileURLToPath(import.meta.url));

if (!fs.existsSync(DB_DIR)) {
  fs.mkdirSync(DB_DIR, {
    recursive: true
  });
}

const db = new DatabaseSync(
  path.join(DB_DIR, "projetos.db")
);

db.exec(`
    CREATE TABLE IF NOT EXISTS projetos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      nome TEXT NOT NULL,
      descricao TEXT NOT NULL,
      html TEXT,
      css TEXT,
      js TEXT,
      criado_em DATETIME DEFAULT CURRENT_TIMESTAMP
    )
`);

export default db;
