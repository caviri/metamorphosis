// μεταμόρφωσις :: bim/ifc — what an IFC file means: classes and their subtypes, the spatial tree
// (project › site › building › storey), which storey an element belongs to, its type, material, property sets and
// quantities, and the units everything is measured in. Reads IFC2x3, IFC4 and IFC4x3 through bim/step.js.
import { StepFile, Ref, Enum, Typed } from './step.js';

// class → parent, for the product part of the schema (IFC2x3 ∪ IFC4 ∪ IFC4x3). "A>B C" = B and C derive from A.
const TREE = `IfcProduct>IfcElement IfcSpatialElement IfcAnnotation IfcGrid IfcPort IfcProxy IfcStructuralActivity IfcStructuralItem IfcPositioningElement IfcLinearElement
IfcPositioningElement>IfcLinearPositioningElement IfcReferent
IfcLinearPositioningElement>IfcAlignment
IfcSpatialElement>IfcSpatialStructureElement IfcExternalSpatialStructureElement IfcSpatialZone
IfcExternalSpatialStructureElement>IfcExternalSpatialElement
IfcSpatialStructureElement>IfcSite IfcBuilding IfcBuildingStorey IfcSpace IfcFacility IfcFacilityPart
IfcFacility>IfcBridge IfcRoad IfcRailway IfcMarineFacility
IfcFacilityPart>IfcBridgePart IfcRoadPart IfcRailwayPart IfcMarinePart IfcFacilityPartCommon
IfcElement>IfcBuildingElement IfcBuiltElement IfcCivilElement IfcDistributionElement IfcElementAssembly IfcElementComponent IfcFeatureElement IfcFurnishingElement IfcGeographicElement IfcGeotechnicalElement IfcTransportationDevice IfcTransportElement IfcVirtualElement IfcEquipmentElement IfcElectricalElement
IfcTransportationDevice>IfcVehicle
IfcBuildingElement>IfcBeam IfcBuildingElementProxy IfcChimney IfcColumn IfcCovering IfcCurtainWall IfcDoor IfcFooting IfcMember IfcPile IfcPlate IfcRailing IfcRamp IfcRampFlight IfcRoof IfcShadingDevice IfcSlab IfcStair IfcStairFlight IfcWall IfcWindow IfcBuildingElementComponent IfcBearing IfcDeepFoundation IfcCourse IfcPavement IfcKerb IfcTrackElement IfcRail IfcEarthworksElement IfcNavigationElement IfcMooringDevice
IfcDeepFoundation>IfcCaisson
IfcEarthworksElement>IfcEarthworksFill IfcReinforcedSoil
IfcWall>IfcWallStandardCase IfcWallElementedCase
IfcBeam>IfcBeamStandardCase
IfcColumn>IfcColumnStandardCase
IfcDoor>IfcDoorStandardCase
IfcWindow>IfcWindowStandardCase
IfcSlab>IfcSlabStandardCase IfcSlabElementedCase
IfcMember>IfcMemberStandardCase
IfcPlate>IfcPlateStandardCase
IfcFeatureElement>IfcFeatureElementSubtraction IfcFeatureElementAddition IfcSurfaceFeature
IfcFeatureElementSubtraction>IfcOpeningElement IfcVoidingFeature IfcEarthworksCut
IfcOpeningElement>IfcOpeningStandardCase
IfcFeatureElementAddition>IfcProjectionElement
IfcFurnishingElement>IfcFurniture IfcSystemFurnitureElement
IfcElementComponent>IfcBuildingElementPart IfcDiscreteAccessory IfcFastener IfcMechanicalFastener IfcReinforcingElement IfcVibrationIsolator IfcImpactProtectionDevice IfcSign
IfcBuildingElementComponent>IfcBuildingElementPart IfcReinforcingElement
IfcReinforcingElement>IfcReinforcingBar IfcReinforcingMesh IfcTendon IfcTendonAnchor IfcTendonConduit
IfcDistributionElement>IfcDistributionFlowElement IfcDistributionControlElement
IfcDistributionFlowElement>IfcFlowSegment IfcFlowFitting IfcFlowTerminal IfcFlowController IfcFlowMovingDevice IfcFlowStorageDevice IfcFlowTreatmentDevice IfcEnergyConversionDevice IfcDistributionChamberElement
IfcFlowSegment>IfcPipeSegment IfcDuctSegment IfcCableSegment IfcCableCarrierSegment IfcConveyorSegment
IfcFlowFitting>IfcPipeFitting IfcDuctFitting IfcCableFitting IfcCableCarrierFitting IfcJunctionBox
IfcFlowTerminal>IfcAirTerminal IfcSanitaryTerminal IfcLightFixture IfcOutlet IfcElectricAppliance IfcFireSuppressionTerminal IfcLamp IfcSpaceHeater IfcWasteTerminal IfcStackTerminal IfcAudioVisualAppliance IfcCommunicationsAppliance IfcMedicalDevice IfcLiquidTerminal IfcMobileTelecommunicationsAppliance
IfcFlowController>IfcValve IfcDamper IfcSwitchingDevice IfcProtectiveDevice IfcFlowMeter IfcAirTerminalBox IfcElectricDistributionBoard IfcElectricTimeControl IfcDistributionBoard
IfcFlowMovingDevice>IfcPump IfcFan IfcCompressor
IfcFlowStorageDevice>IfcTank IfcElectricFlowStorageDevice
IfcFlowTreatmentDevice>IfcFilter IfcDuctSilencer IfcInterceptor IfcElectricFlowTreatmentDevice
IfcEnergyConversionDevice>IfcBoiler IfcChiller IfcCoil IfcHeatExchanger IfcUnitaryEquipment IfcTransformer IfcElectricGenerator IfcElectricMotor IfcAirToAirHeatRecovery IfcCondenser IfcCooledBeam IfcCoolingTower IfcEvaporator IfcHumidifier IfcBurner IfcSolarDevice IfcTubeBundle IfcEngine IfcMotorConnection IfcEvaporativeCooler
IfcDistributionControlElement>IfcSensor IfcActuator IfcAlarm IfcController IfcUnitaryControlElement IfcFlowInstrument IfcProtectiveDeviceTrippingUnit
IfcPort>IfcDistributionPort
IfcStructuralItem>IfcStructuralMember IfcStructuralConnection
IfcStructuralMember>IfcStructuralCurveMember IfcStructuralSurfaceMember
IfcStructuralConnection>IfcStructuralPointConnection IfcStructuralCurveConnection IfcStructuralSurfaceConnection`;
export const PARENT = new Map(), CANON = new Map([['IFCPRODUCT', 'IfcProduct']]);
for (const line of TREE.split('\n')) { const [p, kids] = line.split('>'); CANON.set(p.toUpperCase(), p); for (const k of kids.split(' ')) { CANON.set(k.toUpperCase(), k); if (!PARENT.has(k.toUpperCase())) PARENT.set(k.toUpperCase(), p.toUpperCase()); } }
/** IFCWALLSTANDARDCASE → IfcWallStandardCase (best effort for classes not in the table) */
export const className = (T) => CANON.get(T) || (T.endsWith('TYPE') && CANON.has(T.slice(0, -4)) ? `${CANON.get(T.slice(0, -4))}Type` : T.startsWith('IFC') ? `Ifc${T[3] || ''}${T.slice(4).toLowerCase()}` : T);
export function isA(T, ancestor) { ancestor = ancestor.toUpperCase(); if (ancestor === 'IFCBUILTELEMENT') ancestor = 'IFCBUILDINGELEMENT'; for (let t = T, k = 0; t && k < 16; k++) { if (t === ancestor || (t === 'IFCBUILTELEMENT' && ancestor === 'IFCBUILDINGELEMENT')) return true; t = PARENT.get(t); } return false; }
const SPATIAL = new Set(['IFCSITE', 'IFCBUILDING', 'IFCBUILDINGSTOREY', 'IFCSPACE', 'IFCPROJECT']);

