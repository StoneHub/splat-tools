// The one flight file an editor session reads and writes.
//
//   const store = createStore({ cwd, file: 'my.flight.json' })     the path is fixed for the session
//   const store = createStore({ cwd, defaultName: 'my-scene' })    a new flight: <name>.flight.json in cwd, following its name
//   store.load()                -> { path, exists, flight, errors, problem }
//   store.save(flight, { force }) -> { path, bytes }   throws { status, message, ... } when it must not write
//
// A save never takes a path from the caller. It is refused when the flight is not valid, when another file already
// has the new name, and when the file changed on disk since this session last read or wrote it (so an agent's edit
// is not silently overwritten). The write is a temporary file renamed into place. The first time a session
// overwrites a file that was there before it started, the original is copied to out/editor/backups/.
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { validateFlight } from '../path/compile.mjs';
import { formatFlight, slugName } from '../../editor/flightdoc.mjs';

const hash = s => createHash('sha256').update(s).digest('hex');
const fail = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });
const stamp = () => { const d = new Date(), p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`; };   // local time
export const flightBase = file => path.basename(String(file)).replace(/\.flight\.json$|\.json$/i, '');

/** <name>.flight.json in dir, or <name>-2, -3 ... when that is taken. -> the name */
export function freeName(dir, name) {
  const base = slugName(name);
  for (let i = 1; ; i++) {
    const n = i === 1 ? base : `${base}-${i}`;
    if (!existsSync(path.join(dir, `${n}.flight.json`))) return n;
  }
}

export function createStore({ cwd = process.cwd(), file = null, defaultName = 'flight', backupDir = path.join(cwd, 'out', 'editor', 'backups') } = {}) {
  const fixed = !!file;
  const firstName = fixed ? flightBase(file) : freeName(cwd, defaultName);
  let current = fixed ? path.resolve(cwd, file) : path.join(cwd, `${firstName}.flight.json`);
  let known = null;            // hash of the text this session last read or wrote; null while the file is not ours yet
  let backedUp = false;

  const read = () => { try { return readFileSync(current, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw fail(500, `cannot read ${current}: ${e.message}`); } };
  const parse = text => {
    let flight;
    try { flight = JSON.parse(text); } catch (e) { return { flight: null, problem: `not valid JSON: ${e.message}`, errors: [] }; }
    const v = validateFlight(flight);
    return { flight, problem: v.ok ? null : 'the flight file has problems', errors: v.errors };
  };

  return {
    fixed,
    get path() { return current; },
    get name() { return flightBase(current); },
    /** Read the file as it is now. A missing file is a new flight, not an error. */
    load() {
      const text = read();
      if (text === null) { known = null; return { path: current, fixed, name: flightBase(current), exists: false, flight: null, errors: [], problem: null }; }
      known = hash(text);
      return { path: current, fixed, name: flightBase(current), exists: true, ...parse(text) };
    },
    save(flight, { force = false } = {}) {
      const v = validateFlight(flight);
      if (!v.ok) throw fail(422, 'the flight is not valid, so it was not saved', { errors: v.errors });
      let target = current;
      if (!fixed) {
        target = path.join(cwd, `${slugName(flight.name, firstName)}.flight.json`);
        if (target !== current && existsSync(target)) throw fail(409, `${path.basename(target)} already exists in ${cwd}. Give this flight another name.`, { reason: 'name-taken' });
      }
      const disk = read();
      if (disk !== null && !force && (known === null || hash(disk) !== known)) {
        throw fail(409, `${path.basename(current)} changed on disk since the editor last read it`, { reason: 'changed-on-disk', disk: parse(disk) });
      }
      const text = formatFlight(flight);
      if (disk === null) backedUp = true;                   // the session made this file itself: there is no earlier work in it to keep
      if (disk !== null && disk !== text && !backedUp) {
        try { mkdirSync(backupDir, { recursive: true }); copyFileSync(current, path.join(backupDir, `${flightBase(current)}.${stamp()}.flight.json`)); } catch { /* a backup is a courtesy */ }
        backedUp = true;
      }
      mkdirSync(path.dirname(target), { recursive: true });
      if (target !== current && disk !== null) renameSync(current, target);     // the flight was renamed: its file moves with it
      const tmp = `${target}.tmp-${process.pid}`;
      writeFileSync(tmp, text);
      renameSync(tmp, target);                              // the file is either the old text or the new, never half of one
      current = target;
      known = hash(text);
      return { path: current, name: flightBase(current), bytes: Buffer.byteLength(text) };
    },
  };
}
