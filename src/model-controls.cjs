const fs = require('node:fs');
const path = require('node:path');

const descriptions = {
  none: 'No additional reasoning', minimal: 'Minimal reasoning',
  low: 'Fast responses with lighter reasoning', medium: 'Balances speed and reasoning depth for everyday tasks',
  high: 'Greater reasoning depth for complex problems', xhigh: 'Extra high reasoning depth for complex problems',
  max: 'Maximum reasoning depth for demanding tasks', ultra: 'Extended reasoning for the hardest tasks',
};
const standard = ['low','medium','high','xhigh'];
const fastTier = { id:'priority', name:'Fast', description:'Request priority processing; availability and cost depend on the CPA upstream.' };

function localModels(home) {
  // Only read capability fields from an exact match. Never copy prompts, tools or account defaults.
  try {
    const cache = JSON.parse(fs.readFileSync(path.join(home, 'models_cache.json'), 'utf8'));
    return new Map(cache.models.filter(x=>x?.slug).map(x=>[x.slug,x]));
  } catch { return new Map(); }
}

function effortsOf(source) {
  const levels = source?.supported_reasoning_levels;
  if (!Array.isArray(levels)) return [];
  const ids = new Set(levels.map(x=>typeof x==='string'?x:x?.effort));
  return Object.keys(descriptions).filter(id=>ids.has(id));
}

function fastOf(source) {
  if (!Array.isArray(source?.service_tiers) && !Array.isArray(source?.additional_speed_tiers)) return undefined;
  return (Array.isArray(source.service_tiers) && source.service_tiers.some(t=>t?.id==='priority'||t==='priority')) ||
    (Array.isArray(source.additional_speed_tiers) && source.additional_speed_tiers.includes('fast'));
}

function controlsFor(id, previous, native, advertised) {
  const existing = effortsOf(previous);
  const legacy = existing.join(',')==='none,high' && !fastOf(previous) &&
    previous.supported_reasoning_levels[0]?.description==='Disable Thinking';
  const gpt = /(?:^|[/:])(?:gpt[-.]|codex(?:$|-)|o[134](?:$|-))/i.test(id) && !/image|audio|transcribe|realtime|tts/i.test(id);
  const fallback = gpt ? (/gpt-[56](?:\.|-|$)/i.test(id) ? [...standard,'max','ultra'] : standard) : ['none','high'];
  const saved = legacy ? undefined : previous;
  const sources = [saved, advertised, native];
  const levels = sources.map(effortsOf).find(x=>x.length) || fallback;
  const fast = sources.map(fastOf).find(x=>x!==undefined) ?? gpt;
  const preferred = sources.map(x=>x?.default_reasoning_level).find(x=>levels.includes(x)) ||
    (levels.includes('medium')?'medium':levels.at(-1));
  return controls(levels, preferred, fast);
}

function controls(levels, preferred, fast) {
  if (!Array.isArray(levels) || !levels.length || levels.some(x=>!Object.hasOwn(descriptions,x)) || !levels.includes(preferred) || typeof fast!=='boolean') {
    throw new Error('请选择有效的推理档位，并确保包含默认强度。');
  }
  return {
    supported_reasoning_levels: Object.keys(descriptions).filter(effort=>levels.includes(effort)).map(effort=>({effort,description:descriptions[effort]})),
    default_reasoning_level: preferred,
    additional_speed_tiers: fast ? ['fast'] : [],
    service_tiers: fast ? [fastTier] : [],
  };
}
module.exports = {localModels, controlsFor, controls, effortsOf, fastOf};