const SI_PREFIX = { EXA: 1e18, PETA: 1e15, TERA: 1e12, GIGA: 1e9, MEGA: 1e6, KILO: 1e3, HECTO: 1e2, DECA: 10, DECI: 0.1, CENTI: 0.01, MILLI: 1e-3, MICRO: 1e-6, NANO: 1e-9, PICO: 1e-12 };
const UNIT_SYMBOL = { METRE: 'm', SQUARE_METRE: 'm²', CUBIC_METRE: 'm³', RADIAN: 'rad', GRAM: 'g', SECOND: 's', DEGREE_CELSIUS: '°C', KELVIN: 'K', WATT: 'W', NEWTON: 'N', PASCAL: 'Pa', JOULE: 'J', VOLT: 'V', AMPERE: 'A', LUX: 'lx', LUMEN: 'lm', HERTZ: 'Hz' };
const PREFIX_SYMBOL = { MILLI: 'm', CENTI: 'c', DECI: 'd', KILO: 'k', MEGA: 'M', MICRO: 'µ' };

const str = (v) => (typeof v === 'string' ? v : v instanceof Typed && typeof v.value === 'string' ? v.value : null);
const num = (v) => (typeof v === 'number' ? v : v instanceof Typed && typeof v.value === 'number' ? v.value : null);
const idOf = (v) => (v instanceof Ref ? v.id : null);
const ids = (v) => (Array.isArray(v) ? v.filter((x) => x instanceof Ref).map((x) => x.id) : v instanceof Ref ? [v.id] : []);
/** STEP value → plain JSON-able value */
export function plain(v) {
  if (v === null || v === undefined) return null;
  if (v instanceof Typed) return plain(v.value);
  if (v instanceof Enum) return v.v === 'T' ? true : v.v === 'F' ? false : v.v === 'U' ? null : v.v;
  if (v instanceof Ref) return `#${v.id}`;
  if (Array.isArray(v)) return v.map(plain);
  if (typeof v === 'object') return null;
  return v;
}

