const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const service = require("../src/config-service.cjs");

function tempWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cpa-model-switcher-"));
  const codexHome = path.join(root, ".codex");
  const agentsDirectory = path.join(codexHome, "agents");
  const backupRoot = path.join(root, "backups");
  fs.mkdirSync(agentsDirectory, { recursive: true });
  const mainConfigPath = path.join(codexHome, "config.toml");
  fs.writeFileSync(mainConfigPath, `# keep-main-comment\nsandbox_mode = "danger-full-access"\nmodel_provider = "cpa_direct"\nmodel = "gpt-old"\nmodel_reasoning_effort = "medium"\n\n[model_providers.cpa_direct]\n# keep-provider-comment\nbase_url = "https://cpa.example/v1"\nexperimental_bearer_token = "secret"\nwire_api = "responses"\nsupports_websockets = false\n\n[features]\nhooks = true\n`, "utf8");
  const agentPath = path.join(agentsDirectory, "default.toml");
  fs.writeFileSync(agentPath, `name = "default"\ndescription = "General read-only scout."\n# keep-agent-comment\nmodel_provider = "cpa_direct"\nmodel = "agent-old"\nmodel_reasoning_effort = "low"\nsandbox_mode = "read-only"\n`, "utf8");
  return { root, codexHome, mainConfigPath, agentsDirectory, backupRoot, agentPath };
}

test("loads main and agent configuration without exposing secret", () => {
  const ws = tempWorkspace();
  const loaded = service.loadWorkspace({ codexHome: ws.codexHome, mainConfigPath: ws.mainConfigPath, agentsDirectory: ws.agentsDirectory });
  assert.equal(loaded.main.model, "gpt-old");
  assert.equal(loaded.main.connection.baseUrl, "https://cpa.example/v1");
  assert.equal(loaded.main.connection.apiKey, undefined);
  assert.equal(loaded.connectionSecretPresent, true);
  assert.equal(loaded.agents[0].model, "agent-old");
  assert.equal(loaded.agents[0].description, "General read-only scout.");
});

