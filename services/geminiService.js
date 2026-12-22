import dotenv from "dotenv";
import { GoogleGenAI, Type } from "@google/genai";

dotenv.config({ quiet: true });

const MODELO = "gemini-2.5-flash";
const TEMPO_LIMITE_MS = 60_000;

const esquemaSite = {
  type: Type.OBJECT,
  properties: {
    html: { type: Type.STRING },
    css: { type: Type.STRING },
    js: { type: Type.STRING }
  },
  required: ["html", "css", "js"]
};

export async function gerarSite(descricao, template = "stripe") {
  if (
    typeof descricao !== "string" ||
    descricao.trim().length < 5 ||
    descricao.trim().length > 500
  ) {
    throw new Error("A descrição deve conter entre 5 e 500 caracteres.");
  }

  if (
    typeof template !== "string" ||
    !template.trim() ||
    template.trim().length > 100
  ) {
    throw new Error("O template deve conter entre 1 e 100 caracteres.");
  }

  const apiKey = process.env.GEMINI_API_KEY?.trim();

  if (!apiKey) {
    throw new Error("GEMINI_API_KEY não configurada.");
  }

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: { timeout: TEMPO_LIMITE_MS }
  });

  const prompt = `
Crie uma landing page profissional, responsiva e completa.
Retorne SOMENTE JSON com as propriedades html, css e js, todas strings.
O html deve conter o conteúdo da página; mantenha CSS e JavaScript nas propriedades separadas.
Não use blocos Markdown nem explicações fora do JSON.
Tema:
${descricao.trim()}
Template:
${template.trim()}
`;
  const response = await ai.models.generateContent({
    model: MODELO,
    contents: prompt,
    config: {
      responseMimeType: "application/json",
      responseSchema: esquemaSite,
      maxOutputTokens: 8192,
      thinkingConfig: { thinkingBudget: 0 }
    }
  });

  const bloqueio = response.promptFeedback?.blockReason;
  if (bloqueio && bloqueio !== "BLOCK_REASON_UNSPECIFIED") {
    throw new Error("O Gemini bloqueou a geração do site.");
  }

  const motivo = response.candidates?.[0]?.finishReason;
  if (motivo === "MAX_TOKENS") {
    throw new Error("Resposta truncada do Gemini. Tente novamente.");
  }
  if (motivo && motivo !== "STOP") {
    throw new Error("O Gemini não concluiu a geração do site.");
  }

  const texto = response.text;

  if (typeof texto !== "string" || !texto.trim()) {
    throw new Error("Resposta vazia do Gemini.");
  }

  const jsonLimpo = texto.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1");
  let site;
  try {
    site = JSON.parse(jsonLimpo);
  } catch (cause) {
    throw new Error("JSON inválido retornado pelo Gemini.", { cause });
  }

  if (
    site === null ||
    typeof site !== "object" ||
    Array.isArray(site) ||
    typeof site.html !== "string" ||
    typeof site.css !== "string" ||
    typeof site.js !== "string" ||
    !site.html.trim() ||
    !/<[a-z][\w:-]*(?:\s[^<>]*?)?>/i.test(site.html)
  ) {
    throw new Error("O Gemini retornou uma estrutura de site inválida.");
  }

  for (const tag of ["html", "head", "body"]) {
    if (
      new RegExp(`<${tag}[\\s>]`, "i").test(site.html) &&
      !new RegExp(`</${tag}\\s*>`, "i").test(site.html)
    ) {
      throw new Error("O Gemini retornou HTML incompleto.");
    }
  }

  return { html: site.html, css: site.css, js: site.js };
}