export class IfcModel {
  constructor(bytes, onProgress) {
    this.step = new StepFile(bytes, onProgress);
    this.schema = this.step.schema || 'UNKNOWN';
    this._cache = new Map();
  }
  /** parsed line, lightly cached */
  line(id) { let l = this._cache.get(id); if (l !== undefined) return l; l = this.step.get(id); if (this._cache.size > 200000) this._cache.clear(); this._cache.set(id, l); return l; }
  type(id) { return this.step.typeOf(id); }
  each(TYPE, fn) { const a = this.step.byType.get(TYPE); if (a) for (const i of a) fn(this.step.ids[i], this.step.argsAt(i), i); }
  count(TYPE) { return this.step.byType.get(TYPE)?.length || 0; }

  /** which TYPE names in this file are products (things with a placement and maybe a shape) */
  get productTypes() {
    if (this._pt) return this._pt;
    const out = new Set(), s = this.step;
    for (const [T, arr] of s.byType) {
      if (PARENT.has(T) || T === 'IFCPROJECT') { if (T !== 'IFCPROJECT') out.add(T); continue; }
      if (!T.startsWith('IFC') || T.startsWith('IFCREL') || /TYPE$|STYLE$|PROPERTYSET$|QUANTITY$/.test(T)) continue;
      const a = s.argsAt(arr[0]);
      if (a.length >= 7 && typeof a[0] === 'string' && a[0].length === 22 && (a[5] === null || a[5] instanceof Ref) && (a[6] === null || a[6] instanceof Ref) && (a[5] || a[6])) {
        const pt = a[5] ? s.typeOf(a[5].id) : null, rt = a[6] ? s.typeOf(a[6].id) : null;
        if ((pt && /PLACEMENT$/.test(pt)) || rt === 'IFCPRODUCTDEFINITIONSHAPE') out.add(T);
      }
    }
    return (this._pt = out);
  }

