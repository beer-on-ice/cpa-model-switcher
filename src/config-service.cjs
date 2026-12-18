const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");

const { localModels, controlsFor, controls, effortsOf, fastOf } = require("./model-controls.cjs");
const OFFICIAL_PROVIDER = "openai";
const CPA_CATALOG_NAME = "cpa-model-switcher-catalog.json";

function defaultPaths() {
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  return {
    codexHome,
    mainConfigPath: path.join(codexHome, "config.toml"),
    agentsDirectory: path.join(codexHome, "agents"),
  };
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function decodeTomlValue(raw) {
  const value = String(raw ?? "").trim();
  if (value === "true") return true;
  if (value === "false") return false;
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  return value;
}

function encodeTomlValue(value) {
  if (typeof value === "boolean") return value ? "true" : "false";
  return `"${String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function readTomlKey(text, key) {
  const pattern = new RegExp(`^\\s*${escapeRegex(key)}\\s*=\\s*(.+?)\\s*$`, "m");
  const match = String(text).match(pattern);
  return match ? decodeTomlValue(match[1]) : undefined;
}

function replaceTomlKey(text, key, value) {
  const encoded = encodeTomlValue(value);
  const pattern = new RegExp(`^(\\s*${escapeRegex(key)}\\s*=\\s*).*$`, "m");
  if (pattern.test(text)) return text.replace(pattern, (_, prefix) => prefix + encoded);
  const ending = text.endsWith("\n") ? "" : "\n";
  return `${text}${ending}${key} = ${encoded}\n`;
}

function splitTopLevel(text) {
  const { topEnd } = scanRoot(text);
  return { top: text.slice(0, topEnd), rest: text.slice(topEnd) };
}

// Find routing settings without reserializing TOML or touching nested tables.
function rootRoutingSettings(text) {
  return scanRoot(text).settings;
}

const ROOT_STRINGS = new Set(["model_provider", "openai_base_url", "model_catalog_json", "model", "model_reasoning_effort", "service_tier", "sandbox_mode"]);

function scanRoot(text) {
  const settings = new Map();
  let topEnd = text.length;
  const tokens = /^(?:\uFEFF?[ \t]*)(?:([\w-]+)|"([\w-]+)"|'([\w-]+)')[ \t]*=[ \t]*|"""(?:\\[\s\S]|"(?!"")|[^"\\])*?""""{0,2}|'{3}[\s\S]*?'{3}'{0,2}|"(?:\\[^\r\n]|[^"\\\r\n])*"|'[^'\r\n]*'|#[^\r\n]*|[\[\]{}]/gm;
  let depth = 0;
  for (const token of text.matchAll(tokens)) {
    const key = token[1] || token[2] || token[3];
    if (key && depth === 0 && ROOT_STRINGS.has(key)) {
      const valueStart = token.index + token[0].length;
      const value = new RegExp(tokens.source, "gmy");
      value.lastIndex = valueStart;
      const literal = value.exec(text)?.[0];
      if (!literal || !/^["']/.test(literal)) {
        throw new Error(`无法安全读取 ${key}，请检查 Codex 配置。`);
      }
      const lineEnd = text.indexOf("\n", value.lastIndex);
      settings.set(key, {
        valueStart, valueEnd: value.lastIndex,
        value: decodeTomlValue(literal.replace(/^(?:"{3}|\x27{3})|(?:"{3}|\x27{3})$/g, (quote) => quote[0])),
        start: token.index + (token[0].startsWith("\uFEFF") ? 1 : 0),
        end: lineEnd === -1 ? text.length : lineEnd + 1,
      });
    } else if (token[0] === "[" && depth === 0 && /^\uFEFF?[ \t]*$/u.test(text.slice(text.lastIndexOf("\n", token.index - 1) + 1, token.index))) {
      topEnd = token.index;
      break;
    } else if (token[0] === "[" || token[0] === "{") {
      depth++;
    } else if (token[0] === "]" || token[0] === "}") {
      depth--;
    }
  }
  return { settings, topEnd };
}

function updateTopLevel(text, updates) {
  const { settings, topEnd } = scanRoot(text);
  let top = text.slice(0, topEnd);
  // Replace routing literals by position, including quoted keys; never match instructions.
  const pending = { ...updates };
  for (const [key, entry] of [...settings].reverse()) {
    const value = pending[key];
    if (!value) continue;
    top = top.slice(0, entry.valueStart) + encodeTomlValue(value) + top.slice(entry.valueEnd);
    delete pending[key];
  }
  for (const key of ROOT_STRINGS) {
    if (!pending[key]) continue;
    if (top && !top.endsWith("\n")) top += "\n";
    top += `${key} = ${encodeTomlValue(pending[key])}\n`;
    delete pending[key];
  }
  for (const [key, value] of Object.entries(pending)) {
    if (value !== undefined && value !== null && value !== "") {
      top = replaceTomlKey(top, key, value);
    }
  }
  return top + text.slice(topEnd);
}

function sectionBounds(text, sectionName) {
  const headerPattern = /^[ \t]*\[([^\]\r\n]+)\][ \t]*(?:#[^\r\n]*)?\r?$/gm;
  headerPattern.lastIndex = scanRoot(text).topEnd;
  const sections = [];
  let match;
  while ((match = headerPattern.exec(text))) {
    sections.push({ name: match[1], start: match.index, bodyStart: headerPattern.lastIndex });
  }
  const index = sections.findIndex((section) => section.name === sectionName);
  if (index < 0) return null;
  return {
    start: sections[index].start,
    bodyStart: sections[index].bodyStart,
    end: index + 1 < sections.length ? sections[index + 1].start : text.length,
  };
}

function readSection(text, sectionName) {
  const bounds = sectionBounds(text, sectionName);
  return bounds ? text.slice(bounds.bodyStart, bounds.end) : "";
}

function updateSection(text, sectionName, updates) {
  const bounds = sectionBounds(text, sectionName);
  if (!bounds) {
    let appended = text.endsWith("\n") ? text : `${text}\n`;
    appended += `\n[${sectionName}]\n`;
    for (const [key, value] of Object.entries(updates)) {
      if (value !== undefined && value !== null && value !== "") {
        appended += `${key} = ${encodeTomlValue(value)}\n`;
      }
    }
    return appended;
  }

  let body = text.slice(bounds.bodyStart, bounds.end);
  for (const [key, value] of Object.entries(updates)) {
    if (value !== undefined && value !== null && value !== "") {
      body = replaceTomlKey(body, key, value);
    }
  }
  return `${text.slice(0, bounds.bodyStart)}${body}${text.slice(bounds.end)}`;
}

function agentProviderId(provider, filePath) {
  const role = path.basename(filePath, ".toml").replace(/[^A-Za-z0-9_-]/g, "_");
  const suffix = crypto.createHash("sha256").update(path.resolve(filePath).toLowerCase()).digest("hex").slice(0, 8);
  return `${provider}__subagent_${role}_${suffix}`;
}

function upsertAgentProvider(mainText, provider, agentFilePath, supportsWebsockets) {
  const source = readSection(mainText, `model_providers.${provider}`);
  if (!source || !readTomlKey(source, "base_url")) {
    throw new Error(`无法为子代理配置独立连接：提供方 ${provider} 缺少 base_url。`);
  }
  const alias = agentProviderId(provider, agentFilePath);
  const header = `model_providers.${alias}`;
  const copied = updateSection(`[${header}]\n${source.trimEnd()}\n`, header, {
    supports_websockets: supportsWebsockets,
  });
  const bounds = sectionBounds(mainText, header);
  if (!bounds) return { alias, text: `${mainText.trimEnd()}\n\n${copied}` };
  return { alias, text: `${mainText.slice(0, bounds.start)}${copied}${mainText.slice(bounds.end)}` };
}

function parseMainConfig(mainConfigPath) {
  const text = fs.readFileSync(mainConfigPath, "utf8");
  const routing = rootRoutingSettings(text);
  const provider = routing.get("model_provider")?.value || OFFICIAL_PROVIDER;
  const providerSection = readSection(text, `model_providers.${provider}`);
  return {
    filePath: mainConfigPath,
    provider,
    officialEndpointOverridden: routing.has("openai_base_url"),
    model: routing.get("model")?.value || "",
    reasoningEffort: routing.get("model_reasoning_effort")?.value || "medium",
    serviceTier: routing.get("service_tier")?.value || "default",
    sandboxMode: routing.get("sandbox_mode")?.value || "",
    connection: {
      name: String(readTomlKey(providerSection, "name") || provider),
      baseUrl: String(readTomlKey(providerSection, "base_url") || ""),
      apiKey: String(
        readTomlKey(providerSection, "experimental_bearer_token") ||
          readTomlKey(providerSection, "api_key") ||
          "",
      ),
      supportsWebsockets: Boolean(readTomlKey(providerSection, "supports_websockets")),
      wireApi: String(readTomlKey(providerSection, "wire_api") || "responses"),
    },
    rawText: text,
  };
}

function parseAgentFile(filePath) {
  const text = fs.readFileSync(filePath, "utf8");
  const id = path.basename(filePath, ".toml");
  return {
    id,
    filePath,
    fileName: path.basename(filePath),
    name: String(readTomlKey(text, "name") || id),
    description: String(readTomlKey(text, "description") || ""),
    provider: String(readTomlKey(text, "model_provider") || "cpa_direct"),
    model: String(readTomlKey(text, "model") || ""),
    reasoningEffort: String(readTomlKey(text, "model_reasoning_effort") || "high"),
    sandboxMode: String(readTomlKey(text, "sandbox_mode") || "read-only"),
    hash: crypto.createHash("sha256").update(text).digest("hex"),
  };
}

function listAgents(agentsDirectory, mainText = "") {
  if (!fs.existsSync(agentsDirectory)) return [];
  return fs
    .readdirSync(agentsDirectory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".toml"))
    .map((entry) => {
      const agent = parseAgentFile(path.join(agentsDirectory, entry.name));
      const alias = agent.provider.match(/^(.*?)__subagent_[A-Za-z0-9_-]+_([a-f0-9]{8})$/);
      if (!alias || agent.provider !== agentProviderId(alias[1], agent.filePath)) {
        return { ...agent, baseProvider: agent.provider, transportOverride: "inherit" };
      }
      const section = readSection(mainText, `model_providers.${agent.provider}`);
      const enabled = readTomlKey(section, "supports_websockets");
      return {
        ...agent,
        baseProvider: alias[1],
        transportOverride: enabled === true ? "websocket" : enabled === false ? "http" : "inherit",
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

function loadWorkspace(customPaths = {}) {
  const paths = { ...defaultPaths(), ...customPaths };
  if (!fs.existsSync(paths.mainConfigPath)) {
    throw new Error(`Codex 主配置不存在：${paths.mainConfigPath}`);
  }
  const main = parseMainConfig(paths.mainConfigPath);
  const agents = listAgents(paths.agentsDirectory, main.rawText);
  return {
    paths,
    main: { ...main, connection: { ...main.connection, apiKey: undefined } },
    connectionSecretPresent: Boolean(main.connection.apiKey),
    agents,
  };
}

function safeTimestamp(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, "-");
}

function createSnapshot(files, backupRoot, reason = "配置写入前自动备份") {
  fs.mkdirSync(backupRoot, { recursive: true });
  const baseId = safeTimestamp();
  let id = baseId;
  for (let suffix = 1; fs.existsSync(path.join(backupRoot, id)); suffix++) id = `${baseId}-${suffix}`;
  const directory = path.join(backupRoot, id);
  fs.mkdirSync(directory, { recursive: true });
  const manifest = { id, createdAt: new Date().toISOString(), reason, files: [] };

  for (const filePath of [...new Set(files)]) {
    if (!fs.existsSync(filePath)) continue;
    const basename = path.basename(filePath);
    const relativeName = basename === "config.toml" || basename === "cpa-model-switcher-catalog.json"
      ? basename
      : path.join("agents", basename);
    const destination = path.join(directory, relativeName);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(filePath, destination);
    manifest.files.push({ originalPath: filePath, backupPath: relativeName });
  }
  fs.writeFileSync(path.join(directory, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
  return { ...manifest, directory };
}

function atomicWrite(filePath, content) {
  const directory = path.dirname(filePath);
  const tempPath = path.join(directory, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(tempPath, content, { encoding: "utf8", flag: "wx" });
  try {
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    if (fs.existsSync(tempPath)) fs.rmSync(tempPath, { force: true });
    throw error;
  }
}

function validateModelConfig(text, filePath) {
  const root = rootRoutingSettings(text);
  const model = root.get("model")?.value;
  const provider = root.get("model_provider")?.value;
  if (!model || !provider) throw new Error(`配置校验失败：${filePath} 缺少 model 或 model_provider`);
}

function modelFamily(modelId) {
  const value = String(modelId || "").toLowerCase();
  if (value.includes("gemini")) return "gemini";
  if (value.includes("claude")) return "claude";
  if (value.includes("grok")) return "grok";
  if (value.includes("gpt")) return "gpt";
  return "other";
}

function prepareModelCatalog(mainText, mainConfigPath, codexHome, modelIds) {
  const targetName = CPA_CATALOG_NAME;
  const catalogPath = path.join(codexHome, targetName);
  const configuredPath = String(rootRoutingSettings(mainText).get("model_catalog_json")?.value || "").trim();
  const sourcePath = configuredPath
    ? (path.isAbsolute(configuredPath) ? path.resolve(configuredPath) : path.resolve(path.dirname(mainConfigPath), configuredPath))
    : catalogPath;
  let sourceModels = [];
  if (fs.existsSync(sourcePath)) {
    let sourceCatalog;
    try {
      sourceCatalog = JSON.parse(fs.readFileSync(sourcePath, "utf8"));
    } catch (error) {
      throw new Error(`模型目录无法解析（${sourcePath}）：${error.message}`);
    }
    if (!Array.isArray(sourceCatalog.models)) throw new Error(`模型目录格式无效（${sourcePath}）：缺少 models 数组。`);
    sourceModels = sourceCatalog.models.filter((item) => item && typeof item === "object");
  }
  const native = localModels(codexHome);
  const advertised = new Map();
  for (const item of Array.isArray(modelIds) ? modelIds : [modelIds]) {
    const id = String((typeof item === 'string' ? item : item?.id) || '').trim();
    if (id && (!advertised.has(id) || item?.id)) advertised.set(id, item);
  }
  const desiredIds = [...advertised.keys()];
  const models = desiredIds.map((modelId, index) => {
    const exact = sourceModels.find((item) => String(item.slug || "") === modelId);
    const family = modelFamily(modelId);
    const defaultContextWindow = family === "gemini" ? 1048576 : 500000;
    const base = exact ? { ...exact } : {
      availability_nux: null,
      base_instructions: "You are Codex, a coding agent. You and the user share the same workspace and collaborate to achieve the user's goals.",
      context_window: defaultContextWindow,
      default_reasoning_summary: "none",
      effective_context_window_percent: 95,
      experimental_supported_tools: [],
      input_modalities: ["text", "image"],
      max_context_window: defaultContextWindow,
      shell_type: "shell_command",
      support_verbosity: false,
      supported_in_api: true,

      supports_image_detail_original: false,
      supports_parallel_tool_calls: false,
      supports_reasoning_summaries: true,
      supports_search_tool: false,
      truncation_policy: { limit: 10000, mode: "bytes" },
      upgrade: null,
      visibility: "list",
    };
    delete base.default_service_tier;
    return {
      ...base,
      ...controlsFor(modelId, exact, native.get(modelId), advertised.get(modelId)),
      slug: modelId,
      display_name: exact?.display_name || modelId,
      description: exact?.description || modelId,
      // A new model must not inherit a different model's manually edited window.
      context_window: exact?.context_window ?? defaultContextWindow,
      max_context_window: exact?.max_context_window ?? defaultContextWindow,
      effective_context_window_percent: exact?.effective_context_window_percent ?? 95,
      priority: 1000 + index,
      visibility: "list",
      supported_in_api: true,
      upgrade: null,
    };
  });
  return {
    mainText: updateTopLevel(mainText, { model_catalog_json: targetName }),
    filePath: catalogPath,
    sourcePath,
    content: `${JSON.stringify({ models }, null, 2)}\n`,
    generatedCount: models.length,
  };
}

function syncModelCatalog(customPaths = {}, modelIds = []) {
  const custom = customPaths || {};
  const paths = { ...defaultPaths(), ...custom };
  if (!custom.codexHome && custom.mainConfigPath) {
    paths.codexHome = path.dirname(custom.mainConfigPath);
  }
  const originalMainText = fs.readFileSync(paths.mainConfigPath, "utf8");
  // A CPA fetch that finishes after restoring the official route must not reattach its catalog.
  if ((rootRoutingSettings(originalMainText).get("model_provider")?.value || OFFICIAL_PROVIDER) === OFFICIAL_PROVIDER) {
    return { changed: false, skipped: true };
  }
  const catalog = prepareModelCatalog(
    originalMainText,
    paths.mainConfigPath,
    paths.codexHome,
    modelIds,
  );
  const existingCatalog = fs.existsSync(catalog.filePath)
    ? fs.readFileSync(catalog.filePath, "utf8")
    : null;
  const catalogChanged = existingCatalog !== catalog.content;
  const configChanged = originalMainText !== catalog.mainText;

  if (catalogChanged) atomicWrite(catalog.filePath, catalog.content);
  if (configChanged) atomicWrite(paths.mainConfigPath, catalog.mainText);

  return {
    filePath: catalog.filePath,
    generatedCount: catalog.generatedCount,
    changed: catalogChanged || configChanged,
    catalogChanged,
    configChanged,
  };
}

function modelCatalogPath(customPaths = {}) {
  const paths = { ...defaultPaths(), ...customPaths };
  const codexHome = !customPaths.codexHome && customPaths.mainConfigPath
    ? path.dirname(customPaths.mainConfigPath)
    : paths.codexHome;
  return path.join(codexHome, CPA_CATALOG_NAME);
}

function readModelCatalogSettings(customPaths = {}) {
  const filePath = modelCatalogPath(customPaths);
  if (!fs.existsSync(filePath)) return { filePath, models: [] };
  const catalog = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (!Array.isArray(catalog.models)) throw new Error("模型目录格式无效：缺少 models 数组。");
  return {
    filePath,
    models: catalog.models.filter((model) => model && typeof model.slug === "string").map((model) => ({
      id: model.slug,
      displayName: String(model.display_name || model.slug),
      contextWindow: model.context_window,
      maxContextWindow: model.max_context_window,
      effectiveContextWindowPercent: model.effective_context_window_percent,
      efforts: effortsOf(model), defaultEffort: model.default_reasoning_level, fast: Boolean(fastOf(model)),
    })),
  };
}

function updateModelCatalogSettings(customPaths = {}, modelId, settings = {}, backupRoot) {
  const filePath = modelCatalogPath(customPaths);
  const id = String(modelId || "").trim();
  if (!id || !fs.existsSync(filePath)) throw new Error("模型目录不存在，请先刷新 CPA 模型。");
  const text = fs.readFileSync(filePath, "utf8");
  const catalog = JSON.parse(text);
  if (!Array.isArray(catalog.models)) throw new Error("模型目录格式无效：缺少 models 数组。");
  const model = catalog.models.find((item) => item && item.slug === id);
  if (!model) throw new Error(`模型 ${id} 不在当前目录中，请先刷新模型列表。`);

  const integer = (value, name, min, max) => {
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      throw new Error(`${name} 必须是 ${min}～${max} 的整数。`);
    }
    return value;
  };
  const contextWindow = integer(settings.contextWindow, "上下文窗口", 1, 100000000);
  const maxContextWindow = integer(settings.maxContextWindow, "最大上下文窗口", 1, 100000000);
  const effectiveContextWindowPercent = integer(settings.effectiveContextWindowPercent, "有效上下文比例", 1, 100);
  if (maxContextWindow < contextWindow) throw new Error("最大上下文窗口不能小于上下文窗口。");
  const displayName = String(settings.displayName || "").trim();
  if (!displayName || displayName.length > 120) throw new Error("显示名称不能为空或超过 120 个字符。");

  if (settings.efforts !== undefined) {
    Object.assign(model, controls(settings.efforts, settings.defaultEffort, settings.fast));
    delete model.default_service_tier;
  }
  model.context_window = contextWindow;
  model.max_context_window = maxContextWindow;
  model.effective_context_window_percent = effectiveContextWindowPercent;
  model.display_name = displayName;
  const content = `${JSON.stringify(catalog, null, 2)}\n`;
  if (content !== text) {
    if (backupRoot) createSnapshot([filePath], backupRoot, `修改模型 ${id} 前自动备份`);
    atomicWrite(filePath, content);
  }
  return readModelCatalogSettings(customPaths);
}

function normalizeRolePayload(payload = {}) {
  const role = payload.role || payload;
  const id = String(role.id || "").trim();
  if (!/^[a-z][a-z0-9_]*$/.test(id)) {
    throw new Error("角色标识必须以小写字母开头，并且只能包含小写字母、数字和下划线。");
  }
  const description = String(role.description || "").replace(/\s+/g, " ").trim();
  if (!description) throw new Error("请填写角色职责说明。");
  const provider = String(role.provider || "").trim();
  const model = String(role.model || "").trim();
  if (!provider || !model) throw new Error("角色缺少提供方或模型。");
  const reasoningEffort = String(role.reasoningEffort || "high").trim();
  const allowedEfforts = new Set(["none", "low", "medium", "high", "xhigh", "max", "ultra"]);
  if (!allowedEfforts.has(reasoningEffort)) throw new Error(`不支持的推理强度：${reasoningEffort}`);
  const sandboxMode = String(role.sandboxMode || "read-only").trim();
  const allowedSandboxes = new Set(["read-only", "workspace-write", "danger-full-access"]);
  if (!allowedSandboxes.has(sandboxMode)) throw new Error(`不支持的沙箱模式：${sandboxMode}`);
  return { id, description, provider, model, reasoningEffort, sandboxMode };
}

function roleFileText(role) {
  return [
    `name = ${encodeTomlValue(role.id)}`,
    `description = ${encodeTomlValue(role.description)}`,
    `model_provider = ${encodeTomlValue(role.provider)}`,
    `model = ${encodeTomlValue(role.model)}`,
    `model_reasoning_effort = ${encodeTomlValue(role.reasoningEffort)}`,
    `sandbox_mode = ${encodeTomlValue(role.sandboxMode)}`,
    "",
  ].join("\n");
}

function createRole(payload, backupRoot) {
  const paths = { ...defaultPaths(), ...(payload.paths || {}) };
  const role = normalizeRolePayload(payload);
  const filePath = path.join(paths.agentsDirectory, `${role.id}.toml`);
  if (fs.existsSync(filePath)) throw new Error(`角色 ${role.id} 已存在。`);

  let mainText = fs.readFileSync(paths.mainConfigPath, "utf8");
  if (sectionBounds(mainText, `agents.${role.id}`)) {
    throw new Error(`主配置中已经注册了角色 ${role.id}。`);
  }
  const snapshot = createSnapshot(
    [paths.mainConfigPath],
    backupRoot,
    payload.reason || `新增子代理角色 ${role.id} 前自动备份`,
  );
  mainText = updateSection(mainText, `agents.${role.id}`, {
    description: role.description,
    config_file: filePath,
  });
  const agentText = roleFileText(role);
  validateModelConfig(agentText, filePath);
  fs.mkdirSync(paths.agentsDirectory, { recursive: true });
  atomicWrite(filePath, agentText);
  try {
    atomicWrite(paths.mainConfigPath, mainText);
  } catch (error) {
    fs.rmSync(filePath, { force: true });
    throw error;
  }
  return { role: parseAgentFile(filePath), snapshot };
}

function updateRole(payload, backupRoot) {
  const paths = { ...defaultPaths(), ...(payload.paths || {}) };
  const role = normalizeRolePayload(payload);
  const filePath = path.resolve(String(payload.role?.filePath || payload.filePath || ""));
  const agentsRoot = `${path.resolve(paths.agentsDirectory)}${path.sep}`.toLowerCase();
  if (!filePath.toLowerCase().startsWith(agentsRoot) || path.extname(filePath).toLowerCase() !== ".toml") {
    throw new Error("角色文件必须位于 Codex agents 目录中。");
  }
  if (path.basename(filePath, ".toml") !== role.id) throw new Error("已有角色的标识不能直接修改。");
  if (!fs.existsSync(filePath)) throw new Error(`角色文件不存在：${filePath}`);

  let agentText = fs.readFileSync(filePath, "utf8");
  if (payload.role?.originalHash || payload.originalHash) {
    const originalHash = payload.role?.originalHash || payload.originalHash;
    const currentHash = crypto.createHash("sha256").update(agentText).digest("hex");
    if (currentHash !== originalHash) {
      throw new Error(`${path.basename(filePath)} 已被其他程序修改，请重新加载后再保存。`);
    }
  }
  const snapshot = createSnapshot(
    [paths.mainConfigPath, filePath],
    backupRoot,
    payload.reason || `更新子代理角色 ${role.id} 前自动备份`,
  );
  agentText = updateTopLevel(agentText, {
    name: role.id,
    description: role.description,
    model_provider: role.provider,
    model: role.model,
    model_reasoning_effort: role.reasoningEffort,
    sandbox_mode: role.sandboxMode,
  });
  validateModelConfig(agentText, filePath);
  let mainText = fs.readFileSync(paths.mainConfigPath, "utf8");
  mainText = updateSection(mainText, `agents.${role.id}`, {
    description: role.description,
    config_file: filePath,
  });
  atomicWrite(filePath, agentText);
  atomicWrite(paths.mainConfigPath, mainText);
  return { role: parseAgentFile(filePath), snapshot };
}

// Keep the old feature gate alongside the edit so snapshots remain self-contained.
function fastPicker(text, restore = false) {
  const bounds = sectionBounds(text, 'features');
  const body = bounds ? text.slice(bounds.bodyStart, bounds.end) : '';
  const setting = /^([ \t]*fast_mode[ \t]*=[ \t]*)(true|false)([^\r\n]*)/m;
  const marker = ' # cpa-model-switcher:fast-picker';
  let next = body;
  if (restore) {
    next = body.replace(setting, (line, prefix, value, tail) => {
      if (value !== 'true') return line;
      if (tail === marker + ':added') return '';
      if (tail.endsWith(marker + ':disabled')) return prefix + 'false' + tail.slice(0, -(marker + ':disabled').length);
      return line;
    });
  } else if (setting.test(body)) {
    next = body.replace(setting, (line, prefix, value, tail) => value === 'true' ? line : prefix + 'true' + tail + marker + ':disabled');
  } else {
    const line = `fast_mode = true${marker}:added\n`;
    if (!bounds) return text.trimEnd() + '\n\n[features]\n' + line;
    next = body + (body.endsWith('\n') ? '' : '\n') + line;
  }
  return bounds ? text.slice(0, bounds.bodyStart) + next + text.slice(bounds.end) : text;
}

function saveSpeed(paths, tier, expected, backupRoot) {
  if (!['default','fast'].includes(tier)) throw new Error('无效速度');
  const file = paths.mainConfigPath;
  const main = parseMainConfig(file);
  if (main.provider !== expected.provider || main.model !== expected.model || main.serviceTier !== expected.serviceTier)
    throw new Error('配置已变化，请重新加载后再保存速度。');
  const updated = fastPicker(updateTopLevel(main.rawText, {service_tier:tier}));
  if (updated !== main.rawText) {
    createSnapshot([file], backupRoot, '仅保存速度前自动备份');
    if (fs.readFileSync(file,'utf8') !== main.rawText) throw new Error('配置已变化，请重新加载。');
    atomicWrite(file,updated);
  }
  return parseMainConfig(file).serviceTier;
}

function restoreOfficialEndpoint(customPaths, backupRoot) {
  const paths = { ...defaultPaths(), ...customPaths };
  const original = fs.readFileSync(paths.mainConfigPath, "utf8");
  const settings = rootRoutingSettings(original);
  const catalog = settings.get("model_catalog_json");
  const catalogPath = catalog && path.resolve(path.dirname(paths.mainConfigPath), catalog.value);
  const generatedPath = path.resolve(modelCatalogPath(customPaths));
  const entries = [settings.get("model_provider"), settings.get("openai_base_url")];
  if (catalogPath && path.relative(generatedPath, catalogPath) === "") entries.push(catalog);
  let updated = original;
  for (const { start, end } of entries.filter(Boolean).sort((a, b) => b.start - a.start)) {
    updated = updated.slice(0, start) + updated.slice(end);
  }
  updated = fastPicker(updated, true);
  if (updated === original) return { changed: false };
  const snapshot = createSnapshot([paths.mainConfigPath], backupRoot, "恢复官方默认请求地址前自动备份");
  atomicWrite(paths.mainConfigPath, updated);
  return { changed: true, snapshot };
}

function applyConfiguration(payload, backupRoot) {
  if (payload.main?.provider === OFFICIAL_PROVIDER) {
    throw new Error("openai 是 Codex 内置提供方，不能作为 CPA 线路写入。");
  }
  const customPaths = payload.paths || {};
  const paths = { ...defaultPaths(), ...customPaths };
  if (!customPaths.codexHome && customPaths.mainConfigPath) {
    paths.codexHome = path.dirname(customPaths.mainConfigPath);
  }
  const touchedAgents = (payload.agents || []).map((agent) => agent.filePath);
  if (payload.main.serviceTier !== undefined && !["default", "fast"].includes(payload.main.serviceTier)) {
    throw new Error(`不支持的服务档位：${payload.main.serviceTier}`);
  }
  let mainText = fs.readFileSync(paths.mainConfigPath, "utf8");
  const catalog = prepareModelCatalog(
    mainText,
    paths.mainConfigPath,
    paths.codexHome,
    [...(payload.catalogModels || []), payload.main.model],
  );
  mainText = catalog.mainText;
  const snapshot = createSnapshot(
    [paths.mainConfigPath, ...(fs.existsSync(catalog.filePath) ? [catalog.filePath] : []), ...touchedAgents],
    backupRoot,
    payload.reason || "配置写入前自动备份",
  );

  mainText = updateTopLevel(mainText, {
    model_provider: payload.main.provider,
    model: payload.main.model,
    model_reasoning_effort: payload.main.reasoningEffort,
    service_tier: payload.main.serviceTier,
  });
  if (payload.main.serviceTier !== undefined) {
    // The feature gate enables the picker. The tier alone selects normal vs fast.
    mainText = fastPicker(mainText);
  }

  const providerUpdates = {};
  if (payload.connection?.name) providerUpdates.name = payload.connection.name;
  if (payload.connection?.baseUrl) providerUpdates.base_url = payload.connection.baseUrl;
  if (payload.connection?.apiKey) providerUpdates.experimental_bearer_token = payload.connection.apiKey;
  providerUpdates.wire_api = payload.connection?.wireApi || "responses";
  providerUpdates.requires_openai_auth = false;
  if (typeof payload.connection?.supportsWebsockets === "boolean") {
    providerUpdates.supports_websockets = payload.connection.supportsWebsockets;
  }
  if (Object.keys(providerUpdates).length) {
    mainText = updateSection(mainText, `model_providers.${payload.main.provider}`, providerUpdates);
  }
  validateModelConfig(splitTopLevel(mainText).top, paths.mainConfigPath);

  const preparedAgents = [];
  for (const agent of payload.agents || []) {
    let text = fs.readFileSync(agent.filePath, "utf8");
    if (agent.originalHash) {
      const currentHash = crypto.createHash("sha256").update(text).digest("hex");
      if (currentHash !== agent.originalHash) {
        throw new Error(`${path.basename(agent.filePath)} 已被其他程序修改，请重新加载后再保存。`);
      }
    }
    const transport = agent.transportOverride || "inherit";
    if (!["inherit", "websocket", "http"].includes(transport)) {
      throw new Error(`不支持的子代理连接方式：${transport}`);
    }
    let provider = agent.provider;
    if (transport !== "inherit") {
      const result = upsertAgentProvider(mainText, provider, agent.filePath, transport === "websocket");
      provider = result.alias;
      mainText = result.text;
    }
    text = updateTopLevel(text, {
      model_provider: provider,
      model: agent.model,
      model_reasoning_effort: agent.reasoningEffort,
    });
    validateModelConfig(text, agent.filePath);
    preparedAgents.push({ filePath: agent.filePath, text });
  }

  const verifyRoute = (text) => {
    const routing = rootRoutingSettings(text);
    const section = readSection(text, `model_providers.${payload.main.provider}`);
    const url = readTomlKey(section, "base_url");
    if (routing.get("model_provider")?.value !== payload.main.provider ||
        routing.get("model_catalog_json")?.value !== CPA_CATALOG_NAME || !url ||
        (payload.connection?.baseUrl && url !== payload.connection.baseUrl) ||
        readTomlKey(section, "requires_openai_auth") !== false ||
        (payload.connection?.apiKey && readTomlKey(section, "experimental_bearer_token") !== payload.connection.apiKey)) {
      throw new Error("CPA 线路校验失败，请检查提供方、请求地址和认证设置后重新加载。");
    }
  };
  verifyRoute(mainText);
  if (catalog.content) atomicWrite(catalog.filePath, catalog.content);
  atomicWrite(paths.mainConfigPath, mainText);
  for (const agent of preparedAgents) atomicWrite(agent.filePath, agent.text);
  verifyRoute(fs.readFileSync(paths.mainConfigPath, "utf8"));
  return {
    snapshot,
    modelCatalog: {
      filePath: catalog.filePath,
      generatedCount: catalog.generatedCount,
    },
  };
}

function listSnapshots(backupRoot) {
  if (!fs.existsSync(backupRoot)) return [];
  return fs
    .readdirSync(backupRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const directory = path.join(backupRoot, entry.name);
      const manifestPath = path.join(directory, "manifest.json");
      if (!fs.existsSync(manifestPath)) return null;
      try {
        return { ...JSON.parse(fs.readFileSync(manifestPath, "utf8")), directory };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

function restoreSnapshot(snapshotDirectory, safetyBackupRoot) {
  const manifestPath = path.join(snapshotDirectory, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const currentFiles = manifest.files.map((item) => item.originalPath).filter(fs.existsSync);
  const safety = createSnapshot(currentFiles, safetyBackupRoot, `恢复 ${manifest.id} 前的安全备份`);
  for (const item of manifest.files) {
    const source = path.join(snapshotDirectory, item.backupPath);
    if (!fs.existsSync(source)) throw new Error(`备份文件缺失：${item.backupPath}`);
    atomicWrite(item.originalPath, fs.readFileSync(source, "utf8"));
  }
  return { restored: manifest, safety };
}

function readConnectionSecret(mainConfigPath) {
  return parseMainConfig(mainConfigPath).connection.apiKey;
}

module.exports = {
  OFFICIAL_PROVIDER,
  defaultPaths,
  readTomlKey,
  replaceTomlKey,
  updateTopLevel,
  updateSection,
  agentProviderId,
  upsertAgentProvider,
  parseMainConfig,
  parseAgentFile,
  listAgents,
  loadWorkspace,
  createSnapshot,
  prepareModelCatalog,
  syncModelCatalog,
  modelCatalogPath,
  readModelCatalogSettings,
  updateModelCatalogSettings,
  createRole,
  updateRole,
  applyConfiguration,
  saveSpeed,
  restoreOfficialEndpoint,
  listSnapshots,
  restoreSnapshot,
  readConnectionSecret,
};
