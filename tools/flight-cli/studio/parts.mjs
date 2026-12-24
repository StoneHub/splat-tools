// THE ONE SWITCH between the real monitor, fly controls, path fit, views fit and 3D overview and their stand-ins
// in studio/standin/.
//
//   real:      /studio/monitor.mjs (createMonitor)   /studio/fly.mjs (createFly)   /src/path/fit.mjs (fitFlight)
//              /src/path/fit.mjs (flightFromShots)   /studio/overview.mjs (createOverview)
//   stand-in:  /studio/standin/monitor.mjs           /studio/standin/fly.mjs       /studio/standin/fit.mjs
//              /studio/standin/shots.mjs             /studio/standin/overview.mjs
//
// A real part is used whenever its file is there (and, for the views fit, exports the function). Open the page with
// ?standin=monitor,fly,fit,views,overview (or ?standin=all) to force stand-ins. `which` says what was picked, and
// the page shows it in the top bar when anything is a stand-in.
// The rough monitor is also the page's own fallback when a scene has no splat file or the splat cannot be drawn.
const REAL = { monitor: '/studio/monitor.mjs', fly: '/studio/fly.mjs', fit: '/src/path/fit.mjs', views: '/src/path/fit.mjs', overview: '/studio/overview.mjs' };
const STANDIN = { monitor: '/studio/standin/monitor.mjs', fly: '/studio/standin/fly.mjs', fit: '/studio/standin/fit.mjs', views: '/studio/standin/shots.mjs', overview: '/studio/standin/overview.mjs' };
const NEEDS = { monitor: 'createMonitor', fly: 'createFly', fit: 'fitFlight', views: 'flightFromShots', overview: 'createOverview' };

const exists = async url => { try { return (await fetch(url, { method: 'HEAD', cache: 'no-store' })).ok; } catch { return false; } };

export async function loadParts(search = globalThis.location?.search ?? '') {
  const asked = new URLSearchParams(search).get('standin') ?? '', forced = new Set(asked.split(',').map(s => s.trim()).filter(Boolean));
  const which = {}, mods = {}, problems = {};
  await Promise.all(Object.keys(REAL).map(async key => {
    const force = forced.has(key) || forced.has('all');
    if (!force && await exists(REAL[key])) {
      try {
        const mod = await import(REAL[key]);
        if (typeof mod[NEEDS[key]] === 'function') { mods[key] = mod; which[key] = 'real'; return; }
      }
      catch (e) { problems[key] = e.message; }              // the file is there but does not load: say so, and carry on
    }
    mods[key] = await import(STANDIN[key]); which[key] = 'standin';
  }));
  const rough = await import(STANDIN.monitor);
  return {
    which, problems,
    createMonitor: mods.monitor.createMonitor,
    /** The rough monitor, with the real one's arguments plus the scene. */
    createRoughMonitor: rough.createMonitor,
    createFly: mods.fly.createFly,
    fitFlight: mods.fit.fitFlight,
    flightFromShots: mods.views.flightFromShots,
    createOverview: mods.overview.createOverview,
  };
}