  /** relationships, resolved once */
  get rel() {
    if (this._rel) return this._rel;
    const R = { parent: new Map(), children: new Map(), container: new Map(), contains: new Map(), defs: new Map(), typeOf: new Map(), material: new Map(), voids: new Map(), openings: new Map(), fills: new Map(), filledBy: new Map(), typed: new Map() };
    const push = (m, k, v) => { const a = m.get(k); if (a) a.push(v); else m.set(k, [v]); };
    for (const T of ['IFCRELAGGREGATES', 'IFCRELNESTS', 'IFCRELDECOMPOSES']) this.each(T, (id, a) => { const p = idOf(a[4]); if (p === null) return; for (const c of ids(a[5])) { if (!R.parent.has(c)) R.parent.set(c, p); push(R.children, p, c); } });
    this.each('IFCRELCONTAINEDINSPATIALSTRUCTURE', (id, a) => { const st = idOf(a[5]); if (st === null) return; for (const e of ids(a[4])) { if (!R.container.has(e)) R.container.set(e, st); push(R.contains, st, e); } });
    this.each('IFCRELDEFINESBYPROPERTIES', (id, a) => { const targets = ids(a[4]); for (const d of ids(a[5])) for (const o of targets) push(R.defs, o, d); });
    this.each('IFCRELDEFINESBYTYPE', (id, a) => { const t = idOf(a[5]); if (t === null) return; for (const o of ids(a[4])) { R.typeOf.set(o, t); push(R.typed, t, o); } });
    this.each('IFCRELASSOCIATESMATERIAL', (id, a) => { const m = idOf(a[5]); if (m === null) return; for (const o of ids(a[4])) R.material.set(o, m); });
    this.each('IFCRELVOIDSELEMENT', (id, a) => { const host = idOf(a[4]), op = idOf(a[5]); if (host === null || op === null) return; R.voids.set(op, host); push(R.openings, host, op); });
    this.each('IFCRELFILLSELEMENT', (id, a) => { const op = idOf(a[4]), el = idOf(a[5]); if (op === null || el === null) return; R.fills.set(el, op); R.filledBy.set(op, el); });
    return (this._rel = R);
  }

  /** units of the project: scale factors to SI and symbols */
  get units() {
    if (this._units) return this._units;
    const u = { length: { scale: 1, symbol: 'm', declared: false }, area: { scale: 1, symbol: 'm²', declared: false }, volume: { scale: 1, symbol: 'm³', declared: false }, angle: { scale: 1, symbol: 'rad', declared: false }, list: [] };
    const unitOf = (id, depth = 0) => {
      const l = this.line(id); if (!l || depth > 4) return null;
      if (l.type === 'IFCSIUNIT') { const kind = l.args[1]?.v, prefix = l.args[2]?.v || null, name = l.args[3]?.v; const p = prefix ? SI_PREFIX[prefix] || 1 : 1, pow = /^SQUARE_/.test(name) ? 2 : /^CUBIC_/.test(name) ? 3 : 1; return { kind, scale: p ** pow, symbol: `${PREFIX_SYMBOL[prefix] || (prefix ? prefix.toLowerCase() : '')}${UNIT_SYMBOL[name] || name?.toLowerCase()}`, name: `${prefix ? prefix.toLowerCase() : ''}${(name || '').toLowerCase().replace(/_/g, ' ')}` }; }
      if (l.type === 'IFCCONVERSIONBASEDUNIT' || l.type === 'IFCCONVERSIONBASEDUNITWITHOFFSET') { const kind = l.args[1]?.v, name = str(l.args[2]) || '', mw = l.args[3] instanceof Ref ? this.line(l.args[3].id) : null; let scale = 1; if (mw) { const f = num(mw.args[0]) ?? 1, base = mw.args[1] instanceof Ref ? unitOf(mw.args[1].id, depth + 1) : null; scale = f * (base?.scale ?? 1); } return { kind, scale, symbol: { DEGREE: '°', FOOT: 'ft', INCH: 'in', 'SQUARE FOOT': 'ft²', 'CUBIC FOOT': 'ft³' }[name.toUpperCase()] || name.toLowerCase(), name: name.toLowerCase() }; }
      return null;
    };
    const proj = this.step.byType.get('IFCPROJECT'); let ua = null;
    if (proj?.length) { const a = this.step.argsAt(proj[0]); ua = idOf(a[8]); }
    if (ua === null) { const any = this.step.byType.get('IFCUNITASSIGNMENT'); if (any?.length) ua = this.step.ids[any[0]]; }
    const l = ua !== null ? this.line(ua) : null;
    if (l) for (const id of ids(l.args[0])) { const x = unitOf(id); if (!x) continue; u.list.push({ type: x.kind, unit: x.name }); const k = { LENGTHUNIT: 'length', AREAUNIT: 'area', VOLUMEUNIT: 'volume', PLANEANGLEUNIT: 'angle' }[x.kind]; if (k) u[k] = { scale: x.scale, symbol: x.symbol, declared: true }; }
    if (!u.area.declared) u.area = { scale: u.length.scale ** 2, symbol: `${u.length.symbol}²`, declared: false };
    if (!u.volume.declared) u.volume = { scale: u.length.scale ** 3, symbol: `${u.length.symbol}³`, declared: false };
    return (this._units = u);
  }

