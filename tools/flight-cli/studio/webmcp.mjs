// WebMCP: the studio's commands as tools an in-browser agent can call, when the browser has document.modelContext
// (Chrome behind its WebMCP flag today; Safari and Firefox do not have it, and the page works the same without it).
//
//   const r = await registerWebMcp(commands);     r = { available, registered: [names], failed: [{ name, error }], unregister() }
//
// Each tool's execute runs the same command a button or window.flightStudio.run would. Readers are marked read-only;
// export_video (starts a render that takes minutes and writes files) is marked consequential.
export function toolFor(command, run) {
  return {
    name: command.name,
    ...(command.title ? { title: command.title } : {}),
    description: command.description,
    inputSchema: command.inputSchema,
    annotations: { readOnlyHint: command.readOnly === true, ...(command.consequential ? { consequentialHint: true } : {}) },
    // A JSON-serialisable value goes back to the agent. A command that cannot do what was asked throws a plain
    // sentence; Chrome turns any throw into a bare "Tool execution failed", so the sentence is returned instead.
    execute: async input => { try { return await run(command.name, input ?? {}); } catch (e) { return { ok: false, error: e?.message ?? String(e) }; } },
  };
}

export async function registerWebMcp(commands, { modelContext = globalThis.document?.modelContext } = {}) {
  if (!modelContext || typeof modelContext.registerTool !== 'function') return { available: false, registered: [], failed: [], unregister() {} };
  const controller = new AbortController(), registered = [], failed = [];
  for (const c of commands.list.filter(x => x.agent)) {
    try { await modelContext.registerTool(toolFor(c, commands.run), { signal: controller.signal }); registered.push(c.name); }
    catch (e) { failed.push({ name: c.name, error: e?.message ?? String(e) }); }
  }
  return { available: true, registered, failed, unregister: () => controller.abort() };
}
