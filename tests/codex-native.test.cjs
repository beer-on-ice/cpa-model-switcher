const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const service = require('../src/config-service.cjs');

for (const tier of ['default', 'fast']) test(`Codex app-server reads CPA controls (${tier})`, {skip: !process.env.CODEX_TEST_BINARY, timeout: 20000}, async t => {
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cpa-native-'));
  const mainConfigPath = path.join(codexHome, 'config.toml');
  fs.writeFileSync(mainConfigPath, 'model = "gpt-test"\n[features]\nfast_mode = false\n');
  const model = 'gpt-6.3-astra';
  service.applyConfiguration({ paths: {codexHome, mainConfigPath}, main: { provider:'cpa_direct', model, reasoningEffort:'medium', serviceTier:tier }, connection: {name:'CPA', baseUrl:'http://127.0.0.1:1/v1', apiKey:'test'} }, path.join(codexHome,'snapshots'));
  const child = spawn(process.env.CODEX_TEST_BINARY, ['app-server'], { cwd:codexHome, env:{...process.env,CODEX_HOME:codexHome,OPENAI_API_KEY:''}, stdio:['pipe','pipe','pipe'] });
  const exit = new Promise(resolve => child.once('close', resolve));
  t.after(async () => {child.kill(); await exit; fs.rmSync(codexHome,{recursive:true,force:true,maxRetries:3});});
  let errors = '';
  child.stderr.on('data', data => {errors += data});
  const lines = createInterface({input:child.stdout});
  const send = obj => child.stdin.write(JSON.stringify({jsonrpc:'2.0', ...obj})+'\n');
  const result = await new Promise((resolve,reject) => {
    child.on('error', reject);
    child.on('close', () => reject(new Error(errors.slice(-1200))));
    lines.on('line', line => {
      const r = JSON.parse(line);
      if (r.error) return reject(new Error(JSON.stringify(r.error)));
      if (r.id === 1) {send({method:'initialized'});send({method:'model/list',id:2,params:{includeHidden:true}});}
      if (r.id === 2) {
        const entry = r.result.data.find(x=>x.id===model||x.model===model);
        send({method:'config/read',id:3,params:{}});
        lines.on('line', raw => {
          const reply = JSON.parse(raw);
          if (reply.id === 3) resolve({entry,config:reply.result?.config});
        });
      }
    });
    send({method:'initialize',id:1,params:{clientInfo:{name:'cpa_test',version:'1'},capabilities:{experimentalApi:true}}});
  });
  const {entry,config} = result;
  assert.ok(entry, errors.slice(-1200));
  assert.equal(config.service_tier,tier);
  assert.equal(config.features.fast_mode,true);
  assert.equal(config.model_provider,'cpa_direct');
  assert.deepEqual(entry.supportedReasoningEfforts.map(x=>x.reasoningEffort), ['low','medium','high','xhigh','max','ultra']);
  assert.ok(entry.serviceTiers?.some(x=>x.id==='priority') && entry.additionalSpeedTiers?.includes('fast'));
});
