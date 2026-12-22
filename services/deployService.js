import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

export async function prepararDeploy({ pastaProjeto }) {
  if (typeof pastaProjeto !== "string" || !pastaProjeto.trim()) throw new Error("Pasta de projeto inválida.");
  const deployInfo = {
    status: "pronto",
    pasta: pastaProjeto,
    criadoEm: new Date().toISOString()
  };
  await mkdir(pastaProjeto, { recursive: true });
  await writeFile(path.join(pastaProjeto, "deploy.json"), JSON.stringify(deployInfo, null, 2), "utf8");
  return deployInfo;
}