  /** project › site › building › storey, as a tree of {id, class, name, longName, elevation, children, elements} */
  get spatial() {
    if (this._sp) return this._sp;
    const R = this.rel, s = this.step, node = (id, depth) => {
      const l = this.line(id); if (!l) return null;
      const n = { id, class: className(l.type), guid: str(l.args[0]), name: str(l.args[2]) };
      if (l.type !== 'IFCPROJECT') { const ln = str(l.args[7]); if (ln) n.longName = ln; } else { const ln = str(l.args[5]); if (ln) n.longName = ln; }
      if (l.type === 'IFCBUILDINGSTOREY') { const e = num(l.args[9]); n.elevation = e === null ? null : e * this.units.length.scale; }
      n.elements = (R.contains.get(id) || []).length;
      if (depth < 12) n.children = (R.children.get(id) || []).filter((c) => { const t = s.typeOf(c); return t && (SPATIAL.has(t) || isA(t, 'IFCSPATIALELEMENT')); }).map((c) => node(c, depth + 1)).filter(Boolean);
      return n;
    };
    const proj = s.byType.get('IFCPROJECT');
    const roots = proj?.length ? [...proj].map((i) => node(s.ids[i], 0)) : [];
    return (this._sp = roots);
  }
  /** storeys in file order of elevation: [{id, name, elevation, guid}] */
  get storeys() {
    if (this._st) return this._st;
    const out = []; this.each('IFCBUILDINGSTOREY', (id, a) => { const e = num(a[9]); out.push({ id, guid: str(a[0]), name: str(a[2]) || str(a[7]) || `#${id}`, longName: str(a[7]) || undefined, elevation: e === null ? null : e * this.units.length.scale }); });
    out.sort((x, y) => (x.elevation ?? 0) - (y.elevation ?? 0));
    return (this._st = out);
  }
  /** the storey (id) an element sits in, following containment, aggregation, voids and fills */
  storeyOf(id) {
    const R = this.rel; let cur = id;
    for (let k = 0; k < 24 && cur !== undefined && cur !== null; k++) {
      const t = this.type(cur); if (t === 'IFCBUILDINGSTOREY') return cur; if (t === 'IFCBUILDING' || t === 'IFCSITE' || t === 'IFCPROJECT') return null;
      cur = R.container.get(cur) ?? R.parent.get(cur) ?? R.voids.get(cur) ?? (R.fills.has(cur) ? R.fills.get(cur) : undefined);
    }
    return null;
  }
  /** ids of every product instance, optionally of one class (with subtypes) */
  products(cls, subtypes = true) {
    const out = [], want = cls ? cls.toUpperCase() : null;
    for (const T of this.productTypes) { if (want && !(T === want || (subtypes && isA(T, want)))) continue; const a = this.step.byType.get(T); if (a) for (const i of a) out.push(this.step.ids[i]); }
    return out;
  }

