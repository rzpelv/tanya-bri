import * as gemini from "./gemini.mjs";
import * as openai from "./openai.mjs";

export const normalizeBaseUrl = (value) => String(value || "").trim().replace(/\/+$/, "");
export const ENV_BASE_URL = normalizeBaseUrl(process.env.AI_BASE_URL);
export const ENV_KEY = (ENV_BASE_URL ? process.env.AI_API_KEY : process.env.GEMINI_API_KEY)?.trim();

let base = ENV_BASE_URL;
export const setBaseUrl = (url) => (base = normalizeBaseUrl(url) || ENV_BASE_URL);
export const baseUrl = () => base;
let model = null;
export const setModel = (m) => (model = m || null);

export const provider = (b = base) => (b ? openai.providerName(b) : "Gemini");
export const chatModel = (b = base) => (b ? model || openai.CHAT_MODEL : gemini.CHAT_MODEL);
export const DEFAULT_MODEL = openai.CHAT_MODEL;
// Vectors from a different endpoint may not be comparable, so its model id is tagged with the endpoint.
export const embedModel = (b = base) =>
  !b ? gemini.EMBED_MODEL : b === ENV_BASE_URL ? openai.EMBED_MODEL : `${b.replace(/^https?:\/\//, "")}/${openai.EMBED_MODEL}`;
// Keys saved in the app are kept per provider so one provider's key is never sent to another.
export const configKey = (b = base) => (b ? "aiKey" : "geminiKey");

export const embed = (key, texts, task, b = base) => (b ? openai.embed(key, texts, b) : gemini.embed(key, texts, task));
export const generate = (key, options, b = base) =>
  b ? openai.generate(key, { ...options, model: options.model || model }, b) : gemini.generate(key, options);
export const listModels = (key, b) => (b ? openai.listModels(key, b) : Promise.resolve([]));
