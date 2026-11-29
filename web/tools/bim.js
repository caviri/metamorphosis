// bim.* — building information models (IFC): write a building from a short description or a few parameters, read any
// IFC2x3 / IFC4 file (structure, elements, properties, quantities), check it, edit it, draw floor plans, and move
// geometry between IFC and the mesh formats. Semantics are read by a STEP parser written for this room (web/js/bim/step.js,
// ifc.js); solids are tessellated by web-ifc's WASM (web/js/bim/geometry.js), fetched on first use.
// Conventions: IFC is Z up in the file's own units; everything reported here is metres, and meshes are Y up like the mesh room.
import { M, vfs, register } from '../js/core.js';
import { canvasOf, saveCanvas } from '../js/img.js';
import * as G from '../js/mesh/geom.js';
import { writeObj, writeStl, writePly, writeOff, readPly } from '../js/mesh/io.js';
import { addAccessor, writeDoc } from '../js/mesh/gltf.js';
import { StepWriter, Ref, ser, en, int, typed, encodeString } from '../js/bim/step.js';
import { openIfc, className, isA, guidMaker, isGuid, PARENT } from '../js/bim/ifc.js';
import { ifcToGeo } from '../js/bim/geometry.js';
import { buildIfc, generateSpec, SPEC_HELP, FOOTPRINTS, ROOF_TYPES } from '../js/bim/author.js';
import { planSvg, footprint, PLAN_THEMES } from '../js/bim/plan.js';

const r = (x, d = 3) => (Number.isFinite(x) ? +x.toFixed(d) : null);
const IN = { type: 'string', description: 'VFS path of an IFC file in STEP form (.ifc; IFC2x3, IFC4 or IFC4x3)' };
const IFC_MIME = 'model/ifc';

// ───────────────────────────────────────────────────────────── load ──
let cache = { bytes: null, model: null, geo: null };
function load(path, ctx) {
  const bytes = vfs.read(path);
  if (cache.bytes === bytes && cache.model) return cache.model;
  if (!bytes.length) throw new Error(`"${path}" is empty`);
  let model; try { model = openIfc(bytes, ctx ? (f) => ctx.progress(f * 0.5, 'reading') : null); } catch (e) { throw new Error(`"${path}": ${e.message}`); }
  if (!model.step.count) throw new Error(`"${path}" is a STEP file with no instances in its DATA section`);
  cache = { bytes, model, geo: null };
  return model;
}
/** tessellation of everything drawable (cached per file) */
async function geometry(path, ctx, segments = 12) {
  const model = load(path, ctx);
  if (cache.geo && cache.geoSegments === segments) return cache.geo;
  ctx?.progress(0.5, 'tessellating');
  const g = await ifcToGeo(vfs.read(path), { model, segments });
  if (cache.model === model) { cache.geo = g; cache.geoSegments = segments; }
  return g;
}

