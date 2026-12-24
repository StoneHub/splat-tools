// STAND-IN for studio/overview.mjs (see studio/parts.mjs): the 3D overview is another agent's module. This one only
// says so, in the overlay element the page lays exactly over the monitor.
export function createOverview({ el }) {
  const subs = [];
  let active = false, box = null;
  const fire = () => { for (const f of subs) f({ active }); };
  return {
    start() {
      if (active) return;
      active = true;
      box = document.createElement('div');
      box.className = 'ov-standin';
      box.textContent = 'The 3D overview is loading. It is not in this build yet.';
      el.append(box);
      fire();
    },
    stop() { if (!active) return; active = false; box?.remove(); box = null; fire(); },
    get active() { return active; },
    on(name, fn) { if (name === 'state') subs.push(fn); return this; },
    dispose() { this.stop(); },
  };
}
