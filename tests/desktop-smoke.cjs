// Run via electron tests/desktop-smoke.cjs. No real profile, secrets, or upstream requests.
const {app} = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const os = require('node:os');
const assert = require('node:assert/strict');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpa-switch-ui-'));
app.setPath('userData',root);
process.env.CODEX_HOME = root;
const config = path.join(root,'config.toml');
fs.writeFileSync(config, `developer_instructions = '''\nmodel = "fake"\n'''\nmodel = "gpt-6.3-astra"\n[features]\nfast_mode = false\n`);
const server = http.createServer((req,res)=>res.end(JSON.stringify({data:[{id:'gpt-6.3-astra'}]})));
const timer = setTimeout(()=>{console.error('UI timeout');app.exit(1)},30000);
app.once('browser-window-created',(_,win)=>{
  win.webContents.once('did-finish-load',async()=>{
    try {
      const result = await win.webContents.executeJavaScript(`(async()=>{
        const el=id=>document.getElementById(id);
        const wait=async fn=>{for(let i=0;i<140;i++){if(fn())return;await new Promise(r=>setTimeout(r,100))}throw Error(el('statusText').textContent+' '+el('toast').textContent)};
        await wait(()=>el('mainModel').value==='gpt-6.3-astra');
        el('addProfileButton').click();
        el('baseUrl').value='http://127.0.0.1:${server.address().port}/v1';
        el('switchProfileButton').click();
        await wait(()=>!el('confirmModal').classList.contains('hidden'));
        el('confirmApplyButton').click();
        await wait(()=>!el('confirmApplyButton').disabled&&el('modelFastAvailable').checked);
        for(const [id,tier] of [['mainFast','fast'],['mainStandard','default']]){
          if(!el(id).getClientRects().length)throw Error('speed hidden');
          el(id).click();el('saveSpeed').click();
          await wait(()=>!el(id).disabled);
          const current=await window.cpaSwitcher.loadWorkspace();
          if(current.main.serviceTier!==tier||el(id).getAttribute('aria-pressed')!=='true')throw Error('speed readback '+tier);
        }
        const initial=document.querySelectorAll('#effortChoices input:checked').length;
        document.querySelector('#effortChoices input[value="ultra"]').click();
        el('modelFastAvailable').click();
        el('modelDefaultEffort').value='high';
        el('saveModelSettingsButton').click();
        await wait(()=>!el('saveModelSettingsButton').disabled);
        el('refreshModelsButton').click();
        await wait(()=>!el('refreshModelsButton').disabled);
        const settings=(await window.cpaSwitcher.loadWorkspace()).modelCatalog.models[0];
        await window.cpaSwitcher.restoreOfficialEndpoint();
        return {initial,settings,provider:(await window.cpaSwitcher.loadWorkspace()).main.provider};
      })()`);
      assert.equal(result.initial,6);
      assert.equal(result.settings.defaultEffort,'high');
      assert.equal(result.settings.fast,false);
      assert.equal(result.settings.efforts.length,5);
      assert.equal(result.provider,'openai');
      assert.match(fs.readFileSync(config,'utf8'),/fast_mode = false/);
      console.log('PASS: official -> CPA -> customize -> refresh -> official');
      clearTimeout(timer);server.close();app.exit(0);
    } catch(e){console.error(e);app.exit(1)}
  });
});
server.listen(0,'127.0.0.1',()=>require('../src/main.cjs'));
