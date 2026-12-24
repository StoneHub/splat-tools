// Minimal argument parsing shared by every command.
//   parseArgs(['a', '--n', '12', '--json', 'b'], { booleans: ['json'] })  ->  { _: ['a', 'b'], n: '12', json: true }
export function parseArgs(argv, { booleans = [] } = {}) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const eq = a.indexOf('='), key = a.slice(2, eq < 0 ? undefined : eq);
    if (eq >= 0) out[key] = a.slice(eq + 1);
    else if (booleans.includes(key) || i + 1 >= argv.length || argv[i + 1].startsWith('--')) out[key] = true;
    else out[key] = argv[++i];
  }
  return out;
}

/** "lo:hi" -> [lo, hi]; "a,b,c" -> [a, b, c]. */
export const numbers = s => String(s).split(/[:,]/).map(Number);

/** Print a result as JSON (--json) or as the given human text. */
export function emit(args, obj, text) {
  console.log(args.json ? JSON.stringify(obj, null, 1) : (typeof text === 'function' ? text(obj) : text ?? JSON.stringify(obj, null, 1)));
}
