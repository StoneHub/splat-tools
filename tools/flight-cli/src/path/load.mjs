// Read a flight file from disk and validate it (see docs/contracts.md).
import { readFileSync } from 'node:fs';
import { validateFlight, flightErrorMessage } from './compile.mjs';

/**
 * @param {string} file  path to a *.flight.json
 * @returns {object} the parsed flight. Throws one Error whose message lists every problem (also on `err.errors`).
 */
export function loadFlight(file) {
  let text;
  try { text = readFileSync(file, 'utf8'); }
  catch (e) { throw new Error(`cannot read flight file ${file}: ${e.code === 'ENOENT' ? 'no such file' : e.message}`); }
  let obj;
  try { obj = JSON.parse(text); }
  catch (e) { throw Object.assign(new Error(`${file} is not valid JSON: ${e.message}`), { errors: [`not valid JSON: ${e.message}`] }); }
  const v = validateFlight(obj);
  if (!v.ok) throw Object.assign(new Error(flightErrorMessage(v.errors, file)), { errors: v.errors });
  return obj;
}
