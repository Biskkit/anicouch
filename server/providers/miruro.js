'use strict';
const API = (process.env.MIRURO_API || 'http://localhost:8000').replace(/\/+$/, '');
const WANT_PROVIDER = process.env.MIRURO_PROVIDER || 'kiwi';
const CATEGORY = process.env.MIRURO_CATEGORY || 'dub';

async function getJson(path) {
  let r;
  try { r = await fetch(API + path, { headers: { accept: 'application/json' } }); }
  catch (e) { throw new Error('Cannot reach Miruro-API at ' + API + ' — is it running? (cd Miruro-API && uvicorn api:app --port 8000)'); }
  if (!r.ok) throw new Error('Miruro-API ' + path + ' -> HTTP ' + r.status);
  return r.json();
}

module.exports = {
  name: 'Miruro-API @ ' + API,
  async resolve({ anilistId, episode }) {
    // Step 1: get episode list
    const data = await getJson('/episodes/' + anilistId);
    const providers = data.providers || {};
    const names = Object.keys(providers);
    if (!names.length) throw new Error('No providers found in /episodes/' + anilistId + ' response');

    const pname = providers[WANT_PROVIDER] ? WANT_PROVIDER : names[0];
    const epsByCategory = (providers[pname] && providers[pname].episodes) || {};

    const cat = (Array.isArray(epsByCategory[CATEGORY]) && epsByCategory[CATEGORY].length) ? CATEGORY
              : (Array.isArray(epsByCategory.sub) && epsByCategory.sub.length ? 'sub' : 'dub');
    const list = epsByCategory[cat] || [];
    if (!list.length) throw new Error('No episodes for provider ' + pname + ' category ' + cat);

    const ep = list.find(function(e) { return e.number === episode; }) || list[episode - 1];
    if (!ep) throw new Error('Episode ' + episode + ' not found (provider ' + pname + ', ' + list.length + ' episodes listed)');

    const epId = ep.id;
    if (!epId) throw new Error('Episode entry has no id (fields: ' + Object.keys(ep).join(',') + ')');

    // Step 2: get stream — ep.id is "play/<catalog_id>/<ep_number>", track selects sub/dub audio
    const miruroTrack = (CATEGORY === 'dub') ? 'dub' : 'ssub';
    const w = await getJson('/' + epId + '?track=' + miruroTrack);
    const sub = w.sub || [];
    const dub = w.dub || [];
    if (!sub.length && !dub.length) throw new Error('No direct HLS stream returned from /' + epId);

    return { preferred: CATEGORY === 'dub' ? 'dub' : 'sub', sub: sub, dub: dub, skip: w.skip || [] };
  }
};