  materialName(mid, depth = 0) {
    const l = this.line(mid); if (!l || depth > 5) return null;
    const names = (list) => [...new Set(ids(list).map((x) => this.materialName(x, depth + 1)).filter(Boolean))].join(' + ') || null;
    switch (l.type) {
      case 'IFCMATERIAL': return str(l.args[0]);
      case 'IFCMATERIALLAYERSETUSAGE': case 'IFCMATERIALPROFILESETUSAGE': case 'IFCMATERIALPROFILESETUSAGETAPERING': return l.args[0] instanceof Ref ? this.materialName(l.args[0].id, depth + 1) : null;
      case 'IFCMATERIALLAYERSET': return names(l.args[0]) || str(l.args[1]);
      case 'IFCMATERIALLAYER': case 'IFCMATERIALLAYERWITHOFFSETS': return l.args[0] instanceof Ref ? this.materialName(l.args[0].id, depth + 1) : null;
      case 'IFCMATERIALLIST': return names(l.args[0]);
      case 'IFCMATERIALCONSTITUENTSET': return names(l.args[2]) || str(l.args[0]);
      case 'IFCMATERIALCONSTITUENT': case 'IFCMATERIALPROFILE': case 'IFCMATERIALPROFILEWITHOFFSETS': return l.args[2] instanceof Ref ? this.materialName(l.args[2].id, depth + 1) : str(l.args[0]);
      case 'IFCMATERIALPROFILESET': return names(l.args[2]) || str(l.args[0]);
      default: return null;
    }
  }
  /** layer build-up of a material association, if it is layered: [{material, thickness (m)}] */
  materialLayers(mid) {
    let l = this.line(mid); if (!l) return null;
    if (l.type === 'IFCMATERIALLAYERSETUSAGE' && l.args[0] instanceof Ref) l = this.line(l.args[0].id);
    if (!l || l.type !== 'IFCMATERIALLAYERSET') return null;
    return ids(l.args[0]).map((x) => { const y = this.line(x); return y ? { material: y.args[0] instanceof Ref ? this.materialName(y.args[0].id) : null, thickness: (num(y.args[1]) ?? 0) * this.units.length.scale } : null; }).filter(Boolean);
  }

  /** one property definition (IfcPropertySet / IfcElementQuantity) → {name, kind, values} */
  pdef(id) {
    const l = this.line(id); if (!l) return null;
    const U = this.units;
    if (l.type === 'IFCPROPERTYSET') {
      const values = {};
      const read = (pid, into) => {
        const p = this.line(pid); if (!p) return; const name = str(p.args[0]) || `#${pid}`;
        if (p.type === 'IFCPROPERTYSINGLEVALUE') into[name] = plain(p.args[2]);
        else if (p.type === 'IFCPROPERTYENUMERATEDVALUE' || p.type === 'IFCPROPERTYLISTVALUE') into[name] = plain(p.args[2]);
        else if (p.type === 'IFCPROPERTYBOUNDEDVALUE') into[name] = { upper: plain(p.args[2]), lower: plain(p.args[3]) };
        else if (p.type === 'IFCCOMPLEXPROPERTY') { const sub = {}; for (const c of ids(p.args[3])) read(c, sub); into[name] = sub; }
        else if (p.type === 'IFCPROPERTYREFERENCEVALUE') into[name] = plain(p.args[3]);
        else into[name] = null;
      };
      for (const pid of ids(l.args[4])) read(pid, values);
      return { id, name: str(l.args[2]) || `#${id}`, kind: 'properties', values };
    }
    if (l.type === 'IFCELEMENTQUANTITY') {
      const values = {}, kinds = {};
      for (const qid of ids(l.args[5])) {
        const q = this.line(qid); if (!q) continue; const name = str(q.args[0]) || `#${qid}`, v = num(q.args[3]); if (v === null) continue;
        const k = { IFCQUANTITYLENGTH: 'length', IFCQUANTITYAREA: 'area', IFCQUANTITYVOLUME: 'volume', IFCQUANTITYCOUNT: 'count', IFCQUANTITYWEIGHT: 'weight', IFCQUANTITYTIME: 'time' }[q.type]; if (!k) continue;
        values[name] = k === 'length' ? v * U.length.scale : k === 'area' ? v * U.area.scale : k === 'volume' ? v * U.volume.scale : v; kinds[name] = k;
      }
      return { id, name: str(l.args[2]) || `#${id}`, kind: 'quantities', values, kinds };
    }
    return null;
  }

