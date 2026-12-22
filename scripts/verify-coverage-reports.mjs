import { readFileSync, readdirSync, statSync } from "node:fs";
import { resolve, relative, isAbsolute, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));
const slash = value => value.replaceAll("\\", "/");
const metrics = ["statements", "branches", "functions", "lines"];

function listJs(root, dir) {
  const files = [];
  for (const entry of readdirSync(resolve(root, dir), { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) files.push(...listJs(root, path));
    else if (entry.isFile() && entry.name.endsWith(".js")) files.push(path);
  }
  return files;
}

function sourcePath(root, value) {
  const candidate = resolve(root, slash(value));
  const rel = relative(root, candidate);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error("Caminho de cobertura fora do projeto.");
  }
  return slash(rel);
}

function requireExactSources(expected, actual, report) {
  const missing = [...expected].filter(file => !actual.has(file));
  const extra = [...actual].filter(file => !expected.has(file));
  if (missing.length || extra.length) {
    throw new Error(`${report}: escopo LCOV divergente (faltam: ${missing.join(", ") || "nenhum"}; adicionais: ${extra.join(", ") || "nenhum"}).`);
  }
}

function validateReport(root, report, expected) {
  const reportPath = resolve(root, report);
  const lcov = readFileSync(reportPath, "utf8");
  if (!lcov.trim()) throw new Error(`${report}: relatorio vazio.`);
  const actual = new Set();
  let current = null;
  let hasData = false;
  for (const line of lcov.split(/\r?\n/)) {
    if (line.startsWith("SF:")) {
      if (current !== null) throw new Error(`${report}: registro incompleto.`);
      current = sourcePath(root, line.slice(3));
      if (actual.has(current)) throw new Error(`${report}: fonte duplicada: ${current}.`);
      hasData = false;
    } else if (line.startsWith("DA:") && current !== null) {
      if (!/^DA:[1-9]\d*,\d+(?:,.*)?$/.test(line)) throw new Error(`${report}: linha DA invalida.`);
      hasData = true;
    } else if (line === "end_of_record") {
      if (current === null || !hasData) throw new Error(`${report}: registro sem fonte ou contagem de linhas.`);
      actual.add(current);
      current = null;
    }
  }
  if (current !== null || !actual.size) throw new Error(`${report}: LCOV incompleto.`);
  requireExactSources(expected, actual, report);

  const summaryPath = resolve(reportPath, "../coverage-summary.json");
  const summary = JSON.parse(readFileSync(summaryPath, "utf8"));
  const summarySources = new Set(Object.keys(summary).filter(key => key !== "total").map(key => sourcePath(root, key)));
  requireExactSources(expected, summarySources, report);
  if (!summary.total) throw new Error(`${report}: resumo de cobertura ausente.`);
  const totals = {};
  for (const metric of metrics) {
    const item = summary.total[metric];
    if (!item || !Number.isInteger(item.total) || item.total <= 0 ||
        !Number.isInteger(item.covered) || item.covered < 0 || item.covered > item.total ||
        typeof item.pct !== "number" || !Number.isFinite(item.pct) || item.pct < 0 || item.pct > 100 ||
        Math.abs(item.pct - (item.covered / item.total) * 100) > 0.011) {
      throw new Error(`${report}: metrica invalida ou indisponivel: ${metric}.`);
    }
    totals[metric] = item.pct;
  }
  return { report, files: actual.size, totals };
}

export function verifyCoverageReports(root = projectRoot) {
  const primary = new Set([...listJs(root, "worker"), ...listJs(root, "public/js")]);
  const admin = new Set(["public/admin/admin.js"]);
  if (!primary.size || !statSync(resolve(root, "public/admin/admin.js")).isFile()) {
    throw new Error("Escopos de cobertura ausentes.");
  }
  if ([...admin].some(file => primary.has(file))) throw new Error("Escopos de cobertura sobrepostos.");
  return [
    validateReport(root, "coverage/lcov.info", primary),
    validateReport(root, "coverage/admin-ui/lcov.info", admin)
  ];
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const reports = verifyCoverageReports();
    for (const result of reports) console.log(JSON.stringify(result));
    // Aprovacao dos quatro limites continua sendo responsabilidade do Vitest e do job final.
  } catch (error) {
    console.error("Relatorios de cobertura invalidos:", error.message);
    process.exitCode = 1;
  }
}