test("updates only selected top-level and provider values", () => {
  const input = `# comment\nmodel = "old"\nmodel_provider = "cpa_direct"\n\n[model_providers.cpa_direct]\nbase_url = "https://old/v1"\nsupports_websockets = false\n\n[features]\nhooks = true\n`;
  let output = service.updateTopLevel(input, { model: "grok-4.6" });
  output = service.updateSection(output, "model_providers.cpa_direct", { supports_websockets: true });
  assert.match(output, /# comment/);
  assert.match(output, /model = "grok-4.6"/);
  assert.match(output, /supports_websockets = true/);
  assert.match(output, /\[features\]\nhooks = true/);
});

test("applies configuration, preserves comments, and creates a snapshot", () => {
  const ws = tempWorkspace();
  const agent = service.parseAgentFile(ws.agentPath);
  const result = service.applyConfiguration({
    paths: { codexHome: ws.codexHome, mainConfigPath: ws.mainConfigPath, agentsDirectory: ws.agentsDirectory },
    main: { provider: "cpa_direct", model: "grok-4.6", reasoningEffort: "high" },
    connection: { baseUrl: "https://new.example/v1", supportsWebsockets: true },
    agents: [{ filePath: ws.agentPath, originalHash: agent.hash, provider: "cpa_direct", model: "grok-4.6", reasoningEffort: "high" }],
  }, ws.backupRoot);
  const main = fs.readFileSync(ws.mainConfigPath, "utf8");
  const child = fs.readFileSync(ws.agentPath, "utf8");
  assert.match(main, /# keep-main-comment/);
  assert.match(main, /# keep-provider-comment/);
  assert.match(main, /model = "grok-4.6"/);
  assert.match(main, /base_url = "https:\/\/new.example\/v1"/);
  assert.match(main, /supports_websockets = true/);
  assert.match(child, /# keep-agent-comment/);
  assert.match(child, /model = "grok-4.6"/);
  assert.ok(fs.existsSync(path.join(result.snapshot.directory, "manifest.json")));
});

test("restores a snapshot and creates a safety snapshot", () => {
  const ws = tempWorkspace();
  const snapshot = service.createSnapshot([ws.mainConfigPath, ws.agentPath], ws.backupRoot, "original");
  fs.writeFileSync(ws.mainConfigPath, `model_provider = "cpa_direct"\nmodel = "changed"\n`, "utf8");
  const restored = service.restoreSnapshot(snapshot.directory, ws.backupRoot);
  assert.match(fs.readFileSync(ws.mainConfigPath, "utf8"), /model = "gpt-old"/);
  assert.equal(restored.restored.id, snapshot.id);
  assert.ok(fs.existsSync(restored.safety.directory));
});

test("rejects an externally modified agent file", () => {
  const ws = tempWorkspace();
  const agent = service.parseAgentFile(ws.agentPath);
  fs.appendFileSync(ws.agentPath, "# external change\n", "utf8");
  assert.throws(() => service.applyConfiguration({
    paths: { mainConfigPath: ws.mainConfigPath, agentsDirectory: ws.agentsDirectory },
    main: { provider: "cpa_direct", model: "grok-4.6", reasoningEffort: "high" },
    connection: {},
    agents: [{ filePath: ws.agentPath, originalHash: agent.hash, provider: "cpa_direct", model: "grok-4.6", reasoningEffort: "high" }],
  }, ws.backupRoot), /已被其他程序修改/);
});

test("creates and activates a new provider section", () => {
  const ws = tempWorkspace();
  const agent = service.parseAgentFile(ws.agentPath);
  service.applyConfiguration({
    paths: { mainConfigPath: ws.mainConfigPath, agentsDirectory: ws.agentsDirectory },
    main: { provider: "cpa_backup", model: "gemini-3.8-flash-high", reasoningEffort: "high" },
    connection: { name: "备用 CPA", baseUrl: "https://backup.example/v1", apiKey: "backup-secret", wireApi: "responses", supportsWebsockets: false },
    agents: [{ filePath: ws.agentPath, originalHash: agent.hash, provider: "cpa_backup", model: "gemini-3.8-flash-high", reasoningEffort: "high" }],
  }, ws.backupRoot);
  const main = fs.readFileSync(ws.mainConfigPath, "utf8");
  const child = fs.readFileSync(ws.agentPath, "utf8");
  assert.match(main, /model_provider = "cpa_backup"/);
  assert.match(main, /\[model_providers\.cpa_backup\]/);
  assert.match(main, /name = "备用 CPA"/);
  assert.match(main, /base_url = "https:\/\/backup.example\/v1"/);
  assert.match(main, /experimental_bearer_token = "backup-secret"/);
  assert.match(child, /model_provider = "cpa_backup"/);
});

test("Fast preference writes service_tier and can be switched off", () => {
  const ws = tempWorkspace();
  const paths = { codexHome: ws.codexHome, mainConfigPath: ws.mainConfigPath, agentsDirectory: ws.agentsDirectory };
  const payload = { paths, main: { provider: "cpa_direct", model: "gpt-fast", reasoningEffort: "high", serviceTier: "fast" }, connection: {}, agents: [] };
  service.applyConfiguration(payload, ws.backupRoot);
  assert.equal(service.parseMainConfig(ws.mainConfigPath).serviceTier, "fast");
  assert.match(fs.readFileSync(ws.mainConfigPath, "utf8"), /\[features\][\s\S]*fast_mode = true/);
  service.applyConfiguration({ ...payload, main: { ...payload.main, serviceTier: "default" } }, ws.backupRoot);
  assert.equal(service.parseMainConfig(ws.mainConfigPath).serviceTier, "default");
  assert.match(fs.readFileSync(ws.mainConfigPath, "utf8"), /\[features\][\s\S]*fast_mode = true/);
});

test("independent subagent WebSocket and HTTP providers preserve the base provider", () => {
  const ws = tempWorkspace();
  const secondPath = path.join(ws.agentsDirectory, "research.toml");
  fs.writeFileSync(secondPath, 'name = "research"\nmodel_provider = "cpa_direct"\nmodel = "grok-4.6"\n', "utf8");
  const mainBefore = fs.readFileSync(ws.mainConfigPath, "utf8");
  const first = service.parseAgentFile(ws.agentPath);
  const second = service.parseAgentFile(secondPath);
  const paths = { codexHome: ws.codexHome, mainConfigPath: ws.mainConfigPath, agentsDirectory: ws.agentsDirectory };
  const payload = {
    paths,
    main: { provider: "cpa_direct", model: "gpt-main", reasoningEffort: "high", serviceTier: "fast" },
    connection: { supportsWebsockets: false },
    agents: [
      { filePath: ws.agentPath, originalHash: first.hash, provider: "cpa_direct", model: "gpt-child", reasoningEffort: "high", transportOverride: "websocket" },
      { filePath: secondPath, originalHash: second.hash, provider: "cpa_direct", model: "grok-4.6", reasoningEffort: "high", transportOverride: "http" },
    ],
  };
  service.applyConfiguration(payload, ws.backupRoot);
  const main = fs.readFileSync(ws.mainConfigPath, "utf8");
  const firstAlias = service.agentProviderId("cpa_direct", ws.agentPath);
  const secondAlias = service.agentProviderId("cpa_direct", secondPath);
  assert.match(main, /\[model_providers\.cpa_direct\][\s\S]*?supports_websockets = false/);
  assert.match(main, new RegExp(`\\[model_providers\\.${firstAlias}\\][\\s\\S]*?supports_websockets = true`));
  assert.match(main, new RegExp(`\\[model_providers\\.${secondAlias}\\][\\s\\S]*?supports_websockets = false`));
  assert.match(fs.readFileSync(ws.agentPath, "utf8"), new RegExp(`model_provider = "${firstAlias}"`));
  assert.match(fs.readFileSync(secondPath, "utf8"), new RegExp(`model_provider = "${secondAlias}"`));
  assert.match(mainBefore, /# keep-main-comment/);
  const loaded = service.loadWorkspace(paths);
  assert.equal(loaded.agents.find((a) => a.id === "default").transportOverride, "websocket");
  assert.equal(loaded.agents.find((a) => a.id === "research").transportOverride, "http");

  const updatedFirst = service.parseAgentFile(ws.agentPath);
  service.applyConfiguration({
    ...payload,
    agents: [{ filePath: ws.agentPath, originalHash: updatedFirst.hash, provider: "cpa_direct", model: "gpt-child", reasoningEffort: "high", transportOverride: "inherit" }],
  }, ws.backupRoot);
  assert.equal(service.loadWorkspace(paths).agents.find((a) => a.id === "default").transportOverride, "inherit");
  assert.match(fs.readFileSync(ws.agentPath, "utf8"), /model_provider = "cpa_direct"/);
});

test("generates an independent model catalog from the active CPA model list", () => {
  const ws = tempWorkspace();
  const legacyCatalogPath = path.join(ws.codexHome, "cc-switch-model-catalog.json");
  fs.writeFileSync(legacyCatalogPath, JSON.stringify({ models: [{
    slug: "gpt-template",
    display_name: "gpt-template",
    description: "template",
    context_window: 500000,
    max_context_window: 500000,
    priority: 1000,
    visibility: "list",
    supported_in_api: true,
  }] }, null, 2), "utf8");
  const mainBefore = service.updateTopLevel(fs.readFileSync(ws.mainConfigPath, "utf8"), {
    model_catalog_json: "cc-switch-model-catalog.json",
  });
  fs.writeFileSync(ws.mainConfigPath, mainBefore, "utf8");
  const originalLegacy = fs.readFileSync(legacyCatalogPath, "utf8");
  const agent = service.parseAgentFile(ws.agentPath);
  const result = service.applyConfiguration({
    paths: { codexHome: ws.codexHome, mainConfigPath: ws.mainConfigPath, agentsDirectory: ws.agentsDirectory },
    main: { provider: "cpa_direct", model: "claude-opus-4-6-thinking", reasoningEffort: "high" },
    catalogModels: ["claude-opus-4-6-thinking", "gemini-3.5-flash-lite"],
    connection: {},
    agents: [{ filePath: ws.agentPath, originalHash: agent.hash, provider: "cpa_direct", model: "claude-opus-4-6-thinking", reasoningEffort: "high" }],
  }, ws.backupRoot);
  const generatedPath = path.join(ws.codexHome, "cpa-model-switcher-catalog.json");
  const generated = JSON.parse(fs.readFileSync(generatedPath, "utf8"));
  const mainAfter = fs.readFileSync(ws.mainConfigPath, "utf8");
  assert.equal(result.modelCatalog.generatedCount, 2);
  assert.deepEqual(generated.models.map((item) => item.slug), ["claude-opus-4-6-thinking", "gemini-3.5-flash-lite"]);
  assert.match(mainAfter, /model_catalog_json = "cpa-model-switcher-catalog\.json"/);
  assert.equal(fs.readFileSync(legacyCatalogPath, "utf8"), originalLegacy);
});

test("syncs a CPA model catalog at startup without creating a backup", () => {
  const ws = tempWorkspace();
  const paths = { codexHome: ws.codexHome, mainConfigPath: ws.mainConfigPath, agentsDirectory: ws.agentsDirectory };
  const first = service.syncModelCatalog(paths, ["gpt-new", "claude-new"]);
  const catalogPath = path.join(ws.codexHome, "cpa-model-switcher-catalog.json");
  const generated = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
  const main = fs.readFileSync(ws.mainConfigPath, "utf8");
  assert.equal(first.generatedCount, 2);
  assert.equal(first.changed, true);
  assert.deepEqual(generated.models.map((item) => item.slug), ["gpt-new", "claude-new"]);
  assert.match(main, /model_catalog_json = "cpa-model-switcher-catalog\.json"/);
  assert.equal(fs.existsSync(ws.backupRoot), false);

  const second = service.syncModelCatalog(paths, ["gpt-new", "claude-new"]);
  assert.equal(second.changed, false);
  assert.equal(second.catalogChanged, false);
  assert.equal(second.configChanged, false);
});

test("saves model-specific context settings and preserves them after CPA sync and apply", () => {
  const ws = tempWorkspace();
  const paths = { codexHome: ws.codexHome, mainConfigPath: ws.mainConfigPath, agentsDirectory: ws.agentsDirectory };
  service.syncModelCatalog(paths, ["gpt-new", "claude-new"]);
  const before = service.readModelCatalogSettings(paths);
  const otherBefore = before.models.find((item) => item.id === "claude-new");
  const updated = service.updateModelCatalogSettings(paths, "gpt-new", {
    displayName: "My GPT", contextWindow: 128000, maxContextWindow: 256000,
    effectiveContextWindowPercent: 90,
  });
  assert.equal(updated.models.find((item) => item.id === "gpt-new").contextWindow, 128000);
  assert.deepEqual(updated.models.find((item) => item.id === "claude-new"), otherBefore);
  service.syncModelCatalog(paths, ["gpt-new", "claude-new"]);
  const agent = service.parseAgentFile(ws.agentPath);
  service.applyConfiguration({ paths, main: { provider: "cpa_direct", model: "gpt-new", reasoningEffort: "high" },
    catalogModels: ["gpt-new", "claude-new"], connection: {},
    agents: [{ filePath: ws.agentPath, originalHash: agent.hash, provider: "cpa_direct", model: "gpt-new", reasoningEffort: "high" }],
  }, ws.backupRoot);
  const after = service.readModelCatalogSettings(paths).models.find((item) => item.id === "gpt-new");
  assert.equal(after.displayName, "My GPT");
  assert.equal(after.contextWindow, 128000);
  assert.equal(after.maxContextWindow, 256000);
  assert.equal(after.effectiveContextWindowPercent, 90);
  assert.throws(() => service.updateModelCatalogSettings(paths, "gpt-new", {
    displayName: "x", contextWindow: 200, maxContextWindow: 100, effectiveContextWindowPercent: 90,
  }), /不能小于/);
  assert.throws(() => service.updateModelCatalogSettings(paths, "gpt-new", {
    displayName: "x", contextWindow: 128.5, maxContextWindow: 256000, effectiveContextWindowPercent: 90,
  }), /整数/);
});

test("new models do not inherit another model's customized context window", () => {
  const ws = tempWorkspace();
  const paths = { codexHome: ws.codexHome, mainConfigPath: ws.mainConfigPath };
  service.syncModelCatalog(paths, ["gpt-old"]);
  service.updateModelCatalogSettings(paths, "gpt-old", {
    displayName: "Custom", contextWindow: 32000, maxContextWindow: 64000, effectiveContextWindowPercent: 80,
  });
  service.syncModelCatalog(paths, ["gpt-old", "gpt-new"]);
  const models = service.readModelCatalogSettings(paths).models;
  assert.equal(models.find((item) => item.id === "gpt-old").contextWindow, 32000);
  assert.equal(models.find((item) => item.id === "gpt-new").contextWindow, 500000);
  assert.equal(models.find((item) => item.id === "gpt-new").effectiveContextWindowPercent, 95);
});

test("invalid catalog blocks synchronization without overwriting the original file", () => {
  const ws = tempWorkspace();
  const paths = { codexHome: ws.codexHome, mainConfigPath: ws.mainConfigPath };
  const filePath = service.modelCatalogPath(paths);
  fs.writeFileSync(filePath, "{broken json", "utf8");
  assert.throws(() => service.syncModelCatalog(paths, ["gpt-new"]), /模型目录无法解析/);
  assert.equal(fs.readFileSync(filePath, "utf8"), "{broken json");
  assert.throws(() => service.readModelCatalogSettings(paths), SyntaxError);
});

test("model settings save creates a restorable catalog snapshot", () => {
  const ws = tempWorkspace();
  const paths = { codexHome: ws.codexHome, mainConfigPath: ws.mainConfigPath };
  service.syncModelCatalog(paths, ["gpt-new"]);
  const original = fs.readFileSync(service.modelCatalogPath(paths), "utf8");
  service.updateModelCatalogSettings(paths, "gpt-new", {
    displayName: "Personal", contextWindow: 128000, maxContextWindow: 256000, effectiveContextWindowPercent: 90,
  }, ws.backupRoot);
  const snapshot = service.listSnapshots(ws.backupRoot)[0];
  assert.equal(snapshot.files[0].backupPath, "cpa-model-switcher-catalog.json");
  service.restoreSnapshot(snapshot.directory, ws.backupRoot);
  assert.equal(fs.readFileSync(service.modelCatalogPath(paths), "utf8"), original);
});

test("creates a role file and registers it in the main config", () => {
  const ws = tempWorkspace();
  const result = service.createRole({
    paths: { mainConfigPath: ws.mainConfigPath, agentsDirectory: ws.agentsDirectory },
    role: {
      id: "api_research",
      description: "Search API implementation and return file:line evidence.",
      provider: "cpa_direct",
      model: "grok-4.6",
      reasoningEffort: "high",
      sandboxMode: "read-only",
    },
  }, ws.backupRoot);
  const rolePath = path.join(ws.agentsDirectory, "api_research.toml");
  const roleText = fs.readFileSync(rolePath, "utf8");
  const mainText = fs.readFileSync(ws.mainConfigPath, "utf8");
  assert.equal(result.role.id, "api_research");
  assert.match(roleText, /description = "Search API implementation and return file:line evidence\."/);
  assert.match(roleText, /model = "grok-4\.6"/);
  assert.match(mainText, /\[agents\.api_research\]/);
  assert.match(mainText, /description = "Search API implementation and return file:line evidence\."/);
  assert.ok(fs.existsSync(path.join(result.snapshot.directory, "manifest.json")));
  assert.throws(() => service.createRole({
    paths: { mainConfigPath: ws.mainConfigPath, agentsDirectory: ws.agentsDirectory },
    role: { id: "api_research", description: "Duplicate", provider: "cpa_direct", model: "grok-4.6" },
  }, ws.backupRoot), /已存在/);
});

test("updates role details while preserving existing comments", () => {
  const ws = tempWorkspace();
  const current = service.parseAgentFile(ws.agentPath);
  const result = service.updateRole({
    paths: { mainConfigPath: ws.mainConfigPath, agentsDirectory: ws.agentsDirectory },
    role: {
      id: "default",
      filePath: ws.agentPath,
      originalHash: current.hash,
      description: "General verification and focused read-only exploration.",
      provider: "cpa_direct",
      model: "grok-4.6",
      reasoningEffort: "high",
      sandboxMode: "read-only",
    },
  }, ws.backupRoot);
  const roleText = fs.readFileSync(ws.agentPath, "utf8");
  const mainText = fs.readFileSync(ws.mainConfigPath, "utf8");
  assert.match(roleText, /# keep-agent-comment/);
  assert.match(roleText, /description = "General verification and focused read-only exploration\."/);
  assert.match(roleText, /model = "grok-4\.6"/);
  assert.match(mainText, /\[agents\.default\]/);
  assert.equal(result.role.reasoningEffort, "high");
});

test("restores the built-in endpoint without editing models, agents or saved CPA providers", (t) => {
  const ws = tempWorkspace();
  t.after(() => fs.rmSync(ws.root, { recursive: true, force: true }));
  const agent = fs.readFileSync(ws.agentPath, "utf8");
  const catalog = path.join(ws.codexHome, "cpa-model-switcher-catalog.json");
  fs.writeFileSync(catalog, '{"models":[]}');
  const previous = fs.readFileSync(ws.mainConfigPath, "utf8");
  const original = `\uFEFF"openai_base_url" = 'https://relay.example/backend-api/codex' # root override\nmodel_catalog_json = './cpa-model-switcher-catalog.json'\n${previous}\n[profiles.cpa]\nopenai_base_url = 'https://keep.example/v1'\nmodel_provider = 'cpa_direct'\n`.replace(/\n/g, "\r\n");
  fs.writeFileSync(ws.mainConfigPath, original);

  const result = service.restoreOfficialEndpoint(ws, ws.backupRoot);
  assert.equal(result.changed, true);
  assert.equal(fs.readFileSync(path.join(result.snapshot.directory, "config.toml"), "utf8"), original);
  const expected = `\uFEFF${previous.replace('model_provider = "cpa_direct"\n', '')}\n[profiles.cpa]\nopenai_base_url = 'https://keep.example/v1'\nmodel_provider = 'cpa_direct'\n`.replace(/\n/g, "\r\n");
  assert.equal(fs.readFileSync(ws.mainConfigPath, "utf8"), expected);
  assert.equal(service.parseMainConfig(ws.mainConfigPath).provider, "openai");
  assert.equal(service.parseMainConfig(ws.mainConfigPath).officialEndpointOverridden, false);
  assert.equal(fs.readFileSync(ws.agentPath, "utf8"), agent);
  assert.deepEqual(service.syncModelCatalog(ws, ["a-late-cpa-model"]), { changed: false, skipped: true });
  assert.equal(fs.readFileSync(catalog, "utf8"), '{"models":[]}');
  assert.equal(fs.readFileSync(ws.mainConfigPath, "utf8"), expected);
  assert.deepEqual(service.restoreOfficialEndpoint(ws, ws.backupRoot), { changed: false });
  assert.equal(service.listSnapshots(ws.backupRoot).length, 1);
  service.restoreSnapshot(result.snapshot.directory, ws.backupRoot);
  assert.equal(fs.readFileSync(ws.mainConfigPath, "utf8"), original);
});

test("preserves multiline TOML and an unrelated catalog when clearing an OpenAI override", (t) => {
  const ws = tempWorkspace();
  t.after(() => fs.rmSync(ws.root, { recursive: true, force: true }));
  const keep = `instructions = """
[not.a.table]
openai_base_url = 'literal text'
"""
model_catalog_json = "custom-catalog.json"
`;
  fs.writeFileSync(ws.mainConfigPath, `${keep}'model_provider' = "openai" # built-in\nopenai_base_url = "https://relay.example/v1"`);
  assert.equal(service.parseMainConfig(ws.mainConfigPath).officialEndpointOverridden, true);
  assert.equal(service.restoreOfficialEndpoint(ws, ws.backupRoot).changed, true);
  assert.equal(fs.readFileSync(ws.mainConfigPath, "utf8"), keep);
});

test("switches from CPA to official and back twice, preserving multiline instructions and auth", (t) => {
  const ws = tempWorkspace();
  t.after(() => fs.rmSync(ws.root, { recursive: true, force: true }));
  const instructions = `instructions = """\n[example]\nmodel_provider = "sample"\n"""\n`;
  fs.writeFileSync(ws.mainConfigPath, instructions + fs.readFileSync(ws.mainConfigPath, "utf8"));
  for (let i = 0; i < 2; i++) {
    service.restoreOfficialEndpoint(ws, ws.backupRoot);
    assert.equal(service.loadWorkspace(ws).main.provider, "openai");
    service.applyConfiguration({ paths: ws, main: { provider: "cpa_direct", model: "gpt-old" },
      connection: { baseUrl: "https://cpa.example/v1", apiKey: "test$1key" } }, ws.backupRoot);
    const main = service.parseMainConfig(ws.mainConfigPath);
    assert.equal(main.provider, "cpa_direct");
    assert.equal(main.connection.apiKey, "test$1key");
    assert.ok(main.rawText.startsWith(instructions));
    assert.match(main.rawText, /requires_openai_auth = false/);
    assert.match(main.rawText, /model_catalog_json = "cpa-model-switcher-catalog.json"/);
  }
});

test("updates quoted official route in place and refuses a missing CPA URL", (t) => {
  const ws = tempWorkspace();
  t.after(() => fs.rmSync(ws.root, { recursive: true, force: true }));
  const original = `'model_provider' = "openai" # current\nmodel = "gpt-old"\n`;
  fs.writeFileSync(ws.mainConfigPath, original);
  const payload = { paths: ws, main: { provider: "cpa_direct", model: "gpt-old" } };
  assert.throws(() => service.applyConfiguration(payload, ws.backupRoot), /线路校验失败/);
  assert.equal(fs.readFileSync(ws.mainConfigPath, "utf8"), original);
  service.applyConfiguration({ ...payload, connection: { baseUrl: "https://cpa.example/v1" } }, ws.backupRoot);
  const main = service.parseMainConfig(ws.mainConfigPath);
  assert.equal(main.provider, "cpa_direct");
  assert.equal(main.rawText.match(/model_provider\b/g).length, 1);
  assert.match(main.rawText, /'model_provider' = "cpa_direct" # current/);
});

test('ignores embedded model settings and restores the original Fast gate', t => {
  const ws = tempWorkspace();
  t.after(() => fs.rmSync(ws.root, {recursive:true,force:true}));
  const instructions = `developer_instructions = '''\nmodel_provider = "cpa_direct"\nmodel = "fake"\nmodel_reasoning_effort = "low"\nservice_tier = "fast"\n[features]\nfast_mode = false\n'''\n`;
  const original = instructions + `model = "actual"\nmodel_reasoning_effort = "medium"\nservice_tier = "default"\n[features]\nfast_mode = false # keep\n`;
  fs.writeFileSync(ws.mainConfigPath, original);
  const before = service.parseMainConfig(ws.mainConfigPath);
  assert.deepEqual([before.provider,before.model,before.reasoningEffort,before.serviceTier],['openai','actual','medium','default']);
  const payload = {paths:ws,main:{provider:'cpa_direct',model:'gpt-test',reasoningEffort:'high',serviceTier:'fast'},connection:{baseUrl:'https://test.invalid/v1'}};
  service.applyConfiguration(payload,ws.backupRoot);
  service.applyConfiguration(payload,ws.backupRoot);
  const after = service.parseMainConfig(ws.mainConfigPath);
  assert.ok(after.rawText.startsWith(instructions));
  assert.deepEqual([after.provider,after.model,after.reasoningEffort,after.serviceTier],['cpa_direct','gpt-test','high','fast']);
  assert.match(after.rawText,/fast_mode = true # keep/);
  service.restoreOfficialEndpoint(ws,ws.backupRoot);
  const restored = service.parseMainConfig(ws.mainConfigPath);
  assert.ok(restored.rawText.startsWith(instructions));
  assert.match(restored.rawText,/fast_mode = false # keep\n/);
  assert.doesNotMatch(restored.rawText,/fast-picker|model_catalog_json/);
});

test('migrates legacy CPA controls, uses exact native and upstream metadata, retains user overrides', t => {
  const ws = tempWorkspace();
  t.after(() => fs.rmSync(ws.root, {recursive:true,force:true}));
  const id = 'gpt-6.3-astra';
  const file = service.modelCatalogPath(ws);
  const cache = path.join(ws.codexHome,'models_cache.json');
  const native = JSON.stringify({models:[{slug:'gpt-known',supported_reasoning_levels:[{effort:'low'},{effort:'high'}],default_reasoning_level:'low',service_tiers:[],base_instructions:'not copied'}]});
  fs.writeFileSync(cache,native);
  fs.writeFileSync(file,JSON.stringify({models:[{slug:id,context_window:30000,supported_reasoning_levels:[{effort:'none',description:'Disable Thinking'},{effort:'high'}],service_tiers:[]}]}));
  const items = [id,'gpt-known',{id:'claude-test',supported_reasoning_levels:['medium','high'],additional_speed_tiers:['fast']},'gpt-image-1'];
  service.syncModelCatalog(ws,items);
  const [astra,known,claude,image] = service.readModelCatalogSettings(ws).models;
  assert.deepEqual(astra.efforts,['low','medium','high','xhigh','max','ultra']);
  assert.equal(astra.fast,true);
  assert.equal(astra.contextWindow,30000);
  assert.deepEqual(known.efforts,['low','high']);
  assert.equal(known.fast,false);
  assert.deepEqual(claude.efforts,['medium','high']);
  assert.equal(claude.fast,true);
  assert.equal(image.fast,false);
  assert.equal(fs.readFileSync(cache,'utf8'),native);
  assert.doesNotMatch(fs.readFileSync(file,'utf8'),/not copied/);
  assert.throws(()=>service.updateModelCatalogSettings(ws,id,{...astra,efforts:[]}),/推理档位/);
  service.updateModelCatalogSettings(ws,id,{...astra,efforts:['none','high'],defaultEffort:'high',fast:false});
  service.syncModelCatalog(ws,items);
  const changed = service.readModelCatalogSettings(ws).models[0];
  assert.deepEqual(changed.efforts,['none','high']);
  assert.equal(changed.fast,false);
});

test("rejects using the built-in provider as a custom CPA route", (t) => {
  const ws = tempWorkspace();
  t.after(() => fs.rmSync(ws.root, { recursive: true, force: true }));
  const original = fs.readFileSync(ws.mainConfigPath, "utf8");
  assert.throws(() => service.applyConfiguration({ paths: ws, main: { provider: "openai", model: "gpt-test" } }, ws.backupRoot), /内置提供方/);
  assert.equal(fs.readFileSync(ws.mainConfigPath, "utf8"), original);
  assert.equal(fs.existsSync(ws.backupRoot), false);
});