  /** everything known about one product */
  element(id, { psets = true } = {}) {
    const l = this.line(id); if (!l) return null;
    const a = l.args, R = this.rel, T = l.type;
    const e = { id, class: className(T), guid: str(a[0]), name: str(a[2]) };
    const d = str(a[3]); if (d) e.description = d;
    const ot = str(a[4]); if (ot) e.objectType = ot;
    if (isA(T, 'IFCELEMENT') || !PARENT.has(T)) { const tag = str(a[7]); if (tag) e.tag = tag; }
    else if (isA(T, 'IFCSPATIALELEMENT')) { const ln = str(a[7]); if (ln) e.longName = ln; }
    for (let k = 8; k < a.length; k++) if (a[k] instanceof Enum && !['T', 'F', 'U', 'ELEMENT', 'COMPLEX', 'PARTIAL'].includes(a[k].v)) { e.predefinedType = a[k].v; break; }
    const st = this.storeyOf(id); if (st !== null) { const s = this.storeys.find((x) => x.id === st); e.storey = s?.name ?? `#${st}`; e.storeyId = st; }
    const ty = R.typeOf.get(id); if (ty !== undefined) { const t = this.line(ty); if (t) { e.type = str(t.args[2]) || `#${ty}`; e.typeClass = className(t.type); } }
    let mat = R.material.get(id); if (mat === undefined && ty !== undefined) mat = R.material.get(ty);
    if (mat !== undefined) { const m = this.materialName(mat); if (m) e.material = m; const L = this.materialLayers(mat); if (L && L.length > 1) e.layers = L; }
    if (R.voids.has(id)) e.host = R.voids.get(id);
    if (R.fills.has(id)) { e.opening = R.fills.get(id); const h = R.voids.get(e.opening); if (h !== undefined) e.host = h; }
    e.hasGeometry = a[6] instanceof Ref;
    if (psets) {
      const P = {}, Q = {}, add = (pid, inherited) => { const p = this.pdef(pid); if (!p) return; const into = p.kind === 'quantities' ? Q : P; into[p.name] = inherited ? { ...p.values, ...(into[p.name] || {}) } : { ...(into[p.name] || {}), ...p.values }; }; // the element's own values win over its type's
      for (const pid of R.defs.get(id) || []) add(pid, false);
      if (ty !== undefined) { const t = this.line(ty); for (const pid of ids(t?.args[5])) add(pid, true); for (const pid of R.defs.get(ty) || []) add(pid, true); }
      if (Object.keys(P).length) e.psets = P; if (Object.keys(Q).length) e.quantities = Q;
    }
    return e;
  }
}

export function openIfc(bytes, onProgress) { return new IfcModel(bytes, onProgress); }

// ───────────────────────────────────────────────────────── GlobalId ──
const B64 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_$';
/** 16 bytes → the 22-character IFC GlobalId */
export function guidFromBytes(u) {
  let out = B64[u[0] >> 6] + B64[u[0] & 63];
  for (let i = 1; i < 16; i += 3) { const n = (u[i] << 16) | (u[i + 1] << 8) | u[i + 2]; out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + B64[n & 63]; }
  return out;
}
/** a GlobalId generator: random (crypto), or reproducible when seeded */
export function guidMaker(seed) {
  let s = (seed ?? 0) >>> 0; const seeded = seed !== undefined && seed !== null;
  const rnd = () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return () => { const u = new Uint8Array(16); if (seeded) for (let i = 0; i < 16; i++) u[i] = Math.floor(rnd() * 256); else crypto.getRandomValues(u); u[6] = (u[6] & 0x0f) | 0x40; u[8] = (u[8] & 0x3f) | 0x80; return guidFromBytes(u); };
}
export const isGuid = (g) => typeof g === 'string' && g.length === 22 && /^[0-3][0-9A-Za-z_$]{21}$/.test(g);