// ─────────────────────────────────────────────────────────── select ──
const SELECT = {
  class: { type: 'string', description: 'IFC class to keep, e.g. IfcWall, IfcDoor, IfcSpace, IfcBuildingElement; several separated by commas. Subclasses are included (IfcWall also matches IfcWallStandardCase; IfcElement matches every physical element)' },
  storey: { type: 'string', description: 'Keep elements of one storey: its name (case-insensitive, * wildcards allowed), or its index counted from the lowest (0, 1, …), or "none" for elements that belong to no storey' },
  name: { type: 'string', description: 'Wildcard pattern (* and ?) matched against the element name, tag, type name and object type, case-insensitive. Example: "*fire*"' },
  guid: { type: 'string', description: 'One or more GlobalIds (22 characters) or STEP ids (#123), separated by commas' },
  where: { type: 'array', items: { type: 'string' }, description: 'Conditions that must all hold, each "key op value" with op one of = != > >= < <= ~ (contains); a bare key tests that it exists. key is "PsetName.Property", or just "Property" (looked up in every property and quantity set), or one of material, type, predefinedType, objectType, description, tag. Examples: ["Pset_WallCommon.IsExternal=true", "NetVolume>2", "material~concrete"]' },
};
const glob = (pat) => new RegExp(`^${String(pat).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i');
function storeyFilter(model, sel) {
  if (sel === undefined || sel === null || sel === '') return null;
  const s = String(sel).trim(), st = model.storeys;
  if (s.toLowerCase() === 'none') return new Set([null]);
  if (/^\d+$/.test(s) && !st.some((x) => x.name === s)) { if (!st[+s]) throw new Error(`storey index ${s} is out of range — this file has ${st.length} storey(s): ${st.map((x, i) => `${i} = "${x.name}"`).join(', ') || '(none)'}`); return new Set([st[+s].id]); }
  const re = glob(s), hit = st.filter((x) => re.test(x.name) || (x.longName && re.test(x.longName)));
  if (!hit.length) throw new Error(`no storey is called "${s}" — storeys in this file: ${st.map((x) => `"${x.name}"`).join(', ') || '(none)'}`);
  return new Set(hit.map((x) => x.id));
}
function parseWhere(list) {
  return (list || []).map((raw) => {
    const m = /^\s*(.+?)\s*(>=|<=|!=|=|>|<|~)\s*(.*?)\s*$/.exec(raw); if (!m) return { key: String(raw).trim(), op: 'exists' };
    return { key: m[1], op: m[2], value: m[3].replace(/^["']|["']$/g, '') };
  });
}
function lookup(e, key) {
  const k = key.toLowerCase();
  if (['material', 'type', 'predefinedtype', 'objecttype', 'description', 'tag', 'name', 'class', 'storey'].includes(k)) return e[{ predefinedtype: 'predefinedType', objecttype: 'objectType' }[k] || k];
  const dot = key.indexOf('.'), sets = { ...(e.psets || {}), ...(e.quantities || {}) };
  if (dot > 0) { const sn = key.slice(0, dot).toLowerCase(), pn = key.slice(dot + 1).toLowerCase(); for (const [s, props] of Object.entries(sets)) if (s.toLowerCase() === sn) for (const [p, v] of Object.entries(props)) if (p.toLowerCase() === pn) return v; return undefined; }
  for (const props of Object.values(sets)) for (const [p, v] of Object.entries(props)) if (p.toLowerCase() === k) return v;
  return undefined;
}
function test(e, c) {
  const v = lookup(e, c.key); if (c.op === 'exists') return v !== undefined && v !== null;
  if (v === undefined || v === null) return c.op === '!=';
  const want = c.value, nv = typeof v === 'number' ? v : NaN, nw = want !== '' && Number.isFinite(+want) ? +want : NaN;
  if (c.op === '~') return String(Array.isArray(v) ? v.join(' ') : v).toLowerCase().includes(want.toLowerCase());
  if (c.op === '=' || c.op === '!=') { const eq = typeof v === 'boolean' ? String(v) === want.toLowerCase() : Number.isFinite(nv) && Number.isFinite(nw) ? Math.abs(nv - nw) <= 1e-9 * Math.max(1, Math.abs(nw)) : String(v).toLowerCase() === want.toLowerCase(); return c.op === '=' ? eq : !eq; }
  if (!Number.isFinite(nv) || !Number.isFinite(nw)) return false;
  return c.op === '>' ? nv > nw : c.op === '>=' ? nv >= nw : c.op === '<' ? nv < nw : nv <= nw;
}
/** ids of the products that match the selection arguments. base: class used when none is given */
function select(model, a, base = 'IfcElement') {
  let ids;
  if (a.guid) {
    const want = String(a.guid).split(',').map((s) => s.trim()).filter(Boolean), byGuid = new Map(); ids = [];
    if (want.some((w) => !w.startsWith('#'))) for (const id of model.products()) { const g = model.line(id)?.args[0]; if (typeof g === 'string') byGuid.set(g, id); }
    for (const w of want) { const id = w.startsWith('#') ? +w.slice(1) : byGuid.get(w); if (id === undefined || !model.line(id)) throw new Error(`no element with ${w.startsWith('#') ? 'STEP id' : 'GlobalId'} ${w} in this file${isGuid(w) || w.startsWith('#') ? '' : ' (a GlobalId is 22 characters; a STEP id is written #123)'}`); ids.push(id); }
  } else {
    const classes = a.class ? String(a.class).split(',').map((s) => s.trim()).filter(Boolean) : [base], seen = new Set(); ids = [];
    for (const c of classes) { const C = c.toUpperCase().startsWith('IFC') ? c.toUpperCase() : `IFC${c.toUpperCase()}`; const got = model.products(C); if (!got.length && !PARENT.has(C) && C !== 'IFCPRODUCT' && !model.step.byType.has(C)) throw new Error(`"${c}" is not an IFC class present in this file — classes here: ${[...model.productTypes].map(className).sort().slice(0, 40).join(', ')}`); for (const id of got) if (!seen.has(id)) { seen.add(id); ids.push(id); } }
    if (!a.class) ids = ids.filter((id) => !isA(model.type(id), 'IFCFEATUREELEMENT'));
  }
  const sf = storeyFilter(model, a.storey); if (sf) ids = ids.filter((id) => sf.has(model.storeyOf(id)));
  const where = parseWhere(a.where), nameRe = a.name ? glob(a.name) : null;
  if (!nameRe && !where.length) return ids;
  return ids.filter((id) => { const e = model.element(id, { psets: where.length > 0 }); if (nameRe && ![e.name, e.tag, e.type, e.objectType].some((s) => s && nameRe.test(s))) return false; return where.every((c) => test(e, c)); });
}
const csvCell = (v) => { if (v === null || v === undefined) return ''; const s = typeof v === 'object' ? JSON.stringify(v) : String(v); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const toCsv = (rows, cols) => `${cols.map(csvCell).join(',')}\n${rows.map((row) => cols.map((c) => csvCell(row[c])).join(',')).join('\n')}\n`;

// ═════════════════════════════════════════════════════════ authoring ══
async function writeModel(text, a, stem, ctx) {
  const path = a.output ? vfs.out(a.output) : vfs.unique(stem, 'ifc');
  if (vfs.extOf(path) !== 'ifc') throw new Error(`the output must end in .ifc (got "${path}")`);
  const output = await vfs.write(path, text, { mime: IFC_MIME });
  let glb;
  if (a.glb) { ctx.progress(0.6, 'tessellating'); const res = await M.run('bim.toMesh', { input: path, output: typeof a.glb === 'string' ? a.glb : `${vfs.stemOf(path)}.glb` }, ctx); glb = res.output; }
  return { output, glb };
}
const GLB_ARG = { type: ['boolean', 'string'], default: false, description: 'Also write the building as a .glb mesh (true = next to the IFC, or give a path) — the same as running bim.toMesh on the result' };
const SEED = { type: 'integer', description: 'Make the GlobalIds reproducible: the same spec and seed always give the same file. Default: random GlobalIds, as IFC intends' };

register({
  name: 'bim.create',
  description: `Write an IFC4 building model from a compact description. Give the description inline as spec (a JSON object) or as input (a VFS .json or .yaml file). Units are metres; x east, y north, z up; every storey is described relative to its own floor. The result is a complete, valid IFC: project › site › building › storeys, one IfcWall per wall segment with mitred corners, doors and windows that cut real openings in their wall (IfcOpeningElement + voids/fills relations), slabs, columns, beams, stairs, spaces, a roof, materials, element types, Pset_*Common property sets and Qto_*BaseQuantities worked out from the geometry. Open it in any BIM viewer, or continue here: bim.info, bim.plan (floor plan), bim.quantities (take-off), bim.toMesh, mesh.render (a picture — it reads .ifc directly).\n${SPEC_HELP}\nThe result lists the storeys, element counts, floor area and the GlobalId of every element by its spec position (ids). For a quick building without writing a spec use bim.generate, which also returns a spec you can edit and pass back here.`,
  schema: {
    properties: {
      spec: { type: ['object', 'string'], description: 'The building description (see the tool description for its shape), as an object or a JSON string' },
      input: { type: 'string', description: 'VFS path of a .json or .yaml file holding the spec, instead of spec' },
      output: { type: 'string', description: 'VFS path of the .ifc to write (default: <building name>.ifc)' },
      glb: GLB_ARG, seed: SEED,
    },
  },
  examples: [
    'bim.create spec={"name":"Cabin","storeys":[{"name":"Ground","height":2.8,"walls":[{"id":"w","path":[[0,0],[6,0],[6,4],[0,4]],"closed":true,"thickness":0.25,"align":"left"}],"doors":[{"wall":"w.0","at":1.5,"width":0.9}],"windows":[{"wall":"w.1"},{"wall":"w.2","at":4,"width":1.6}],"slab":true,"spaces":"auto"}],"roof":{"type":"gable","pitch":35}}',
    'bim.create input=house.bim.json output=house.ifc glb=true',
  ],
  async run(a, ctx) {
    let spec = a.spec;
    if (typeof spec === 'string') { try { spec = JSON.parse(spec); } catch (e) { throw new Error(`spec is not valid JSON (${e.message})`); } }
    if (!spec && a.input) {
      const ext = vfs.extOf(a.input), text = vfs.text(a.input);
      try { spec = ext === 'yaml' || ext === 'yml' ? (await import(new URL('../vendor/js-yaml/js-yaml.mjs', import.meta.url).href)).load(text) : JSON.parse(text); } catch (e) { throw new Error(`"${a.input}" could not be parsed as ${ext === 'yaml' || ext === 'yml' ? 'YAML' : 'JSON'}: ${e.message}`); }
    }
    if (!spec) throw new Error('give the building as spec={…} or input=<file.json|.yaml> — or use bim.generate for a parametric building');
    const built = buildIfc(spec, { seed: a.seed });
    const { output, glb } = await writeModel(built.text, a, String(spec.name || 'building').replace(/[^\w.-]+/g, '_'), ctx);
    const idList = Object.entries(built.ids);
    return { output, glb, schema: 'IFC4', ...built.summary, ids: Object.fromEntries(idList.slice(0, 60)), idsOmitted: idList.length > 60 ? idList.length - 60 : undefined, notes: built.notes.length ? built.notes : undefined };
  },
});

register({
  name: 'bim.generate',
  description: 'Make a whole building from a few numbers, with no description to write: outer size, number of storeys, footprint shape (rect, L, U or courtyard), roof, and a rhythm of windows. It writes an IFC4 file exactly as bim.create does (walls with mitred corners, windows and an entrance door cutting real openings, a slab and a space per storey, the roof, materials, types, property sets and quantities) and also saves the description it used as <name>.bim.json — edit that file (move a door, add partitions, columns, rooms) and pass it to bim.create input=… to refine the building. width runs along x (the entrance front), depth along y. Pitched roofs (gable, hip, shed) need the rect footprint; other footprints get a flat roof and a note.',
  schema: {
    properties: {
      name: { type: 'string', default: 'Building', description: 'Project and building name; also the default file name' },
      width: { type: 'number', minimum: 2, maximum: 500, default: 12, description: 'Outer size along x, metres' },
      depth: { type: 'number', minimum: 2, maximum: 500, default: 8, description: 'Outer size along y, metres' },
      storeys: { type: 'integer', minimum: 1, maximum: 100, default: 2, description: 'Number of storeys' },
      storeyHeight: { type: 'number', minimum: 2, maximum: 10, default: 3, description: 'Floor-to-floor height, metres' },
      footprint: { type: 'string', enum: FOOTPRINTS, default: 'rect', description: 'Plan shape: rect, L (one corner cut away), U (a notch in the back) or courtyard (a ring around an open yard)' },
      wing: { type: 'number', minimum: 0.2, maximum: 0.8, default: 0.5, description: 'L / U / courtyard: how deep the wings are, as a fraction of the size' },
      wallThickness: { type: 'number', minimum: 0.05, maximum: 1.5, default: 0.3, description: 'External wall thickness, metres (measured inwards from the outer size)' },
      slabThickness: { type: 'number', minimum: 0.05, maximum: 1.5, default: 0.25, description: 'Floor slab thickness, metres' },
      roof: { type: 'string', enum: ROOF_TYPES, default: 'gable', description: 'Roof shape; none = leave the top open' },
      pitch: { type: 'number', minimum: 1, maximum: 75, default: 30, description: 'Roof slope in degrees (gable, hip, shed)' },
      overhang: { type: 'number', minimum: 0, maximum: 3, default: 0.4, description: 'How far a pitched roof projects beyond the walls, metres' },
      windowSpacing: { type: 'number', minimum: 0, maximum: 50, default: 2.5, description: 'Distance between window centres along each wall, metres; 0 = no windows' },
      windowWidth: { type: 'number', minimum: 0.2, maximum: 10, default: 1.2, description: 'Window width, metres' },
      windowHeight: { type: 'number', minimum: 0.2, maximum: 6, default: 1.3, description: 'Window height, metres' },
      sill: { type: 'number', minimum: 0, maximum: 5, default: 0.9, description: 'Height of the window sill above the floor, metres' },
      door: { type: 'boolean', default: true, description: 'Put an entrance door in the middle of the front wall (y = 0) on the ground floor' },
      doorWidth: { type: 'number', minimum: 0.5, maximum: 6, default: 1, description: 'Entrance door width, metres' },
      doorHeight: { type: 'number', minimum: 1.5, maximum: 6, default: 2.1, description: 'Entrance door height, metres' },
      stairs: { type: 'boolean', default: false, description: 'With more than one storey: add a straight stair along the back wall on each floor and an opening in the slab above it' },
      output: { type: 'string', description: 'VFS path of the .ifc (default: <name>.ifc)' },
      glb: GLB_ARG, seed: SEED,
    },
  },
  examples: ['bim.generate', 'bim.generate name=Office width=24 depth=14 storeys=5 footprint=U roof=flat windowSpacing=3 glb=true', 'bim.generate name=Cottage width=9 depth=7 storeys=1 roof=hip pitch=35 overhang=0.6'],
  async run(a, ctx) {
    if (a.wallThickness * 2 + 1 > Math.min(a.width, a.depth)) throw new Error(`walls ${a.wallThickness} m thick leave no room inside a ${a.width} × ${a.depth} m building — make it larger or the walls thinner`);
    const { spec, notes } = generateSpec(a), built = buildIfc(spec, { seed: a.seed }), stem = String(a.name).replace(/[^\w.-]+/g, '_') || 'Building';
    const { output, glb } = await writeModel(built.text, a, stem, ctx);
    const specPath = `${vfs.stemOf(output.path)}.bim.json`, sp = await vfs.write(specPath, JSON.stringify(spec, null, 1), { mime: 'application/json' });
    return { output, glb, spec: sp.path, schema: 'IFC4', ...built.summary, notes: [...notes, ...built.notes].length ? [...notes, ...built.notes] : undefined, next: `edit ${sp.path} and run bim.create input=${sp.path}; or bim.plan / bim.quantities / mesh.render on ${output.path}` };
  },
});

// ══════════════════════════════════════════════════════════ reading ══
register({
  name: 'bim.info', readOnly: true,
  description: 'Describe an IFC file without changing it: schema (IFC2X3, IFC4, IFC4X3), the software that wrote it, project / site / building names, the units it uses, every storey with its elevation and number of physical elements (openings and spaces not counted), how many elements there are of each class (IfcWall, IfcDoor, …), materials, property-set and quantity-set names with how often they occur, and the size of the file. Start here with an unknown model; then bim.elements to query, bim.quantities for a take-off, bim.plan for a drawing, bim.validate to check it, mesh.render to look at it. Elevations and lengths are reported in metres whatever the file uses.',
  schema: { properties: { input: IN }, required: ['input'] },
  examples: ['bim.info input=house.ifc'],
  async run(a, ctx) {
    const st = vfs.stat(a.input), m = load(a.input, ctx), s = m.step, h = s.header, R = m.rel;
    const classes = {}, perStorey = new Map(); let products = 0, withGeometry = 0;
    for (const T of m.productTypes) { const arr = s.byType.get(T); classes[className(T)] = arr.length; products += arr.length; }
    for (const id of m.products()) { const l = m.line(id); if (l.args[6] instanceof Ref) withGeometry++; if (!isA(l.type, 'IFCELEMENT') || isA(l.type, 'IFCFEATUREELEMENT')) continue; const so = m.storeyOf(id); perStorey.set(so, (perStorey.get(so) || 0) + 1); }
    const names = (T, k = 2) => { const out = []; m.each(T, (id, args) => { if (typeof args[k] === 'string') out.push(args[k]); }); return out; };
    const tally = (list) => { const c = new Map(); for (const x of list) c.set(x, (c.get(x) || 0) + 1); return [...c].sort((x, y) => y[1] - x[1]); };
    const psets = tally(names('IFCPROPERTYSET')), qsets = tally(names('IFCELEMENTQUANTITY')), mats = [...new Set(names('IFCMATERIAL', 0))];
    const proj = s.byType.get('IFCPROJECT'), pa = proj?.length ? s.argsAt(proj[0]) : null;
    const types = [...s.byType.keys()].filter((T) => /TYPE$|STYLE$/.test(T) && T.startsWith('IFC') && s.argsAt(s.byType.get(T)[0]).length >= 8 && isGuid(s.argsAt(s.byType.get(T)[0])[0])).reduce((n, T) => n + s.byType.get(T).length, 0);
    const u = m.units;
    return {
      input: st.path, bytes: st.bytes, schema: m.schema, instances: s.count,
      file: { name: h.name || undefined, written: h.timeStamp || undefined, by: h.originatingSystem || undefined, exporter: h.preprocessor || undefined, viewDefinition: (h.description || []).find((d) => /ViewDefinition/i.test(d))?.replace(/^.*\[(.*)\].*$/, '$1').trim() || undefined },
      project: pa ? { name: typeof pa[2] === 'string' ? pa[2] : null, longName: typeof pa[5] === 'string' ? pa[5] : undefined, phase: typeof pa[6] === 'string' ? pa[6] : undefined } : null,
      sites: names('IFCSITE'), buildings: names('IFCBUILDING'),
      units: { length: u.length.symbol, area: u.area.symbol, volume: u.volume.symbol, angle: u.angle.symbol, metresPerLengthUnit: u.length.scale, declared: u.list.length },
      storeys: m.storeys.map((x) => ({ name: x.name, elevation: r(x.elevation), elements: perStorey.get(x.id) || 0, spaces: (R.children.get(x.id) || []).filter((c) => m.type(c) === 'IFCSPACE').length })),
      elementsOutsideStoreys: perStorey.get(null) || 0,
      products, withGeometry, classes: Object.fromEntries(Object.entries(classes).sort((x, y) => y[1] - x[1])),
      elementTypes: types, materials: mats.slice(0, 40), materialCount: mats.length,
      propertySets: Object.fromEntries(psets.slice(0, 30)), propertySetNames: psets.length, quantitySets: Object.fromEntries(qsets.slice(0, 20)),
      relationships: [...s.byType].filter(([T]) => T.startsWith('IFCREL')).reduce((n, [, arr]) => n + arr.length, 0),
      syntaxProblems: s.problems.length || undefined,
      note: qsets.length ? undefined : 'this file carries no quantity sets; bim.quantities will measure the geometry instead',
    };
  },
});

register({
  name: 'bim.elements', readOnly: true,
  description: 'List and query the elements of an IFC model. Without filters it returns every physical element (walls, slabs, doors, …; openings are left out unless you ask for class=IfcOpeningElement, spaces need class=IfcSpace). Filter by class (subclasses included), storey, a name pattern, GlobalId, and conditions on properties or quantities (where). Each element comes with its STEP id, GlobalId, class, name, storey, type and material; detail=full adds every property set and quantity set (values in metres, m², m³), the predefined type, tag and the wall or opening it is hosted in. Results are paged with limit / offset; total says how many matched. output writes all matches to a .csv (one column per property, named Pset.Property) or .json file instead of paging — use that for schedules.',
  schema: {
    properties: {
      input: IN, ...SELECT,
      detail: { type: 'string', enum: ['summary', 'full'], default: 'summary', description: 'summary = identity, storey, type, material; full = also property sets and quantities' },
      limit: { type: 'integer', minimum: 1, maximum: 1000, default: 50, description: 'How many elements to return in the result' },
      offset: { type: 'integer', minimum: 0, default: 0, description: 'Skip this many matches first' },
      output: { type: 'string', description: 'VFS path ending in .csv or .json: write every match there (with full detail)' },
    },
    required: ['input'],
  },
  examples: ['bim.elements input=house.ifc class=IfcDoor detail=full', 'bim.elements input=house.ifc class=IfcWall where=["IsExternal=true","NetVolume>2"]', 'bim.elements input=house.ifc storey=0 output=ground.csv'],
  async run(a, ctx) {
    const m = load(a.input, ctx), ids = select(m, a), total = ids.length;
    const slim = (e) => { const o = { ...e }; delete o.storeyId; delete o.hasGeometry; if (!e.hasGeometry) o.geometry = false; return o; };
    const page = ids.slice(a.offset, a.offset + a.limit).map((id) => slim(m.element(id, { psets: a.detail === 'full' })));
    let output;
    if (a.output) {
      const ext = vfs.extOf(a.output); if (ext !== 'csv' && ext !== 'json') throw new Error(`output must end in .csv or .json (got "${a.output}")`);
      const all = ids.map((id) => slim(m.element(id)));
      if (ext === 'json') output = await vfs.write(a.output, JSON.stringify(all, null, 1), { mime: 'application/json' });
      else {
        const base = ['id', 'guid', 'class', 'name', 'storey', 'type', 'material', 'predefinedType', 'tag', 'objectType', 'description'], cols = new Set(base), rows = all.map((e) => { const row = {}; for (const k of base) row[k] = e[k]; for (const [sn, props] of Object.entries({ ...(e.psets || {}), ...(e.quantities || {}) })) for (const [p, v] of Object.entries(props)) { const c = `${sn}.${p}`; cols.add(c); row[c] = v; } return row; });
        output = await vfs.write(a.output, toCsv(rows, [...cols]), { mime: 'text/csv' });
      }
    }
    return { input: vfs.stat(a.input).path, total, returned: page.length, offset: a.offset, output, elements: page, more: a.offset + page.length < total ? `offset=${a.offset + page.length} for the next page, or output=<file.csv> for all ${total}` : undefined };
  },
});

// quantities ---------------------------------------------------------
const AREA_KEYS = ['NetSideArea', 'NetArea', 'Area', 'NetFloorArea', 'GrossSideArea', 'GrossArea', 'GrossFloorArea', 'NetSurfaceArea', 'OuterSurfaceArea', 'GrossSurfaceArea', 'TotalSurfaceArea'];
const VOLUME_KEYS = ['NetVolume', 'GrossVolume', 'Volume'];
const LINEAR = ['IFCBEAM', 'IFCCOLUMN', 'IFCMEMBER', 'IFCPILE', 'IFCFLOWSEGMENT', 'IFCRAILING', 'IFCWALL', 'IFCREINFORCINGBAR', 'IFCCURTAINWALL'];
function fromQto(e) {
  const q = e.quantities; if (!q) return null; const flat = {}; for (const set of Object.values(q)) for (const [k, v] of Object.entries(set)) if (!(k in flat)) flat[k] = v;
  const pick = (keys) => { for (const k of keys) if (Number.isFinite(flat[k])) return flat[k]; return null; };
  const out = { length: pick(['Length']), area: pick(AREA_KEYS), volume: pick(VOLUME_KEYS) };
  return out.length === null && out.area === null && out.volume === null ? null : out;
}
function fromGeo(geo, T) {
  const m = G.measure(geo), p = geo.pos, x = geo.idx; let lo = Infinity, hi = -Infinity, up = 0;
  for (let i = 1; i < p.length; i += 3) { if (p[i] < lo) lo = p[i]; if (p[i] > hi) hi = p[i]; }
  for (let i = 0; i < x.length; i += 3) { const a = x[i] * 3, b = x[i + 1] * 3, c = x[i + 2] * 3, ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2], vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2], nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx, l = Math.hypot(nx, ny, nz); if (l > 0 && ny / l > 0.3) up += l / 2; }
  const fp = footprint(geo), h = hi - lo, vol = Math.abs(m.volume), out = { length: null, area: null, volume: vol > 1e-9 ? vol : null };
  if (LINEAR.some((c) => isA(T, c))) out.length = Math.max(fp.la, isA(T, 'IFCWALL') || isA(T, 'IFCCURTAINWALL') || isA(T, 'IFCRAILING') ? 0 : h);
  if (isA(T, 'IFCWALL')) out.area = fp.lb > 1e-6 && vol > 0 ? vol / fp.lb : fp.la * h;
  else if (isA(T, 'IFCDOOR') || isA(T, 'IFCWINDOW') || isA(T, 'IFCCURTAINWALL') || isA(T, 'IFCPLATE')) out.area = fp.la * h;
  else if (isA(T, 'IFCSLAB') || isA(T, 'IFCROOF') || isA(T, 'IFCCOVERING') || isA(T, 'IFCSPACE') || isA(T, 'IFCSTAIR') || isA(T, 'IFCRAMP') || isA(T, 'IFCFOOTING')) out.area = up;
  return out;
}
const GROUPS = ['class', 'storey', 'type', 'material', 'predefinedType', 'name'];
register({
  name: 'bim.quantities', readOnly: true,
  description: 'Quantity take-off: count, total length, area and volume of the elements of an IFC model, grouped by class, storey, type, material, predefined type or name (any combination, in the order given). Numbers come from the model\'s own quantity sets (Qto_…BaseQuantities / BaseQuantities) when an element has them; otherwise they are measured from the tessellated geometry — each row says which (source: qto, geometry or mixed). Area means the net face area for walls, doors, windows and plates, and the top surface for slabs, roofs, coverings and spaces; length is reported for linear elements (walls, beams, columns, members, railings, pipes). Everything is in metres, m² and m³ regardless of the file\'s units. Select a subset with class / storey / name / where; output writes the schedule as CSV. source=geometry ignores the quantity sets (a way to check them); source=qto never tessellates and leaves elements without quantity sets empty.',
  schema: {
    properties: {
      input: IN, ...SELECT,
      groupBy: { type: 'array', items: { type: 'string', enum: GROUPS }, default: ['class'], description: `Columns to group by, in order: ${GROUPS.join(', ')}` },
      source: { type: 'string', enum: ['auto', 'qto', 'geometry'], default: 'auto', description: 'auto = quantity sets where present, geometry otherwise' },
      output: { type: 'string', description: 'VFS path of a .csv to write the schedule to' },
    },
    required: ['input'],
  },
  examples: ['bim.quantities input=house.ifc', 'bim.quantities input=house.ifc groupBy=["storey","class"] output=takeoff.csv', 'bim.quantities input=house.ifc class=IfcWall groupBy=["type","material"] source=geometry'],
  async run(a, ctx) {
    const m = load(a.input, ctx), ids = select(m, a), groupBy = a.groupBy?.length ? a.groupBy : ['class'];
    if (!ids.length) throw new Error('no element matches that selection — check class / storey / where with bim.elements');
    const els = ids.map((id) => m.element(id)), need = a.source === 'geometry' ? els : a.source === 'qto' ? [] : els.filter((e) => !fromQto(e));
    let geoById = null;
    if (need.length) { const wanted = new Set(need.map((e) => e.id)), spaces = need.filter((e) => e.class === 'IfcSpace' || isA(m.type(e.id), 'IFCFEATUREELEMENT')).map((e) => e.id); const g = await geometry(a.input, ctx); geoById = new Map(g.elements.filter((e) => wanted.has(e.id)).map((e) => [e.id, e.geo])); if (spaces.length) for (const e of (await ifcToGeo(vfs.read(a.input), { model: m, only: spaces })).elements) geoById.set(e.id, e.geo); }
    const rows = new Map(); let unmeasured = 0;
    for (const e of els) {
      const key = groupBy.map((gk) => e[gk] ?? '(none)'), ks = key.join('\u0001'); let row = rows.get(ks);
      if (!row) rows.set(ks, row = { ...Object.fromEntries(groupBy.map((gk, i) => [gk, key[i]])), count: 0, length: 0, area: 0, volume: 0, _q: 0, _g: 0, _l: 0, _a: 0, _v: 0 });
      row.count++;
      let q = a.source === 'geometry' ? null : fromQto(e), src = 'q';
      if (!q && geoById) { const geo = geoById.get(e.id); if (geo) { q = fromGeo(geo, m.type(e.id)); src = 'g'; } }
      if (!q) { unmeasured++; continue; }
      if (src === 'q') row._q++; else row._g++;
      if (q.length !== null) { row.length += q.length; row._l++; } if (q.area !== null) { row.area += q.area; row._a++; } if (q.volume !== null) { row.volume += q.volume; row._v++; }
    }
    const list = [...rows.values()].map((x) => { const o = {}; for (const gk of groupBy) o[gk] = x[gk]; o.count = x.count; o.length = x._l ? r(x.length) : null; o.area = x._a ? r(x.area) : null; o.volume = x._v ? r(x.volume) : null; o.source = x._q && x._g ? 'mixed' : x._g ? 'geometry' : x._q ? 'qto' : 'none'; return o; }).sort((x, y) => groupBy.reduce((c, gk) => c || String(x[gk]).localeCompare(String(y[gk]), undefined, { numeric: true }), 0));
    const total = { count: els.length, length: r(list.reduce((s, x) => s + (x.length || 0), 0)), area: r(list.reduce((s, x) => s + (x.area || 0), 0)), volume: r(list.reduce((s, x) => s + (x.volume || 0), 0)) };
    let output; if (a.output) { if (vfs.extOf(a.output) !== 'csv') throw new Error(`output must end in .csv (got "${a.output}")`); output = await vfs.write(a.output, toCsv(list, [...groupBy, 'count', 'length', 'area', 'volume', 'source']), { mime: 'text/csv' }); }
    return { input: vfs.stat(a.input).path, units: { length: 'm', area: 'm²', volume: 'm³' }, groupBy, rows: list.slice(0, 200), rowsOmitted: list.length > 200 ? list.length - 200 : undefined, total, output, unmeasured: unmeasured || undefined, note: unmeasured ? `${unmeasured} element(s) have neither quantity sets nor geometry that could be measured` : (list.some((x) => x.source !== 'qto') ? 'rows with source geometry or mixed were measured from tessellated solids: volumes are exact for closed solids, wall areas are volume ÷ thickness' : undefined) };
  },
});

// ═══════════════════════════════════════════════════════ validation ══
register({
  name: 'bim.validate', readOnly: true,
  description: 'Check an IFC file for the structural faults that make BIM tools reject or misread it, and say how to fix each one. Checks: STEP syntax and truncated files; duplicate instance ids; references to instances that do not exist; missing or duplicated IfcProject; missing units; GlobalIds that are malformed or used twice; storeys not attached to a building; elements that sit in no storey or spatial container; elements without a placement or without geometry; openings that void nothing and doors or windows that fill a missing opening; relationships with nothing in them; duplicate storey elevations. valid is true when there are no errors (warnings and notes do not count). Each issue has a severity (error, warning, note), a count and example STEP ids you can pass to bim.elements guid=#id. This checks the structure, not the full EXPRESS schema or model-view rules — for certification use the buildingSMART validation service.',
  schema: { properties: { input: IN, examples: { type: 'integer', minimum: 0, maximum: 50, default: 5, description: 'How many example ids to list per issue' } }, required: ['input'] },
  examples: ['bim.validate input=house.ifc'],
  async run(a, ctx) {
    const m = load(a.input, ctx), s = m.step, b = s.bytes, R = m.rel, issues = [];
    const add = (severity, code, message, list, fix) => { if (Array.isArray(list) && !list.length) return; issues.push({ severity, code, message, count: Array.isArray(list) ? list.length : undefined, examples: Array.isArray(list) ? list.slice(0, a.examples).map((x) => (typeof x === 'number' ? `#${x}` : x)) : undefined, fix }); };
    for (const p of s.problems.slice(0, 5)) add('error', 'syntax', p, null, 're-export the file; it is damaged or truncated');
    if (!['IFC2X3', 'IFC4', 'IFC4X3', 'IFC4X3_ADD2', 'IFC4X1', 'IFC4X2', 'IFC4X3_RC1', 'IFC4X3_TC1', 'IFC4X3_ADD1'].includes(m.schema)) add(m.schema === 'UNKNOWN' ? 'error' : 'warning', 'schema', `FILE_SCHEMA is "${m.schema}"`, null, 'the header should name IFC2X3, IFC4 or IFC4X3');
    add('error', 'duplicate-id', 'instance ids used more than once (later definitions hide earlier ones)', s.duplicateIds, 'renumber the instances; every #id must be unique');
    // dangling references
    ctx.progress(0.55, 'references');
    const dangling = []; let refs = 0;
    for (let i = 0; i < s.count && dangling.length < 1000; i++) { const e = s.a1[i]; for (let p = s.a0[i]; p < e; p++) { const c = b[p]; if (c === 39) { p++; while (p < e) { if (b[p] === 39) { if (b[p + 1] === 39) p++; else break; } p++; } } else if (c === 35) { let id = 0; p++; while (b[p] >= 48 && b[p] <= 57) id = id * 10 + b[p++] - 48; p--; refs++; if (s.ix(id) < 0) { dangling.push(s.ids[i]); break; } } } }
    add('error', 'dangling-reference', 'instances that refer to an instance id which is not in the file', dangling, 'the file is incomplete (truncated or badly merged); re-export it');
    const np = m.count('IFCPROJECT'); if (np !== 1) add('error', 'project', np ? `there are ${np} IfcProject instances; exactly one is required` : 'there is no IfcProject; every IFC file needs exactly one', null, np ? 'merge the projects' : 'the file is a fragment — it cannot be opened as a model');
    const u = m.units; if (!u.list.length) add('error', 'units', 'no units are declared (IfcProject.UnitsInContext is empty)', null, 'lengths were read as metres, which may be wrong by a factor of 1000'); else if (!u.length.declared) add('error', 'units', 'no length unit is declared', null, 'lengths were read as metres');
    // GlobalIds
    ctx.progress(0.7, 'GlobalIds');
    const seen = new Map(), dup = [], bad = [];
    for (let i = 0; i < s.count; i++) { const p = s.a0[i]; if (b[p] !== 39 || b[p + 23] !== 39) continue; const T = s.typeNames[s.ty[i]]; if (!(T.startsWith('IFCREL') || m.productTypes.has(T) || T === 'IFCPROJECT' || T === 'IFCPROPERTYSET' || T === 'IFCELEMENTQUANTITY' || /TYPE$/.test(T)) || s.a1[i] - p < 30) continue; let g = ''; for (let k = 1; k <= 22; k++) g += String.fromCharCode(b[p + k]); if (!isGuid(g)) bad.push(s.ids[i]); if (seen.has(g)) dup.push(s.ids[i]); else seen.set(g, s.ids[i]); }
    add('error', 'duplicate-guid', 'GlobalIds used by more than one object (they must be unique in the file)', dup, 'give each object its own GlobalId — copies made by duplicating elements often keep the old one');
    add('warning', 'malformed-guid', 'GlobalIds that are not valid 22-character IFC identifiers', bad, 'regenerate them with the authoring tool');
    // spatial structure
    const storeys = m.storeys; if (!storeys.length && !m.count('IFCBUILDING') && !m.count('IFCSITE') && !m.products('IFCFACILITY').length) add('warning', 'no-spatial-structure', 'the model has no site, building or storey', null, 'elements cannot be located by storey; add a spatial structure');
    add('warning', 'storey-unattached', 'storeys that are not aggregated under a building', storeys.filter((x) => !R.parent.has(x.id)).map((x) => x.id), 'add an IfcRelAggregates from the building to these storeys');
    const elevs = new Map(); for (const x of storeys) if (x.elevation !== null) { const k = x.elevation.toFixed(3); elevs.set(k, [...(elevs.get(k) || []), x.id]); }
    add('note', 'storey-elevation', 'storeys that share the same elevation', [...elevs.values()].filter((l) => l.length > 1).flat(), 'usually a duplicated level');
    ctx.progress(0.85, 'elements');
    const els = m.products('IFCELEMENT'), spatialAncestor = (id) => { let cur = id; for (let k = 0; k < 24 && cur !== undefined; k++) { const T = m.type(cur); if (T && (isA(T, 'IFCSPATIALELEMENT') || T === 'IFCPROJECT') && cur !== id) return true; cur = R.container.get(cur) ?? R.parent.get(cur) ?? R.voids.get(cur) ?? R.fills.get(cur); } return false; };
    const loose = [], noPlace = [], noGeo = [], unnamed = [];
    for (const id of els) { const l = m.line(id), T = l.type; if (!spatialAncestor(id)) loose.push(id); if (!(l.args[5] instanceof Ref)) noPlace.push(id); if (!(l.args[6] instanceof Ref) && !(R.children.get(id) || []).length && !isA(T, 'IFCELEMENTASSEMBLY')) noGeo.push(id); if (typeof l.args[2] !== 'string' || !l.args[2]) unnamed.push(id); }
    add('warning', 'not-in-spatial-structure', 'elements that belong to no storey, building or site (many viewers hide them)', loose, 'add them to an IfcRelContainedInSpatialStructure of their storey');
    add('warning', 'no-placement', 'elements without an ObjectPlacement', noPlace, 'they have no position; give them an IfcLocalPlacement');
    add('note', 'no-geometry', 'elements without any shape representation (and no parts)', noGeo, 'they exist as data only and will not show in a viewer');
    add('note', 'unnamed', 'elements without a name', unnamed, 'names make schedules readable');
    add('warning', 'opening-without-host', 'openings that are not connected to any element by IfcRelVoidsElement', m.products('IFCOPENINGELEMENT').filter((id) => !R.voids.has(id)), 'the hole is not cut; connect it to its wall or slab or delete it');
    add('error', 'fill-without-opening', 'IfcRelFillsElement relations whose opening does not exist', [...R.fills].filter(([, op]) => !m.line(op)).map(([el]) => el), 're-export; the relation points at a deleted opening');
    const empty = []; for (const [T, arr] of s.byType) if (/^IFCREL(AGGREGATES|NESTS|CONTAINEDINSPATIALSTRUCTURE|DEFINESBY|ASSOCIATES|ASSIGNS)/.test(T)) for (const i of arr) { const args = s.argsAt(i); if ((Array.isArray(args[4]) && !args[4].length) || (Array.isArray(args[5]) && !args[5].length)) empty.push(s.ids[i]); }
    add('warning', 'empty-relationship', 'relationships that relate nothing', empty, 'delete them');
    const errors = issues.filter((x) => x.severity === 'error').length, warnings = issues.filter((x) => x.severity === 'warning').length;
    return { input: vfs.stat(a.input).path, schema: m.schema, valid: errors === 0, errors, warnings, notes: issues.length - errors - warnings, checked: { instances: s.count, references: refs, globalIds: seen.size, elements: els.length, storeys: storeys.length }, issues };
  },
});

