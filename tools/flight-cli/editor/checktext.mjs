// Check results in plain words. The report (docs/contracts.md) is written for a terminal and an agent. The editor
// shows a title, when it happens in seconds, and one short sentence, all built from the report's fields; the
// report's own message and suggestion are shown as they are, behind "Details". Nothing here reads the wording. Pure; no DOM.

const secs = v => (v < 10 ? v.toFixed(1) : String(Math.round(v * 10) / 10));

/** A short title for a failure or warning. */
export function issueTitle(issue, failing = true) {
  const third = { top: 'top', mid: 'middle', middle: 'middle', bottom: 'bottom' }[issue.band];
  switch (issue.check) {
    case 'collision': return !failing ? 'The camera passes close to a surface' : issue.worst <= 0 ? 'The camera passes through something' : 'The camera is too close to a surface';
    case 'void': return `${failing ? 'Too much' : 'A lot'} of the ${third ? `${third} of the ` : ''}frame is empty`;
    case 'blocked': return issue.kind === 'overhead' ? 'The underside of something low fills the view' : `Something close fills ${third ? `the ${third} of ` : ''}the frame`;
    case 'turn': return failing ? 'The camera swings too fast' : 'The camera swings quickly';
    case 'accel': return failing ? 'The movement is jerky' : 'The movement is a little abrupt';
    case 'lookFlip': return 'The view flips: the look target is too close, or the camera looks almost straight up or down';
    case 'seam': return 'The loop does not join up smoothly';
    case 'bounds': return 'The camera leaves the mapped area';
    case 'limits': return 'A limit in the file is not known';
    default: return issue.check ?? 'Problem';
  }
}

/** When it happens, in seconds of the loop. */
export function issueWhen(issue, duration) {
  if (issue.uFrom === undefined || issue.uTo === undefined) return '';
  if (issue.uFrom === 0 && issue.uTo === 1) return 'the whole loop';
  const a = issue.uFrom * duration, b = issue.uTo * duration;
  if (Math.abs(b - a) < 0.05 && issue.uTo >= issue.uFrom) return `at ${secs(a)} s`;
  return `${secs(a)} to ${secs(b)} s${issue.uTo < issue.uFrom ? ', across the loop point' : ''}`;
}

const BAND = { top: 'the top of the frame', mid: 'the middle of the frame', middle: 'the middle of the frame', bottom: 'the bottom of the frame', all: 'the frame' };
const num = v => (Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2));

/**
 * One short sentence saying what is wrong, built from the report's fields (check, kind, cause, band, view, worst)
 * and never from its wording, so it stays right when the wording changes. '' when the fields do not say enough:
 * the card then shows the report's own message.
 * @param {object} issue    a failure or warning from the check report
 * @param {boolean} failing false for a warning
 * @param {object} [limits] the report's resolved limits
 */
export function issueSentence(issue, failing = true, limits = {}) {
  const where = BAND[issue.band], share = issue.view && issue.band ? issue.view[issue.band === 'middle' ? 'mid' : issue.band] ?? issue.worst : issue.worst;
  const hasShare = Number.isFinite(share);
  // A view warning is either near the limit, or over it for too short a time to fail. The limits say which.
  const whole = issue.band === 'all';
  const max = issue.check === 'void' ? (whole ? limits.voidMax : limits.voidBandMax) : issue.kind === 'overhead' ? limits.overheadMax : (whole ? limits.nearMax : limits.nearBandMax);
  const brief = hasShare && Number.isFinite(max) && share > max;
  const close = failing ? '' : brief ? (Number.isFinite(issue.seconds) ? ` Only for ${+issue.seconds.toFixed(1)} s, so it is a warning.` : ' Only briefly, so it is a warning.') : ' That is close to the limit.';
  switch (issue.check) {
    case 'collision':
      if (!Number.isFinite(issue.worst)) return '';
      if (issue.worst <= 0) return 'The path goes through something solid here.';
      if (!failing) return `The camera comes within ${num(issue.worst)} of a surface.${Number.isFinite(limits.clearanceMin) ? ` The least allowed is ${num(limits.clearanceMin)}.` : ''}`;
      return `The camera comes within ${num(issue.worst)} of a surface${Number.isFinite(limits.clearanceMin) ? `; it should keep ${num(limits.clearanceMin)} away` : ''}.`;
    case 'void':
      if (!where || !hasShare) return '';
      return `${share} % of ${where} shows nothing: no part of the scene is there.${close}`;
    case 'blocked':
      if (!where || !hasShare) return '';
      return issue.kind === 'overhead' ? `The underside of something just overhead fills ${share} % of ${where}.${close}` : `Something right in front of the lens fills ${share} % of ${where}.${close}`;
    case 'turn': return failing ? 'The view swings round faster than is comfortable to watch.' : 'The view swings round quickly here, close to the limit.';
    case 'accel': {
      const what = { height: 'The camera goes up or down', bend: 'The path bends', speed: 'The speed changes' }[issue.cause ?? issue.fix?.cause];
      if (!what) return failing ? 'The movement changes too abruptly here.' : 'The movement changes quite abruptly here.';
      return issue.cause === 'bend' || issue.fix?.cause === 'bend' ? `${what} ${failing ? 'too' : 'quite'} tightly for this speed.` : `${what} ${failing ? 'too' : 'quite'} abruptly here.`;
    }
    case 'lookFlip': return 'The view flips over: the look target is too close to the camera, or the camera looks almost straight up or down.';
    case 'seam': return 'The last frame does not lead into the first, so the loop jumps where it repeats.';
    case 'bounds': return `The camera is ${Number.isFinite(issue.worst) ? `up to ${num(issue.worst)} ` : ''}outside the mapped area. Nothing is known about obstacles out there.`;
    default: return '';
  }
}

