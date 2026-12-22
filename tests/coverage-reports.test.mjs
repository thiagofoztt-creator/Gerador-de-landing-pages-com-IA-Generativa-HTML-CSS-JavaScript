import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { verifyCoverageReports } from "../scripts/verify-coverage-reports.mjs";

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "thiagoia-lcov-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file, value) => {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, value);
  };
  const sources = ["worker/index.js", "public/js/script.js", "public/admin/admin.js"];
  for (const path of sources) write(path, "export const value = 1;");
  const record = path => `TN:\nSF:${path}\nDA:1,1\nLF:1\nLH:1\nend_of_record\n`;
  const summary = paths => {
    const counters = Object.fromEntries(["statements", "branches", "functions", "lines"].map(key => [key, { total: 1, covered: 1, skipped: 0, pct: 100 }]));
    return JSON.stringify({ total: counters, ...Object.fromEntries(paths.map(path => [join(root, path), counters])) });
  };
  write("coverage/lcov.info", sources.slice(0, 2).map(record).join(""));
  write("coverage/coverage-summary.json", summary(sources.slice(0, 2)));
  write("coverage/admin-ui/lcov.info", record(sources[2]));
  write("coverage/admin-ui/coverage-summary.json", summary(sources.slice(2)));
  return { root, write, record, sources };
}

test("valida os dois LCOV sem confundir escopos", t => {
  const { root } = setup(t);
  assert.deepEqual(verifyCoverageReports(root).map(report => report.files), [2, 1]);
});

test("reprova relatorio administrativo ausente", t => {
  const { root } = setup(t);
  rmSync(join(root, "coverage/admin-ui/lcov.info"));
  assert.throws(() => verifyCoverageReports(root), /ENOENT/);
});

test("reprova escopo incompleto", t => {
  const { root, write, record, sources } = setup(t);
  write("coverage/lcov.info", record(sources[0]));
  assert.throws(() => verifyCoverageReports(root), /escopo LCOV divergente/);
});

test("reprova fonte duplicada", t => {
  const { root, write, record, sources } = setup(t);
  write("coverage/lcov.info", [sources[0], sources[0], sources[1]].map(record).join(""));
  assert.throws(() => verifyCoverageReports(root), /fonte duplicada/);
});

test("reprova caminhos externos e registros incompletos", t => {
  const { root, write, record } = setup(t);
  write("coverage/lcov.info", record("../fora.js"));
  assert.throws(() => verifyCoverageReports(root), /fora do projeto/);
  write("coverage/lcov.info", "SF:worker/index.js\nDA:1,1\n");
  assert.throws(() => verifyCoverageReports(root), /LCOV incompleto/);
});

test("reprova metrica ausente em vez de assumir 100%", t => {
  const { root, write, sources } = setup(t);
  write("coverage/admin-ui/coverage-summary.json", JSON.stringify({ total: {}, [join(root, sources[2])]: {} }));
  assert.throws(() => verifyCoverageReports(root), /metrica invalida ou indisponivel/);
});