// ═══════════════════════════════════════════════════════════ editing ══
// classes whose attribute list is exactly the nine standard ones (…, Tag, PredefinedType) in IFC4, so one can become another
const STD9 = ['IfcWall', 'IfcSlab', 'IfcColumn', 'IfcBeam', 'IfcMember', 'IfcPlate', 'IfcRoof', 'IfcStair', 'IfcRamp', 'IfcRailing', 'IfcCovering', 'IfcCurtainWall', 'IfcFooting', 'IfcPile', 'IfcChimney', 'IfcShadingDevice', 'IfcBuildingElementProxy', 'IfcFurniture'];
const ARITY_2X3 = { IfcWall: 8, IfcWallStandardCase: 8, IfcBeam: 8, IfcColumn: 8, IfcMember: 8, IfcPlate: 8, IfcCurtainWall: 8, IfcFurnishingElement: 8, IfcBuildingElementProxy: 9, IfcSlab: 9, IfcCovering: 9, IfcRailing: 9 };
const stepValue = (v) => (v === null ? null : typeof v === 'boolean' ? typed('IFCBOOLEAN', v) : typeof v === 'number' ? (Number.isInteger(v) && Math.abs(v) < 2 ** 31 ? typed('IFCINTEGER', int(v)) : typed('IFCREAL', v)) : String(v).length > 255 ? typed('IFCTEXT', String(v)) : typed('IFCLABEL', String(v)));
register({
  name: 'bim.edit',
  description: `Change elements of an IFC model and write a new file; everything not touched is copied byte for byte. First select what to change — by guid, class, storey, name pattern and/or where conditions (the same selection as bim.elements; run that first to see what matches) — then give one or more actions: set renames or re-describes (name, description, objectType, tag); properties adds or overwrites property values, creating the property set if needed, e.g. {"Pset_WallCommon":{"FireRating":"REI 60"}} (a set shared with elements outside the selection is split, so only the selected ones change); toClass turns elements into another class, e.g. IfcBuildingElementProxy → IfcWall, between classes with the same attribute layout (IFC4: ${STD9.map((c) => c.slice(3)).join(', ')}); delete removes the elements, takes them out of every relationship, removes the openings they host together with the doors and windows in them, for a door or window also removes its opening so the wall closes up, and sweeps the shapes, placements and property values nothing else uses. The result reports how many elements were changed and lists the first few. Geometry is not edited here: rebuild with bim.create, or replace an element with bim.fromMesh.`,
  schema: {
    properties: {
      input: IN, ...SELECT,
      all: { type: 'boolean', default: false, description: 'Allow the action to apply to every element when no selection is given' },
      set: { type: 'object', description: 'Attributes to overwrite on each selected element: name, description, objectType, tag (strings; null clears)' },
      properties: { type: 'object', description: 'Property sets to write: { "PsetName": { "Property": value, … } }. Values may be strings, numbers or booleans' },
      toClass: { type: 'string', description: 'New IFC class for the selected elements' },
      predefinedType: { type: 'string', description: 'With toClass: the PredefinedType to store (e.g. PARTITIONING, FLOOR, USERDEFINED). Default: left empty' },
      delete: { type: 'boolean', default: false, description: 'Remove the selected elements from the model' },
      output: { type: 'string', description: 'VFS path of the IFC to write (default: <input>.edit.ifc)' },
    },
    required: ['input'],
  },
  examples: ['bim.edit input=house.ifc class=IfcWall where=["IsExternal=true"] properties={"Pset_WallCommon":{"FireRating":"REI 60","ThermalTransmittance":0.24}}', 'bim.edit input=house.ifc name="Window 3" delete=true', 'bim.edit input=house.ifc class=IfcDoor set={"name":"Front door","tag":"D-01"} output=house2.ifc'],
  async run(a, ctx) {
    const m = load(a.input, ctx), s = m.step, R = m.rel;
    if (!a.set && !a.properties && !a.toClass && !a.delete) throw new Error('nothing to do: give set, properties, toClass and/or delete=true');
    if (!a.guid && !a.class && !a.storey && !a.name && !(a.where || []).length && !a.all) throw new Error('no selection: give guid, class, storey, name or where — or all=true to change every element');
    const ids = select(m, a, 'IfcProduct'); if (!ids.length) throw new Error('no element matches that selection — check it with bim.elements');
    const changes = new Map(), remove = new Set(), w = new StepWriter(s.maxId + 1), guid = guidMaker(), done = { renamed: 0, properties: 0, reclassified: 0, deleted: 0 };
    const change = (i, k, text) => { let c = changes.get(i); if (!(c instanceof Map)) changes.set(i, c = new Map()); c.set(k, text); };
    if (a.set) {
      const pos = { name: 2, description: 3, objecttype: 4, tag: 7 };
      for (const [k, v] of Object.entries(a.set)) { const p = pos[k.toLowerCase()]; if (p === undefined) throw new Error(`set: unknown attribute "${k}" — one of name, description, objectType, tag`); for (const id of ids) { if (p === 7 && !isA(m.type(id), 'IFCELEMENT')) continue; change(s.ix(id), p, v === null || v === '' ? '$' : encodeString(String(v))); } }
      done.renamed = ids.length;
    }
    if (a.properties) {
      const oh = (() => { const o = s.byType.get('IFCOWNERHISTORY'); return o?.length ? new Ref(s.ids[o[0]]) : null; })();
      if (!oh && m.schema === 'IFC2X3') throw new Error('this IFC2x3 file has no IfcOwnerHistory, which new property sets must refer to');
      for (const [setName, props] of Object.entries(a.properties)) {
        if (!props || typeof props !== 'object') throw new Error(`properties.${setName} must be an object of { Property: value }`);
        // group the selection by the property set of that name each element already has
        const groups = new Map();
        for (const id of ids) { let old = null; for (const pid of R.defs.get(id) || []) { const l = m.line(pid); if (l?.type === 'IFCPROPERTYSET' && l.args[2] === setName) { old = pid; break; } } const g = groups.get(old) || []; g.push(id); groups.set(old, g); }
        for (const [old, members] of groups) {
          const keep = []; if (old !== null) for (const pr of m.line(old).args[4] || []) { if (!(pr instanceof Ref)) continue; const pl = m.line(pr.id), pn = pl && typeof pl.args[0] === 'string' ? pl.args[0] : null; if (pn !== null && Object.keys(props).some((k) => k.toLowerCase() === pn.toLowerCase())) continue; keep.push(pr); }
          const fresh = Object.entries(props).filter(([, v]) => v !== null && v !== undefined).map(([k, v]) => { if (typeof v === 'object') throw new Error(`properties.${setName}.${k}: a value must be a string, number or boolean`); return w.add('IFCPROPERTYSINGLEVALUE', [k, null, stepValue(v), null]); });
          const pset = w.add('IFCPROPERTYSET', [guid(), oh, setName, null, [...keep, ...fresh]]);
          w.add('IFCRELDEFINESBYPROPERTIES', [guid(), oh, null, null, members.map((id) => new Ref(id)), pset]);
          if (old !== null) { // detach the members from the relations that gave them the old set
            const mem = new Set(members);
            m.each('IFCRELDEFINESBYPROPERTIES', (rid, args, i) => { if (!(args[5] instanceof Ref) || args[5].id !== old) return; const left = (args[4] || []).filter((x) => x instanceof Ref && !mem.has(x.id)); if (left.length === (args[4] || []).length) return; if (left.length) change(i, 4, ser(left)); else remove.add(i); });
          }
          done.properties += members.length;
        }
      }
    }
    if (a.toClass) {
      const target = STD9.find((c) => c.toLowerCase() === String(a.toClass).toLowerCase()) || Object.keys(ARITY_2X3).find((c) => c.toLowerCase() === String(a.toClass).toLowerCase());
      const is23 = m.schema === 'IFC2X3', ar = (c) => (is23 ? ARITY_2X3[c] : STD9.includes(c) ? 9 : undefined);
      if (!target || !ar(target)) throw new Error(`toClass "${a.toClass}" is not supported for ${m.schema} — one of: ${(is23 ? Object.keys(ARITY_2X3) : STD9).join(', ')}`);
      for (const id of ids) {
        const i = s.ix(id), from = className(s.typeAt(i)), n = s.argsAt(i).length;
        if (ar(from) === undefined || n !== ar(from)) throw new Error(`#${id} is an ${from}, whose attributes differ from ${target}'s, so it cannot simply be relabelled — supported sources: ${(is23 ? Object.keys(ARITY_2X3) : STD9).join(', ')}`);
        const head = new TextEncoder().encode(`#${id}=${target.toUpperCase()}(`), body = s.bytes.subarray(s.a0[i], (() => { let p = s.a0[i], depth = 0, commas = 0; const b = s.bytes; for (; p < s.a1[i]; p++) { const c = b[p]; if (c === 39) { p++; while (p < s.a1[i]) { if (b[p] === 39) { if (b[p + 1] === 39) p++; else break; } p++; } } else if (c === 40) depth++; else if (c === 41) depth--; else if (c === 44 && depth === 0 && ++commas === 8) break; } return p; })());
        const tail = new TextEncoder().encode(`${ar(target) === 9 ? `,${a.predefinedType ? `.${String(a.predefinedType).toUpperCase()}.` : '$'}` : ''});`), out = new Uint8Array(head.length + body.length + tail.length);
        out.set(head); out.set(body, head.length); out.set(tail, head.length + body.length);
        if (changes.get(i) instanceof Map) throw new Error('toClass cannot be combined with set in one call — run them as two edits');
        changes.set(i, out); done.reclassified++;
      }
    }
    if (a.delete) {
      const gone = new Set(ids);
      for (const id of ids) { for (const op of R.openings.get(id) || []) { gone.add(op); if (R.filledBy.has(op)) gone.add(R.filledBy.get(op)); } if (R.fills.has(id)) gone.add(R.fills.get(id)); }
      for (const id of gone) { remove.add(s.ix(id)); changes.delete(s.ix(id)); }
      for (const [T, arr] of s.byType) if (T.startsWith('IFCREL')) for (const i of arr) {
        if (remove.has(i)) continue; const args = s.argsAt(i); let drop = false;
        args.forEach((v, k) => { if (k < 4) return; if (v instanceof Ref && gone.has(v.id)) drop = true; else if (Array.isArray(v) && v.some((x) => x instanceof Ref && gone.has(x.id))) { const left = v.filter((x) => !(x instanceof Ref && gone.has(x.id))); if (left.length) change(i, k, ser(left)); else drop = true; } });
        if (drop) { remove.add(i); changes.delete(i); }
      }
      done.deleted = gone.size;
    }
    let swept = 0, holders = 0;
    if (remove.size) { // sweep what only the removed instances were holding (shapes, placements, property values, styles)
      // styles and layers point *at* shapes without owning them: they must not keep a shape alive
      const WEAK = { IFCSTYLEDITEM: 0, IFCPRESENTATIONLAYERASSIGNMENT: 2, IFCPRESENTATIONLAYERWITHSTYLE: 2 }, weak = (i) => s.typeAt(i) in WEAK;
      const incoming = new Int32Array(s.count), first = [...remove];
      for (let i = 0; i < s.count; i++) { if (weak(i)) continue; for (const id of s.refsAt(i)) { const t = s.ix(id); if (t >= 0) incoming[t]++; } }
      for (const line of w.lines) { let k = 0; for (const mm of line.matchAll(/#(\d+)/g)) { if (k++ === 0) continue; const t = s.ix(+mm[1]); if (t >= 0) incoming[t]++; } }
      const release = (start) => { const stack = [start]; while (stack.length) { const i = stack.pop(); for (const id of s.refsAt(i)) { const t = s.ix(id); if (t < 0 || remove.has(t) || weak(t)) continue; if (--incoming[t] === 0) { remove.add(t); changes.delete(t); swept++; stack.push(t); } } } };
      for (const i of first) if (!weak(i)) release(i);
      for (const [T, k] of Object.entries(WEAK)) for (const i of s.byType.get(T) || []) {
        if (remove.has(i)) continue; const v = s.argsAt(i)[k];
        if (v instanceof Ref) { if (s.ix(v.id) >= 0 && remove.has(s.ix(v.id))) { remove.add(i); changes.delete(i); swept++; } }
        else if (Array.isArray(v) && v.some((x) => x instanceof Ref && remove.has(s.ix(x.id)))) { const left = v.filter((x) => !(x instanceof Ref && remove.has(s.ix(x.id)))); if (left.length) change(i, k, ser(left)); else { remove.add(i); changes.delete(i); swept++; } }
      }
      for (let i = 0; i < s.count; i++) if (!remove.has(i) && !(changes.get(i) instanceof Map) && s.refsAt(i).some((id) => { const t = s.ix(id); return t >= 0 && remove.has(t); })) holders++;
    }
    const bytes = s.rewrite({ changes, remove, append: w.lines });
    const path = a.output ? vfs.out(a.output) : vfs.out(undefined, a.input, 'edit', 'ifc'), output = await vfs.write(path, bytes, { mime: IFC_MIME });
    const check = openIfc(bytes); // the result must still parse
    return { output, selected: ids.length, ...Object.fromEntries(Object.entries(done).filter(([, v]) => v)), instances: { before: s.count, after: check.step.count }, elements: ids.slice(0, 12).map((id) => { const e = m.element(id, { psets: false }); return { id, class: e.class, name: e.name, storey: e.storey }; }), removedInstances: remove.size || undefined, warning: holders ? `${holders} instance(s) of a kind this tool does not know still refer to removed ones — run bim.validate on the result` : undefined };
  },
});

// ═══════════════════════════════════════════════════════ IFC ⇄ mesh ══
const MESH_OUT = ['glb', 'gltf', 'obj', 'stl', 'ply', 'off'];
register({
  name: 'bim.toMesh',
  description: 'Turn an IFC model into a triangle mesh: every element\'s solids are evaluated (extrusions, booleans, openings cut out, BReps, mapped items) and written as GLB / glTF, OBJ, STL, PLY or OFF in metres, Y up. GLB and glTF keep the model\'s structure: one node per element, named, grouped under a node per storey, with the GlobalId, class, storey and STEP id in the node\'s extras, and one material per IFC colour (glass stays transparent) — so a viewer or game engine can still pick single elements. nodes=false, and the other formats, merge everything into one mesh with the colours as vertex colours. Filter with class / storey / name / where (e.g. structure only: class=IfcWall,IfcSlab,IfcColumn,IfcBeam). colors=class paints by element class instead of the file\'s own styles, which makes any model readable. spaces=true adds the room volumes. Follow with mesh.optimize or mesh.compress to shrink it for the web, mesh.render for a picture, or mesh.lowpoly for a stylised version.',
  schema: {
    properties: {
      input: IN, ...SELECT,
      output: { type: 'string', description: `VFS path to write; the extension picks the format (${MESH_OUT.join(', ')}). Default: <input>.glb` },
      nodes: { type: 'boolean', default: true, description: 'glb / gltf: keep one named node per element (with GlobalId in extras). false = one merged mesh with vertex colours' },
      colors: { type: 'string', enum: ['ifc', 'class', 'none'], default: 'ifc', description: 'ifc = the surface styles of the file (class colours where it has none); class = a fixed colour per class; none = no colour' },
      spaces: { type: 'boolean', default: false, description: 'Include IfcSpace volumes (translucent)' },
      segments: { type: 'integer', minimum: 6, maximum: 64, default: 12, description: 'Facets per full circle when curved shapes are tessellated' },
    },
    required: ['input'],
  },
  examples: ['bim.toMesh input=house.ifc', 'bim.toMesh input=house.ifc class=IfcWall,IfcSlab,IfcRoof colors=class output=shell.glb', 'bim.toMesh input=house.ifc storey=0 nodes=false output=ground.obj'],
  async run(a, ctx) {
    const m = load(a.input, ctx), path = a.output ? vfs.out(a.output) : vfs.out(undefined, a.input, '', 'glb'), ext = vfs.extOf(path);
    if (!MESH_OUT.includes(ext)) throw new Error(`cannot write ".${ext}" here — the output must end in one of: ${MESH_OUT.join(', ')} (for Draco or meshopt, write .glb and run mesh.compress)`);
    const filtered = a.class || a.storey || a.name || a.guid || (a.where || []).length, wanted = filtered ? new Set(select(m, a)) : null;
    let els;
    if (a.colors === 'ifc' && a.segments === 12) els = (await geometry(a.input, ctx)).elements;
    else els = (await ifcToGeo(vfs.read(a.input), { model: m, colors: a.colors === 'class' ? 'class' : 'ifc', segments: a.segments })).elements;
    if (wanted) els = els.filter((e) => wanted.has(e.id));
    if (a.spaces || (a.class && /space/i.test(a.class))) { const ids = (wanted ? [...wanted] : m.products('IFCSPACE')).filter((id) => m.type(id) === 'IFCSPACE' && !els.some((e) => e.id === id)); if (ids.length) els = [...els, ...(await ifcToGeo(vfs.read(a.input), { model: m, only: ids, colors: 'class', segments: a.segments })).elements]; }
    if (!els.length) throw new Error(filtered ? 'no element with geometry matches that selection — check it with bim.elements' : 'this IFC has no geometry that could be tessellated (bim.validate lists elements without shapes)');
    ctx.progress(0.8, 'writing');
    let triangles = 0, vertices = 0; for (const e of els) { triangles += e.geo.idx.length / 3; vertices += e.geo.pos.length / 3; }
    let bytes, mime, nodes = 0, materials = 0;
    if ((ext === 'glb' || ext === 'gltf') && a.nodes) {
      const doc = { json: { asset: { version: '2.0', generator: 'metamorphosis bim.toMesh' }, scene: 0, scenes: [{ nodes: [] }], nodes: [], meshes: [], materials: [], accessors: [] }, acc: [], images: [], src: {} }, j = doc.json, mats = new Map();
      const material = (c) => { const k = c.map((v) => Math.round(v * 255)).join(','); let i = mats.get(k); if (i === undefined) { i = j.materials.length; mats.set(k, i); j.materials.push({ pbrMetallicRoughness: { baseColorFactor: c.map((v) => +v.toFixed(4)), metallicFactor: 0, roughnessFactor: 0.85 }, doubleSided: true, ...(c[3] < 0.999 ? { alphaMode: 'BLEND' } : {}) }); } return i; };
      const groups = new Map(), groupNode = (sid) => { let gi = groups.get(sid); if (gi === undefined) { const st = m.storeys.find((x) => x.id === sid); gi = j.nodes.length; j.nodes.push({ name: st ? st.name : 'no storey', children: [], ...(st ? { extras: { class: 'IfcBuildingStorey', GlobalId: st.guid, elevation: r(st.elevation) } } : {}) }); groups.set(sid, gi); } return gi; };
      for (const st of m.storeys) groupNode(st.id);
      for (const e of els) {
        const g = e.geo, info = m.element(e.id, { psets: false }), P = addAccessor(doc, g.pos, 'VEC3'), N = addAccessor(doc, g.nrm, 'VEC3'), big = g.pos.length / 3 > 65535, byMat = new Map();
        for (const run of e.pieces) { const mi = a.colors === 'none' ? -1 : material(run.color); (byMat.get(mi) || byMat.set(mi, []).get(mi)).push(run); }
        const prims = [...byMat].map(([mi, runs]) => { const n = runs.reduce((t, x) => t + x.count, 0), ix = big ? new Uint32Array(n) : new Uint16Array(n); let o = 0; for (const x of runs) { ix.set(g.idx.subarray(x.start, x.start + x.count), o); o += x.count; } return { attributes: { POSITION: P, NORMAL: N }, indices: addAccessor(doc, ix, 'SCALAR'), mode: 4, ...(mi >= 0 ? { material: mi } : {}) }; });
        j.meshes.push({ name: info.name || info.class, primitives: prims });
        const ni = j.nodes.length; j.nodes.push({ name: info.name || `${info.class} #${e.id}`, mesh: j.meshes.length - 1, extras: { GlobalId: info.guid, class: info.class, storey: info.storey, type: info.type, material: info.material, expressId: e.id } });
        j.nodes[groupNode(info.storeyId ?? null)].children.push(ni);
      }
      for (const gi of groups.values()) { if (j.nodes[gi].children.length) j.scenes[0].nodes.push(gi); else delete j.nodes[gi].children; }
      if (!j.materials.length) delete j.materials;
      const wr = await writeDoc(doc, { container: ext }); bytes = wr.bytes; mime = wr.mime; nodes = els.length; materials = mats.size;
    } else {
      const geo = G.merge(els.map((e) => (a.colors === 'none' ? { pos: e.geo.pos, nrm: e.geo.nrm, idx: e.geo.idx } : e.geo)));
      if (ext === 'glb' || ext === 'gltf') { const doc = { json: { asset: { version: '2.0', generator: 'metamorphosis bim.toMesh' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0, name: vfs.stemOf(path) }], meshes: [{ primitives: [{ attributes: {}, mode: 4 }] }], accessors: [] }, acc: [], images: [], src: {} }, p = doc.json.meshes[0].primitives[0]; p.attributes.POSITION = addAccessor(doc, geo.pos, 'VEC3'); p.attributes.NORMAL = addAccessor(doc, geo.nrm, 'VEC3'); if (geo.col) p.attributes.COLOR_0 = addAccessor(doc, geo.col, 'VEC4'); p.indices = addAccessor(doc, geo.idx, 'SCALAR'); const wr = await writeDoc(doc, { container: ext }); bytes = wr.bytes; mime = wr.mime; }
      else if (ext === 'obj') { bytes = writeObj(geo, vfs.stemOf(path)); mime = 'model/obj'; }
      else if (ext === 'stl') { bytes = writeStl(geo, false, vfs.stemOf(path)); mime = 'model/stl'; }
      else if (ext === 'ply') { bytes = writePly(geo, false); mime = 'model/ply'; }
      else { bytes = writeOff(geo); mime = 'model/off'; }
    }
    const output = await vfs.write(path, bytes, { mime, meta: { vertices, triangles } });
    let lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity]; for (const e of els) for (let i = 0; i < e.geo.pos.length; i++) { const k = i % 3, v = e.geo.pos[i]; if (v < lo[k]) lo[k] = v; if (v > hi[k]) hi[k] = v; }
    const classes = {}; for (const e of els) classes[e.class] = (classes[e.class] || 0) + 1;
    return { output, elements: els.length, triangles, vertices, nodes: nodes || undefined, materials: materials || undefined, classes, bbox: { min: lo.map((v) => r(v)), max: hi.map((v) => r(v)), size: hi.map((v, i) => r(v - lo[i])) }, axes: 'metres, Y up (IFC z → y, IFC y → −z)' };
  },
});

const WRAP = [...new Set([...STD9, 'IfcFurniture'])];
register({
  name: 'bim.fromMesh',
  description: `Bring a mesh into BIM: wrap any 3D file (glb, gltf, obj, stl, ply, off, drc) as one IFC element with a tessellated shape (IfcTriangulatedFaceSet), a name, a class, a material and its measured volume and surface area. Without into it writes a new IFC4 file with a project, site, building and one storey around the element; with into=<existing.ifc> it adds the element to that model, in the storey you name (IFC4 or later only — IFC2x3 has no tessellated shapes). The mesh is taken as metres, Y up (the mesh room's convention) and turned to IFC's Z up; use scale for other units (0.001 for millimetres) and upAxis=z if the file is already Z up. position moves it, in the IFC's plan coordinates. Class is ${WRAP.map((c) => c.slice(3)).join(', ')} — BuildingElementProxy by default, the honest class for "a thing with a shape". Large meshes make large text files: about 60 bytes per triangle; simplify first with mesh.simplify (the limit here is 400 000 triangles).`,
  schema: {
    properties: {
      input: { type: 'string', description: 'VFS path of the mesh: glb, gltf, obj, stl, ply, off or drc' },
      output: { type: 'string', description: 'VFS path of the .ifc to write (default: <input>.ifc, or <into>.add.ifc)' },
      into: { type: 'string', description: 'An existing IFC4 file to add the element to (it is not modified; the result is written to output)' },
      storey: { type: 'string', description: 'With into: the storey that will contain the element — name or index from the lowest (default: the lowest). Without into: the name of the new storey' },
      class: { type: 'string', default: 'IfcBuildingElementProxy', description: 'IFC class of the new element' },
      name: { type: 'string', description: 'Element name (default: the mesh file name)' },
      scale: { type: 'number', exclusiveMinimum: 0, default: 1, description: 'Multiply mesh coordinates by this to get metres' },
      upAxis: { type: 'string', enum: ['y', 'z'], default: 'y', description: 'Which axis points up in the mesh file' },
      position: { type: 'array', items: { type: 'number' }, description: 'Where to put the mesh origin: [x, y, z] in metres, in IFC axes (z up), relative to the storey' },
      color: { type: 'string', description: 'Surface colour #rrggbb (default: the average vertex colour of the mesh, else a neutral grey)' },
      material: { type: 'string', description: 'Material name to associate' },
      properties: { type: 'object', description: 'Extra property sets: { "PsetName": { "Property": value } }' },
    },
    required: ['input'],
  },
  examples: ['bim.fromMesh input=statue.glb name="Statue" class=IfcFurniture', 'bim.fromMesh input=tank.stl scale=0.001 upAxis=z into=plant.ifc storey=0 position=[4,2,0] material=Steel'],
  async run(a, ctx) {
    const cls = WRAP.find((c) => c.toLowerCase() === String(a.class).toLowerCase() || c.slice(3).toLowerCase() === String(a.class).toLowerCase());
    if (!cls) throw new Error(`class "${a.class}" is not available here — one of: ${WRAP.join(', ')}`);
    if (vfs.extOf(a.input) === 'ifc') throw new Error('input is already an IFC file; this tool wraps meshes (glb, obj, stl, …)');
    // read the mesh through the mesh room (any format it knows), as binary PLY
    const tmp = vfs.unique('.bim-tmp', 'ply'); let geo;
    try { await M.run('mesh.convert', { input: a.input, output: tmp }, ctx); geo = readPly(vfs.read(tmp)).geo; } finally { vfs.rm(tmp); }
    if (!geo.idx || !geo.idx.length) throw new Error(`"${a.input}" has no triangles (a point cloud cannot become an IFC solid)`);
    geo = G.weld({ pos: geo.pos, idx: geo.idx, ...(geo.col ? { col: geo.col } : {}) }, 0, false).geo;
    const nt = geo.idx.length / 3, nv = geo.pos.length / 3;
    if (nt > 400000) throw new Error(`the mesh has ${nt} triangles; the limit here is 400000 — reduce it first: mesh.simplify input=${a.input} ratio=${(300000 / nt).toFixed(2)}`);
    let rgb = [0.75, 0.74, 0.72]; const cm = /^#?([0-9a-f]{6})$/i.exec(a.color || '');
    if (cm) rgb = [0, 2, 4].map((k) => parseInt(cm[1].slice(k, k + 2), 16) / 255); else if (a.color) throw new Error(`color must be #rrggbb (got "${a.color}")`);
    const meas = G.measure(geo), s = a.scale, volume = Math.abs(meas.volume) * s ** 3, area = meas.area * s ** 2, name = a.name || vfs.stemOf(a.input);
    // base model
    let baseBytes, storeyName = a.storey;
    if (a.into) baseBytes = vfs.read(a.into); else baseBytes = new TextEncoder().encode(buildIfc({ name, storeys: [{ name: a.storey || 'Level 0', height: 3 }] }).text);
    let m; try { m = openIfc(baseBytes); } catch (e) { throw new Error(`into="${a.into}": ${e.message}`); }
    if (m.schema === 'IFC2X3') throw new Error(`"${a.into}" is IFC2x3, which cannot hold tessellated shapes — omit into to get a new IFC4 file, or convert the model to IFC4 first`);
    const st = a.into ? (() => { const f = storeyFilter(m, storeyName ?? '0'); return m.storeys.find((x) => f.has(x.id)); })() : m.storeys[0];
    if (!st) throw new Error(`"${a.into}" has no storey to put the element in`);
    const sl = m.line(st.id), stPlacement = sl.args[5] instanceof Ref ? sl.args[5] : null, k = 1 / m.units.length.scale, S = m.step;
    const ohIx = S.byType.get('IFCOWNERHISTORY'), oh = ohIx?.length ? new Ref(S.ids[ohIx[0]]) : null;
    let ctxRef = null; m.each('IFCGEOMETRICREPRESENTATIONSUBCONTEXT', (id, args) => { if (!ctxRef && args[0] === 'Body') ctxRef = new Ref(id); });
    if (!ctxRef) { const c = S.byType.get('IFCGEOMETRICREPRESENTATIONCONTEXT'); if (!c?.length) throw new Error(`"${a.into}" has no geometric representation context to attach a shape to`); ctxRef = new Ref(S.ids[c[0]]); }
    const w = new StepWriter(S.maxId + 1), guid = guidMaker(), A = (t, ...args) => w.add(t, args), f = (x) => +(x * s * k).toFixed(7);
    const coords = new Array(nv); for (let i = 0; i < nv; i++) { const x = geo.pos[i * 3], y = geo.pos[i * 3 + 1], z = geo.pos[i * 3 + 2]; coords[i] = a.upAxis === 'z' ? [f(x), f(y), f(z)] : [f(x), f(-z), f(y)]; }
    const faces = new Array(nt); for (let i = 0; i < nt; i++) faces[i] = [int(geo.idx[i * 3] + 1), int(geo.idx[i * 3 + 1] + 1), int(geo.idx[i * 3 + 2] + 1)];
    const topo = G.topology(geo), closed = !!(topo.watertight ?? (topo.boundaryEdges === 0 && topo.nonManifoldEdges === 0));
    const list = A('IFCCARTESIANPOINTLIST3D', ...(m.schema.startsWith('IFC4X3') ? [coords, null] : [coords]));
    const fs = A('IFCTRIANGULATEDFACESET', list, null, closed, faces, null);
    if (!cm && geo.col) { let cr = 0, cg = 0, cb = 0; for (let i = 0; i < nv; i++) { cr += geo.col[i * 4]; cg += geo.col[i * 4 + 1]; cb += geo.col[i * 4 + 2]; } rgb = [cr / nv, cg / nv, cb / nv]; }
    A('IFCSTYLEDITEM', fs, [A('IFCSURFACESTYLE', null, en('BOTH'), [A('IFCSURFACESTYLESHADING', A('IFCCOLOURRGB', null, +rgb[0].toFixed(4), +rgb[1].toFixed(4), +rgb[2].toFixed(4)), 0)])], null);
    const pos = (a.position || [0, 0, 0]).map((v) => +(Number(v || 0) * k).toFixed(7)); while (pos.length < 3) pos.push(0);
    const pl = A('IFCLOCALPLACEMENT', stPlacement, A('IFCAXIS2PLACEMENT3D', A('IFCCARTESIANPOINT', pos), null, null));
    const shape = A('IFCPRODUCTDEFINITIONSHAPE', null, null, [A('IFCSHAPEREPRESENTATION', ctxRef, 'Body', 'Tessellation', [fs])]);
    const g = guid(), el = A(cls.toUpperCase(), g, oh, name, null, null, pl, shape, null, null);
    A('IFCRELCONTAINEDINSPATIALSTRUCTURE', guid(), oh, null, null, [el], new Ref(st.id));
    if (a.material) A('IFCRELASSOCIATESMATERIAL', guid(), oh, null, null, [el], A('IFCMATERIAL', a.material, null, null));
    const psetOf = (nm, props) => { const vals = Object.entries(props).filter(([, v]) => v !== null && v !== undefined && typeof v !== 'object').map(([kk, v]) => A('IFCPROPERTYSINGLEVALUE', kk, null, stepValue(v), null)); if (vals.length) A('IFCRELDEFINESBYPROPERTIES', guid(), oh, null, null, [el], A('IFCPROPERTYSET', guid(), oh, nm, null, vals)); };
    psetOf('Pset_Source', { File: vfs.stat(a.input).path, Triangles: nt, Closed: closed });
    for (const [nm, props] of Object.entries(a.properties || {})) if (props && typeof props === 'object') psetOf(nm, props);
    const US = m.units, q = [A('IFCQUANTITYAREA', 'GrossSurfaceArea', null, null, +(area / US.area.scale).toFixed(6), null)]; if (closed) q.push(A('IFCQUANTITYVOLUME', 'GrossVolume', null, null, +(volume / US.volume.scale).toFixed(6), null));
    A('IFCRELDEFINESBYPROPERTIES', guid(), oh, null, null, [el], A('IFCELEMENTQUANTITY', guid(), oh, 'BaseQuantities', null, null, q));
    const bytes = S.rewrite({ append: w.lines });
    const path = a.output ? vfs.out(a.output) : a.into ? vfs.out(undefined, a.into, 'add', 'ifc') : vfs.out(undefined, a.input, '', 'ifc');
    if (vfs.extOf(path) !== 'ifc') throw new Error(`the output must end in .ifc (got "${path}")`);
    const output = await vfs.write(path, bytes, { mime: IFC_MIME });
    return { output, schema: m.schema, element: { class: cls, name, guid: g, storey: st.name }, triangles: nt, vertices: nv, closed, volume: closed ? r(volume, 4) : null, surfaceArea: r(area, 4), note: closed ? undefined : 'the mesh is not a closed solid, so no volume was stored (mesh.repair can close it)' };
  },
});

// ════════════════════════════════════════════════════════════ plans ══
register({
  name: 'bim.plan',
  description: 'Draw a floor plan of a storey as SVG: the model is cut by a horizontal plane (1.2 m above the floor by default) and what the plane passes through is drawn the way an architect would — walls and columns filled solid, windows as light frames, doors with their leaf and swing arc, the slab outline underneath, stairs and furniture below the cut by their edges, each space labelled with its name and floor area, overall dimensions, a scale bar and a title. The SVG is in metres with a physical size for the chosen scale (1:100 by default), so it prints true to scale. storey picks the level by name or by index from the lowest; storey=all writes one drawing per storey. png=true also rasterises each drawing so it can be looked at directly. The result reports the extent of the plan, how many elements of each class were cut and the spaces with their areas (from the model\'s quantities when present, else measured from the drawing). Works on any IFC with geometry, not just models made here; a model without storeys gets one plan cut above its lowest point.',
  schema: {
    properties: {
      input: IN,
      storey: { type: 'string', default: '0', description: 'Storey name, index from the lowest (0, 1, …), or "all"' },
      cutHeight: { type: 'number', minimum: 0.05, maximum: 20, default: 1.2, description: 'Height of the cutting plane above the storey floor, metres' },
      scale: { type: 'number', minimum: 1, maximum: 5000, default: 100, description: 'Drawing scale 1:N — 50 for a detailed plan, 100 for a house, 200+ for large buildings' },
      labels: { type: 'boolean', default: true, description: 'Label spaces with name and area' },
      dimensions: { type: 'boolean', default: true, description: 'Draw overall width and depth' },
      north: { type: 'boolean', default: false, description: 'Draw a north arrow from the model\'s TrueNorth (up when the model declares none)' },
      theme: { type: 'string', enum: PLAN_THEMES, default: 'paper', description: 'paper = black on white; blueprint = white on blue' },
      png: { type: ['boolean', 'integer'], default: false, description: 'Also write a PNG of each drawing: true = 1600 px wide, or a width in pixels' },
      output: { type: 'string', description: 'VFS path of the SVG (default: <input>.plan.svg; with storey=all: <input>.plan-<n>.svg)' },
    },
    required: ['input'],
  },
  examples: ['bim.plan input=house.ifc', 'bim.plan input=house.ifc storey=all png=true', 'bim.plan input=Office.ifc storey="Floor 2" scale=200 theme=blueprint north=true output=level2.svg'],
  async run(a, ctx) {
    const m = load(a.input, ctx), g = await geometry(a.input, ctx);
    if (!g.elements.length) throw new Error('this IFC has no geometry to cut (bim.validate lists elements without shapes)');
    let levels = m.storeys.map((x) => ({ ...x }));
    if (!levels.length) { let lo = Infinity; for (const e of g.elements) for (let i = 1; i < e.geo.pos.length; i += 3) if (e.geo.pos[i] < lo) lo = e.geo.pos[i]; levels = [{ id: null, name: 'Plan', elevation: lo }]; }
    const all = String(a.storey).toLowerCase() === 'all';
    if (!all && m.storeys.length) { const f = storeyFilter(m, a.storey); levels = levels.filter((x) => f.has(x.id)); }
    // spaces: tessellated separately (the default stream leaves them out)
    const spaceIds = m.products('IFCSPACE'), spaces = [];
    if (spaceIds.length) { ctx.progress(0.7, 'spaces'); const sg = await ifcToGeo(vfs.read(a.input), { model: m, only: spaceIds }); for (const e of sg.elements) { const info = m.element(e.id), q = info.quantities ? Object.values(info.quantities).reduce((o, set) => ({ ...set, ...o }), {}) : {}; spaces.push({ id: e.id, storeyId: info.storeyId, name: info.name, longName: info.longName, area: q.NetFloorArea ?? q.GrossFloorArea ?? undefined, geo: e.geo }); } }
    let northDir = null; if (a.north) { northDir = [0, 1]; m.each('IFCGEOMETRICREPRESENTATIONCONTEXT', (id, args) => { if (args[5] instanceof Ref) { const d = m.line(args[5].id); if (d && Array.isArray(d.args[0]) && d.args[0].length >= 2) northDir = [d.args[0][0], d.args[0][1]]; } }); }
    const outputs = [], plans = [], stem = a.output ? a.output.replace(/\.svg$/i, '') : `${vfs.stemOf(a.input)}.plan`, multi = levels.length > 1;
    for (const [i, L] of levels.entries()) {
      ctx.progress(0.75 + 0.25 * i / levels.length, L.name);
      const title = `${L.name}${L.elevation !== null && m.storeys.length ? ` · ${L.elevation >= 0 ? '+' : ''}${L.elevation.toFixed(2)} m` : ''} · 1:${a.scale}`;
      const here = spaces.filter((s) => L.id === null || s.storeyId === L.id || s.storeyId === undefined);
      const res = planSvg({ elements: g.elements, spaces: here, floor: L.elevation ?? 0, cutHeight: a.cutHeight, scale: a.scale, title, theme: a.theme, labels: a.labels, dimensions: a.dimensions, north: northDir });
      if (!res) { plans.push({ storey: L.name, note: `nothing is cut ${a.cutHeight} m above this level` }); continue; }
      const path = multi ? `${stem}-${i}.svg` : (a.output || `${stem}.svg`), out = await vfs.write(path, res.svg, { mime: 'image/svg+xml' }); outputs.push(out);
      let png;
      if (a.png) {
        const W = a.png === true ? 1600 : Math.max(200, Math.min(8000, a.png)), H = Math.max(1, Math.round(W * res.heightMm / res.widthMm)), c = canvasOf(W, H), blob = new Blob([res.svg], { type: 'image/svg+xml' });
        let bmp; try { bmp = await createImageBitmap(blob, { resizeWidth: W, resizeHeight: H }); } catch { bmp = await new Promise((ok, no) => { const im = new Image(), u = URL.createObjectURL(blob); im.onload = () => { URL.revokeObjectURL(u); ok(im); }; im.onerror = () => { URL.revokeObjectURL(u); no(new Error('this browser could not rasterise the SVG; use the .svg')); }; im.src = u; }); }
        c.getContext('2d').drawImage(bmp, 0, 0, W, H); bmp.close?.(); png = await saveCanvas(c, path.replace(/\.svg$/i, '.png')); outputs.push(png);
      }
      plans.push({ storey: L.name, elevation: r(L.elevation), svg: out.path, png: png?.path, paper: `${res.widthMm} × ${res.heightMm} mm at 1:${a.scale}`, extent: res.extent, cut: res.cut, spaces: res.spaces.length ? res.spaces : undefined });
    }
    if (!outputs.length) throw new Error(`the cutting plane ${a.cutHeight} m above ${levels.map((l) => `"${l.name}"`).join(', ')} touches nothing — try another storey or cutHeight`);
    return multi ? { outputs, plans } : { output: outputs[0], outputs: outputs.length > 1 ? outputs : undefined, ...plans[0], svg: undefined, png: plans[0].png };
  },
});