/**
 * What to do when no one-click fix is offered, in one short sentence, from the report's fields. '' when a button
 * says it already or there is nothing useful to add.
 * @param {object} issue
 * @param {{ failing?: boolean, fixes?: number, report?: object }} [o]  fixes: how many fix buttons the card has
 */
export function issueHint(issue, { failing = true, fixes = 0, report = null } = {}) {
  if (!failing || fixes > 0) return '';
  const overlaps = f => f.check === 'collision' && issue.uFrom !== undefined && f.uFrom !== undefined && (inSpan(f.uFrom, issue) || inSpan(issue.uFrom, f));
  switch (issue.check) {
    case 'collision': return 'No small shift clears it. Route this part of the path somewhere else: the map tints where the camera cannot go.';
    case 'void': case 'blocked':
      if (report?.failures?.some(overlaps)) return 'The camera is too close to a surface here. Fix that first.';
      return 'Tilting or a small change of height does not clear it. Move this part of the path, or look at a subject.';
    case 'turn': return 'Move the points of this bend apart, or make the loop longer.';
    case 'accel': return 'Make the change gentler here, or make the loop longer.';
    case 'lookFlip': return 'Move the look target away from the path, or keep the path from doubling back on itself.';
    default: return '';
  }
}
const inSpan = (u, f) => (f.uFrom === 0 && f.uTo === 1) || (f.uFrom <= f.uTo ? u >= f.uFrom && u <= f.uTo : u >= f.uFrom || u <= f.uTo);

/** The headline numbers of a report, with their limits, for the "numbers" table. Same values as `flight check` prints. */
export function summaryRows(report) {
  const S = report.summary, L = report.limits, eb = report.emptyBackground === true, f = v => (Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2));
  return [
    ['Least clearance', f(S.minClearance), `at least ${f(L.clearanceMin)}`],
    ['Most empty frame', `${S.maxVoid} %`, `at most ${eb ? L.voidEmptyMax : L.voidMax} %`],
    ['Most empty third', `${Math.max(S.maxVoidTop, S.maxVoidMid, S.maxVoidBottom)} %`, eb ? 'not judged' : `at most ${L.voidBandMax} %`],
    ['Most frame filled close up', `${S.maxNear} %`, `at most ${L.nearMax} %`],
    ['Most of a third filled close up', `${S.maxNearThird} %`, `at most ${L.nearBandMax} %`],
    ['Most underside overhead', `${S.maxOverhead} %`, `at most ${L.overheadMax} %`],
    ['Fastest turn', `${S.maxTurnRate}°/s`, `at most ${L.turnRateMax}`],
    ['Turn change', `${S.maxTurnAccel}°/s²`, `at most ${L.turnAccelMax}`],
    ['Acceleration / speed', f(S.maxAccel), `at most ${L.accelMax}`],
    ['Jerk / speed', f(S.maxJerk), `at most ${L.jerkMax}`],
    ['Speed', `${f(S.meanSpeed)} /s`, `${f(S.minSpeed)} to ${f(S.maxSpeed)}`],
    ['Loop join', f(S.seamRatio), `at most ${L.seamRatioMax} x`],
  ];
}
