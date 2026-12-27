// v3.2.0 · 移植自 genn318/lib/model-identity.js：提示词模板中的动态模型身份
/**
 * Dynamic model identity for prompt templates.
 *
 * Prompt files keep `{{MODEL_NAME}}` / `{{MODEL_TEAM}}` placeholders so the
 * same Bai prompt can run under any provider/model. The display name is built
 * from the active Session model id (with known brand casing), and the team is
 * inferred from the leading family letters (`deepseek`, `qwen`, `glm`, `step`,
 * `gpt`, ...) with a small alias table for families whose public developer
 * name is not just the prefix.
 */

const MODEL_TEAM_ALIASES = {
  deepseek: "DeepSeek",
  qwen: "Qwen",
  glm: "GLM",
  step: "Step",
  gpt: "OpenAI",
  claude: "Anthropic",
  gemini: "Google",
  gemma: "Google",
  llama: "Meta",
  mistral: "Mistral AI",
  mixtral: "Mistral AI",
  minimax: "MiniMax",
  grok: "xAI",
  kimi: "Moonshot",
  doubao: "ByteDance",
  ernie: "Baidu",
  hunyuan: "Tencent",
  hy: "Tencent",
};

const MODEL_BRAND_NAMES = {
  deepseek: "DeepSeek",
  qwen: "Qwen",
  glm: "GLM",
  step: "Step",
  gpt: "GPT",
  claude: "Claude",
  gemini: "Gemini",
  gemma: "Gemma",
  llama: "Llama",
  mistral: "Mistral",
  mixtral: "Mixtral",
  minimax: "MiniMax",
  grok: "Grok",
  kimi: "Kimi",
  doubao: "Doubao",
  ernie: "ERNIE",
  hunyuan: "Hunyuan",
};

function baseModelId(modelId) {
  const raw = String(modelId || "").trim();
  const slash = raw.lastIndexOf("/");
  return slash >= 0 ? raw.slice(slash + 1) : raw;
}

function familyPrefix(modelId) {
  const base = baseModelId(modelId).toLowerCase();
  if (/^o\d+(?:[-_.]|$)/.test(base)) return "openai-o";
  const match = base.match(/^[a-z]+/);
  return match ? match[0] : "";
}

/** Infer the developer/team label from a model id's leading family letters. */
export function modelTeamName(modelId) {
  const prefix = familyPrefix(modelId);
  if (prefix === "openai-o") return "OpenAI";
  if (!prefix) return "Unknown";
  if (Object.prototype.hasOwnProperty.call(MODEL_TEAM_ALIASES, prefix)) return MODEL_TEAM_ALIASES[prefix];
  return prefix.charAt(0).toUpperCase() + prefix.slice(1);
}

/** Build a readable model display name from the active provider model id. */
export function modelDisplayName(modelId) {
  const base = baseModelId(modelId);
  if (!base) return "Unknown Model";
  // A provider may already hand us a styled id (Qwen4-Max, DeepSeek-V4.1-Flash).
  if (/[A-Z]/.test(base)) return base;
  const prefix = familyPrefix(base);
  let out = base;
  if (prefix && prefix !== "openai-o") {
    const brand = MODEL_BRAND_NAMES[prefix];
    if (brand) out = brand + base.slice(prefix.length);
    else out = prefix.charAt(0).toUpperCase() + base.slice(1);
  } else if (prefix === "openai-o") {
    out = base.replace(/^o/i, "O");
  }
  // Title-case hyphen/underscore separated words and version prefixes (`v4.1`).
  out = out.replace(/(^|[-_])([a-z])/g, (_match, sep, ch) => sep + ch.toUpperCase());
  return out;
}

/**
 * Resolve the active model id from the prompt assembly context, an agent, a
 * Session header, or the Host's configured default model as a last resort.
 */
export function resolveModelId(ctx, context) {
  const source = context && typeof context === "object" ? context : {};
  if (source.modelSelection && typeof source.modelSelection.model === "string" && source.modelSelection.model.trim()) {
    return source.modelSelection.model.trim();
  }
  try {
    const current = source.agent && source.agent.model && typeof source.agent.model.current === "function"
      ? source.agent.model.current()
      : undefined;
    if (current && typeof current.model === "string" && current.model.trim()) return current.model.trim();
  } catch {
    /* fall through */
  }
  try {
    const session = source.session;
    if (session && typeof session.requestHeader === "function") {
      const header = session.requestHeader();
      if (header && header.config && typeof header.config.model === "string" && header.config.model.trim()) {
        return header.config.model.trim();
      }
    }
    if (session && typeof session.requestContext === "function") {
      const route = session.requestContext();
      if (route && typeof route.model === "string" && route.model.trim()) return route.model.trim();
    }
  } catch {
    /* fall through */
  }
  try {
    if (ctx && typeof ctx.get === "function") {
      const defaults = ctx.get("agentDefaultModel");
      if (defaults && typeof defaults.currentSelection === "function") {
        const selection = defaults.currentSelection();
        if (selection && typeof selection.model === "string" && selection.model.trim()) return selection.model.trim();
      }
    }
  } catch {
    /* fall through */
  }
  return "";
}

/** Replace the prompt identity placeholders with the active model and team. */
export function renderModelIdentity(text, modelId) {
  const name = modelDisplayName(modelId);
  const team = modelTeamName(modelId);
  return String(text || "")
    .replace(/\{\{\s*MODEL_NAME\s*\}\}/g, name)
    .replace(/\{\{\s*MODEL_TEAM\s*\}\}/g, team);
}
