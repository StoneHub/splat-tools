/// <reference types="@webgpu/types" />
/**
 * Workaround for Apple Safari / WebKit's WGSL-to-Metal compiler bug on `atomicCompareExchangeWeak`:
 *
 * Certain Safari versions emit:
 *   `return __atomic_compare_exchange_result<decltype(compare)> { innerCompare, exchanged };`
 * where `decltype(compare)` resolves to `thread unsigned int` (address-space qualified),
 * failing Metal compilation with: `error: field may not be qualified with an address space`.
 *
 * All 20 `atomicCompareExchangeWeak` calls inside `nedo-web-sim@0.5.0` are float32 atomic-add
 * loops over `array<atomic<u32>>`. When a fast startup probe confirms the current `GPUDevice`
 * fails to compile `atomicCompareExchangeWeak`, this module patches `device.createShaderModule`
 * to rewrite those CAS loops into a lock-free, SIMT-deadlock-free `atomicExchange` swap-accumulate
 * loop. On browsers where `atomicCompareExchangeWeak` compiles normally (Chrome, Edge, Firefox,
 * or fixed Safari), the probe succeeds in <1 ms and leaves `GPUDevice` untouched.
 */

const ATOMIC_ADD_CAS_RE =
  /fn\s+(\w+)\s*\(\s*(\w+)\s*:\s*u32\s*,\s*(\w+)\s*:\s*f32\s*\)\s*\{\s*if\s*\(\s*\3\s*==\s*0\.0\s*\)\s*\{\s*return;\s*\}\s*var\s+\w+\s*=\s*atomicLoad\s*\(\s*&(\w+)\[\2\]\s*\)\s*;\s*loop\s*\{\s*let\s+\w+\s*=\s*bitcast<u32>\s*\(\s*bitcast<f32>\s*\(\s*\w+\s*\)\s*\+\s*\3\s*\)\s*;\s*let\s+\w+\s*=\s*atomicCompareExchangeWeak\s*\(\s*&\4\[\2\]\s*,\s*\w+\s*,\s*\w+\s*\)\s*;\s*if\s*\(\s*\w+\.exchanged\s*\)\s*\{\s*break;\s*\}\s*\w+\s*=\s*\w+\.old_value\s*;\s*\}\s*\}/g;

const PATCHED_DEVICES = new WeakSet<GPUDevice>();

const PROBE_CAS_WGSL = /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> probeBuf: array<atomic<u32>>;
@compute @workgroup_size(1)
fn main() {
  var oldBits = atomicLoad(&probeBuf[0u]);
  let res = atomicCompareExchangeWeak(&probeBuf[0u], oldBits, oldBits + 1u);
  if (res.exchanged) {
    atomicStore(&probeBuf[0u], res.old_value);
  }
}
`;

export function rewriteAtomicAddCasToExchange(wgsl: string): string {
  if (!wgsl.includes('atomicCompareExchangeWeak')) return wgsl;

  return wgsl.replace(
    ATOMIC_ADD_CAS_RE,
    (_match, fnName: string, idxArg: string, valArg: string, bufName: string) => {
      return `fn ${fnName}(${idxArg}: u32, ${valArg}: f32) {
  if (${valArg} == 0.0) { return; }
  var carry: f32 = ${valArg};
  for (var iter: u32 = 0u; iter < 256u; iter = iter + 1u) {
    let prevBits: u32 = atomicExchange(&${bufName}[${idxArg}], 0u);
    let sum: f32 = bitcast<f32>(prevBits) + carry;
    let sumBits: u32 = select(bitcast<u32>(sum), 0u, sum == 0.0);
    let displacedBits: u32 = atomicExchange(&${bufName}[${idxArg}], sumBits);
    if (displacedBits == 0u) { return; }
    carry = bitcast<f32>(displacedBits);
  }
}`;
    }
  );
}

async function supportsAtomicCompareExchangeWeak(device: GPUDevice): Promise<boolean> {
  try {
    device.pushErrorScope('validation');
    const mod = device.createShaderModule({ code: PROBE_CAS_WGSL, label: 'cas-probe' });
    const info = await mod.getCompilationInfo();
    if (info.messages.some((m) => m.type === 'error')) {
      await device.popErrorScope();
      return false;
    }
    await device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module: mod, entryPoint: 'main' },
      label: 'cas-probe-pipeline'
    });
    const err = await device.popErrorScope();
    return err === null;
  } catch {
    try {
      await device.popErrorScope();
    } catch {
      // ignore scope mismatch
    }
    return false;
  }
}

export async function patchSafariAtomicCasIfNeeded(
  device: GPUDevice | undefined,
  forcePatch = false
): Promise<boolean> {
  if (!device) return false;
  if (PATCHED_DEVICES.has(device)) return true;

  const casWorks = forcePatch ? false : await supportsAtomicCompareExchangeWeak(device);
  if (casWorks) return false;

  PATCHED_DEVICES.add(device);
  const origCreateShaderModule = device.createShaderModule.bind(device);
  device.createShaderModule = ((descriptor: GPUShaderModuleDescriptor): GPUShaderModule => {
    if (typeof descriptor.code === 'string' && descriptor.code.includes('atomicCompareExchangeWeak')) {
      const patchedCode = rewriteAtomicAddCasToExchange(descriptor.code);
      return origCreateShaderModule({ ...descriptor, code: patchedCode });
    }
    return origCreateShaderModule(descriptor);
  }) as typeof device.createShaderModule;

  return true;
}
