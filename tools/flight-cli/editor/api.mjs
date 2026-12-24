// The page's calls to the editor server (src/editor/server.mjs). An error carries the server's fields (reason, errors, ...).
async function request(method, url, body, { keepalive = false } = {}) {
  let res;
  try {
    res = await fetch(url, { method, cache: 'no-store', keepalive,
      ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
  } catch (e) { throw new Error('the editor server is not answering (was `flight edit` stopped?)'); }
  if (res.ok && !res.headers.get('content-type')?.includes('json')) return res;
  const data = await res.json().catch(() => ({ error: `the server answered ${res.status}` }));
  if (!res.ok) throw Object.assign(new Error(data.error ?? `the server answered ${res.status}`), data, { status: res.status });
  return data;
}

export const api = {
  state: () => request('GET', '/api/state'),
  loadFlight: () => request('GET', '/api/flight'),
  saveFlight: (flight, { force = false, keepalive = false } = {}) => request('PUT', '/api/flight', { flight, force }, { keepalive }),
  renderStatus: () => request('GET', '/api/render/status'),
  async frame(pose, size) {
    const res = await request('POST', '/api/render/frame', { pose, size });
    let meta = {};
    try { meta = JSON.parse(res.headers.get('x-flight-meta') || '{}'); } catch { /* no details */ }
    return { blob: await res.blob(), meta };
  },
  record: override => request('POST', '/api/render/record', { override }),
  cancel: () => request('POST', '/api/render/cancel', {}),
  stopSession: () => request('POST', '/api/render/stop', {}),
};
