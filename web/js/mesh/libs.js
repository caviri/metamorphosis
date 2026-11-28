// μεταμόρφωσις :: mesh/libs — the vendored WASM helpers, each fetched on first use only.
//   draco        Google Draco 1.5 encoder + decoder (KHR_draco_mesh_compression, .drc)
//   meshopt      meshoptimizer encoder / decoder / simplifier (EXT_meshopt_compression, reorder, simplify)
//   manifold     Manifold: exact booleans, extrusion, revolve, hulls on guaranteed-manifold solids
import { M } from '../core.js';

const V = (p) => new URL(`../../vendor/${p}`, import.meta.url).href;
const once = (fn) => { let p = null; return () => (p ||= fn().catch((e) => { p = null; throw e; })); };
const wasm = async (url, what) => {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`could not fetch ${what} (${url}): HTTP ${r.status}`);
  return r.arrayBuffer();
};

async function dracoModule(kind) {
  const global = kind === 'encoder' ? 'DracoEncoderModule' : 'DracoDecoderModule';
  const [bin] = await Promise.all([wasm(V(`draco/draco_${kind}.wasm`), `the Draco ${kind}`), M.loadScript(V(`draco/draco_${kind}.js`))]);
  if (typeof globalThis[global] !== 'function') throw new Error(`the Draco ${kind} script loaded but did not define ${global}`);
  return globalThis[global]({ wasmBinary: bin });
}
export const dracoEncoder = once(() => dracoModule('encoder'));
export const dracoDecoder = once(() => dracoModule('decoder'));

export const meshoptEncoder = once(async () => { const { MeshoptEncoder: E } = await import(V('meshoptimizer/meshopt_encoder.js')); await E.ready; return E; });
export const meshoptDecoder = once(async () => { const { MeshoptDecoder: D } = await import(V('meshoptimizer/meshopt_decoder.mjs')); await D.ready; return D; });
export const meshoptSimplifier = once(async () => { const { MeshoptSimplifier: S } = await import(V('meshoptimizer/meshopt_simplifier.js')); await S.ready; return S; });

export const manifold = once(async () => {
  const mod = (await import(V('manifold/manifold.js'))).default;
  const wasmBinary = await wasm(V('manifold/manifold.wasm'), 'Manifold');
  const m = await mod({ wasmBinary, locateFile: () => V('manifold/manifold.wasm') });
  m.setup();
  return m;
});
