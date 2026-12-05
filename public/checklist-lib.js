// Lógica compartida (navegador + servidor) de los check list del técnico.
// El servidor la usa para VALIDAR (no se puede finalizar un trabajo con el check obligatorio
// incompleto, ni llamando la API directo); el celular la usa para mostrar la lista correcta.
//
// Mantención ≥ 10.000 km: la lista es la MISMA pauta del cotizador (valorización por modelo):
//   solo lo que se realiza en esa mantención (filtros, lubricantes, líquidos...). El técnico marca "Realizado".
// Primer servicio (5.000 km): solo inspección, con la pauta TCL (semáforo ✔ ▲ ✖).
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.ChecklistLib = factory();
})(typeof self !== "undefined" ? self : this, function () {
  const KMS = [5, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120, 130, 140, 150, 160, 170, 180, 190, 200];
  const ESTADOS = ["ok", "atencion", "urgente", "na"];
  const FRENOS_RE = /^(Pedal del freno|Pastillas|Patines|Liquido de Frenos|Tuber[ií]as, flexibles de l[ií]nea de freno)/i;
  const CORE_RE = /^(Aceite Motor|Pedal del freno|Pastillas|Patines|Liquido de Frenos|Neum|Funcionamiento de luces|Suspensi|Bater|Liquido de limpia|Filtro de Aire|Direcci|Reaprete de pernos, tuercas|Linea de escape|Tuber[ií]as|Guardapolvo|Refrigerante de Motor)/i;
  // Check de frenos / neumáticos / torque / batería ("Nuevo Formato"). Documento aparte, sin semáforo.
  // tipos: ref (referencia de fábrica del modelo), mm (medido; se compara con el mínimo), km (opcional), brm (B/R/M), sino, nm (torque)
  const FRENOS_GRUPOS = [
    { titulo: "Referencia de fábrica", campos: [ { id: "ref", label: "Modelo / versión (define los mínimos)", tipo: "ref" } ] },
    { titulo: "Medición de pastillas / balatas", img: "/images/frenos-pastillas.png", campos: [
      { id: "pas_del", label: "Eje delantero · valor mínimo medido", tipo: "mm", lim: "pasDel" },
      { id: "pas_tras", label: "Eje trasero · valor mínimo medido", tipo: "mm", lim: "tras1" },
      { id: "prox_pas", label: "Próxima inspección (km) (*)", tipo: "km", opcional: true } ] },
    { titulo: "Medición de discos / tambores", img: "/images/frenos-discos.png", campos: [
      { id: "dis_del", label: "Eje delantero · valor mínimo medido", tipo: "mm", lim: "disDel" },
      { id: "dis_tras", label: "Eje trasero · valor mínimo medido", tipo: "mm", lim: "tras2" },
      { id: "prox_dis", label: "Próxima inspección (km) (*)", tipo: "km", opcional: true } ] },
    { titulo: "Batería y sistema de carga", campos: [
      { id: "bateria", label: "Estado de batería", tipo: "brm" }, { id: "carga", label: "Estado sistema de carga (alternador)", tipo: "brm" } ] }
  ].concat([["fl", "Delantera izquierda"], ["fr", "Delantera derecha"], ["rl", "Trasera izquierda"], ["rr", "Trasera derecha"]].map(([k, n]) => ({
    titulo: "Rueda " + n.toLowerCase(), campos: [
      { id: "neu_" + k, label: "Profundidad neumático (mm)", tipo: "mm" },
      { id: "gri_" + k, label: "Grietas", tipo: "sino" },
      { id: "cor_" + k, label: "Cortes", tipo: "sino" },
      { id: "glo_" + k, label: "Globo", tipo: "sino" },
      { id: "dan_" + k, label: "Daño en pernos y tuercas", tipo: "sino" },
      { id: "tin_" + k, label: "Torque inicial (Nm)", tipo: "nm" },
      { id: "tfi_" + k, label: "Torque final (Nm)", tipo: "nm" } ] })));
  const FRENOS_TODOS = [].concat(...FRENOS_GRUPOS.map(g => g.campos));
  const FRENOS_CAMPOS = FRENOS_TODOS.filter(c => !c.opcional);
  const FRENOS_IDS = FRENOS_TODOS.map(c => c.id);
  const BRM = { B: "Bueno", R: "Regular", M: "Malo" };
  const fmtN = x => (x == null ? "" : String(x).replace(".", ","));
  function buscarRef(refs, id) { return (refs || []).find(r => r.id === id) || null; }
  // Límite de fábrica de un campo medido: { valor, max } o null
  function frenosLimite(ref, campo) {
    if (!ref || !campo.lim) return null;
    const l = ref[campo.lim]; if (!l || l.lim == null) return null;
    return { valor: l.lim, max: campo.lim === "tras2" && !!ref.tambor };
  }
  // "" si está bien o no hay referencia; texto de alerta si el valor medido incumple el límite
  function frenosAlerta(ref, campo, v) {
    const lim = frenosLimite(ref, campo), x = parseFloat(String(v).replace(",", "."));
    if (!lim || isNaN(x)) return "";
    if (lim.max) return x > lim.valor ? "Sobre el máximo (" + fmtN(lim.valor) + " mm): reemplazar" : "";
    return x < lim.valor ? "Bajo el mínimo (" + fmtN(lim.valor) + " mm): reemplazar" : "";
  }
  function frenosLimiteTexto(ref, campo) { const l = frenosLimite(ref, campo); return l ? (l.max ? "Máximo " : "Mínimo ") + fmtN(l.valor) + " mm" : ""; }
  function frenosValorTexto(c, v, ref) {
    v = v || {}; const x = v[c.id];
    if (!x) return "";
    if (c.tipo === "brm") return BRM[x] || x;
    if (c.tipo === "sino") return x === "si" ? "Sí" : "No";
    if (c.tipo === "nm") return fmtN(x) + " Nm";
    if (c.tipo === "km") return Number(x).toLocaleString("es-CL") + " km";
    if (c.tipo === "ref") return (ref && ref.etiqueta) || (x === "ninguna" ? "Sin referencia" : x);
    return fmtN(x) + " mm";
  }
  // Sugiere la referencia cuando el modelo de la OT calza con una sola entrada
  function sugerirRef(refs, modeloOt) {
    const t = String(modeloOt || "").toLowerCase();
    const c = (refs || []).filter(r => r.marca && t.includes(r.marca));
    return c.length === 1 ? c[0].id : "";
  }

  function frenosObligatorio(km) { return Number(km) >= 10; }
  function buscarModelo(mant, id) { return ((mant && mant.modelos) || []).find(m => m.id === id) || null; }
  function kmsDelModelo(modelo) { return modelo ? [5].concat(modelo.kms) : KMS; }

  // Devuelve { modo: "hecho"|"inspeccion", requeridos:[{key,item,...}], cubiertosFrenos, info } o null.
  function itemsParaServicio(pautas, mant, modeloId, km, frenosActivo) {
    const m = buscarModelo(mant, modeloId); km = Number(km);
    if (!m || !kmsDelModelo(m).includes(km)) return null;
    if (km >= 10) {
      const requeridos = [];
      m.items.forEach((item, idx) => { if (item.kms.includes(km)) requeridos.push({ key: String(idx), item }); });
      return { modo: "hecho", requeridos, cubiertosFrenos: [], info: [], notas: {} };
    }
    // 5.000 km: inspección (pauta TCL según tipo de motor; eléctricos usan la de gasolina)
    const p = pautas[combustibleDe(m).id === "diesel" ? "diesel" : "gasolina"];
    const requeridos = [], info = [], cubiertosFrenos = [];
    p.items.forEach((item, key) => {
      if ((item.refs || []).includes("*2")) return;
      if (!Object.keys(item.cells || {}).length) { info.push({ key: String(key), item }); return; }
      const codigo = item.cells["5"]; if (!codigo) return;
      if (frenosActivo && FRENOS_RE.test(item.name)) { cubiertosFrenos.push({ key: String(key), item, codigo }); return; }
      requeridos.push({ key: String(key), item, codigo, naOk: !CORE_RE.test(item.name) });
    });
    return { modo: "inspeccion", requeridos, cubiertosFrenos, info, notas: p.notas || {} };
  }


  // Combustible del modelo: gasolina | diesel | híbrido | eléctrico
  const HIB_RE = /\bHV\b|HEV|PHEV|HIBRID|HYBRID|PRIUS|\d{3}h/i;
  function combustibleDe(m) {
    if (!m) return null;
    if (m.comb === "ev") return { id: "electrico", label: "Eléctrico" };
    if (m.comb === "diesel" && !/BENC|GASOL/i.test([m.id, m.etiqueta, m.titulo].join(" "))) return { id: "diesel", label: "Diésel" };
    if (HIB_RE.test([m.id, m.etiqueta, m.titulo].join(" "))) return { id: "hibrido", label: "Híbrido" };
    return { id: "gasolina", label: "Gasolina" };
  }

  // Nombre corto del modelo para los informes: sin cilindrada, transmisión, combustible ni año ("Hilux 4x4 2.8 MT-DSL" -> "Hilux 4x4")
  function nombreCorto(m) {
    let t = String((m && m.etiqueta) || "").replace(/_/g, " ");
    t = t.replace(/\(\s*(versi[oó]n anterior|gasolina)\s*\)/gi, " ")
      .replace(/\(\s*VX(-L)?\s*\)/gi, " ")
      .replace(/\b\d\.\d\b/g, " ")
      .replace(/\b(19|20)\d\d\b(?!\s*\))/g, " ")
      .replace(/\b(MT|CVT|AT|TA|DSL|DIESEL|Benc\.?|M\/T|A\/T)\b\.?/gi, " ")
      .replace(/\s+-+\s*/g, " ").replace(/-+\s+/g, " ")
      .replace(/\s+/g, " ").trim();
    return t || String((m && m.etiqueta) || "");
  }
  const ACCION = { I: "Inspeccionar", C: "Cambiar", R: "Realizar" };
  // Pauta oficial (Inspeccionar / Cambiar / Realizar) del modelo para el km elegido, como en el cotizador.
  function pautaParaServicio(pautas, mant, modeloId, km) {
    const m = buscarModelo(mant, modeloId); km = Number(km);
    if (!m || !km) return null;
    const comb = combustibleDe(m), hib = comb.id === "hibrido" || comb.id === "electrico";
    const p = pautas[comb.id === "diesel" ? "diesel" : "gasolina"];
    const txt = [m.id, m.etiqueta, m.titulo].join(" ");
    const es2wd = /4X2/i.test(txt) && !/4X4/i.test(txt);
    const filas = [], periodicos = [], usadas = {};
    let ultN = "";
    p.items.forEach(item => {
      if (item.n) ultN = item.n;
      if ((item.refs || []).includes("*2") && !hib) return;
      if (/4WD/i.test(item.detail || "") && es2wd) return;
      const cells = item.cells || {};
      if (!Object.keys(cells).length) {
        const t = [item.name.trim(), item.detail, item.rowNote].filter(Boolean).join(" · ");
        if (item.rowNote) periodicos.push(t);
        return;
      }
      const c = cells[String(km)]; if (!c) return;
      const code = c.replace(/\s/g, "")[0], refs = c.match(/\*\d/g) || [];
      refs.concat(item.refs || []).forEach(r => { if (p.notas && p.notas[r]) usadas[r] = p.notas[r]; });
      filas.push({ n: String(filas.length + 1), sec: item.sec, name: item.name.trim(), detail: item.detail || "", code, accion: ACCION[code] || c, refs, meses: item.meses || "" });
    });
    return { comb, filas, periodicos, notas: usadas };
  }

  function modoChecklist(tipo) {
    if (tipo === "mantencion") return "obligatorio";
    if (tipo === "general") return "general";
    return "ninguno";
  }

  // Check general (trabajos generales, opcional): 9 sistemas con semáforo + 3 recomendaciones.
  const GENERAL_SISTEMAS = [
    { id: "motor", label: "Motor y lubricación" }, { id: "frenos", label: "Frenos" }, { id: "susp", label: "Suspensión y dirección" },
    { id: "neu", label: "Neumáticos" }, { id: "elec", label: "Sistema eléctrico / batería" }, { id: "trans", label: "Transmisión" },
    { id: "ac", label: "Climatización / AC" }, { id: "seg", label: "Seguridad (luces, cinturones, airbags*)" }, { id: "carr", label: "Carrocería / elementos visibles" }
  ];
  const GENERAL_RECS = [
    { id: "futuro", label: "Seguimiento futuro", sub: "Control en próxima mantención" },
    { id: "corto", label: "Recomendado a corto plazo", sub: "Desgaste natural / prevención" },
    { id: "ahora", label: "Recomendado realizar ahora", sub: "Impacta seguridad / funcionamiento" }
  ];
  const GENERAL_ESTADOS = { ok: "✔ Buen estado", atencion: "▲ Desgaste normal", urgente: "✖ Requiere atención" };

  // Devuelve { ok, faltan:[...], mantActiva, frenosActivo, generalActivo }
  function validar(pautas, mant, tipo, cl) {
    const modo = modoChecklist(tipo);
    const faltan = [];
    if (modo === "ninguno") return { ok: true, faltan, mantActiva: false, frenosActivo: false, generalActivo: false };
    cl = cl || {};
    if (modo === "general") {
      const g = cl.general || {};
      const generalActivo = g.activo === true;
      if (generalActivo) {
        const sin = GENERAL_SISTEMAS.filter(x => !["ok", "atencion", "urgente"].includes((g.estados || {})[x.id]));
        if (sin.length) faltan.push(`Check general: faltan ${sin.length} sistema(s) por evaluar`);
      }
      return { ok: faltan.length === 0, faltan, mantActiva: false, frenosActivo: false, generalActivo };
    }
    const m = cl.mantencion || {}, f = cl.frenos || {};
    const mantActiva = modo === "obligatorio" || m.activo === true;
    const km = Number(m.km);
    let kmOk = false;
    if (mantActiva) {
      const modelo = buscarModelo(mant, m.modelo);
      if (!modelo) faltan.push("Selecciona el modelo del vehículo");
      else if (!kmsDelModelo(modelo).includes(km)) faltan.push("Selecciona el kilometraje de la mantención");
      else {
        kmOk = true;
        const frenosAct = frenosObligatorio(km) || f.activo === true;
        const r = itemsParaServicio(pautas, mant, m.modelo, km, frenosAct);
        if (r.modo === "hecho") {
          // la pauta y los repuestos son una guía; el técnico solo confirma con un check que realizó la pauta
          if (m.pautaOk !== true) faltan.push(`Pauta de mantenimiento ${(km * 1000).toLocaleString("es-CL")} km: falta confirmar que fue realizada`);
        } else {
          const estados = m.estados || {};
          const sin = r.requeridos.filter(x => !(ESTADOS.includes(estados[x.key]) && (estados[x.key] !== "na" || x.naOk)));
          if (sin.length) faltan.push(`Inspección Rev 15 días: faltan ${sin.length} ítem(s) por marcar`);
        }
      }
    }
    const frenosActivo = (kmOk && frenosObligatorio(km) && mantActiva) || f.activo === true;
    if (frenosActivo) {
      const v = f.valores || {};
      const sin = FRENOS_CAMPOS.filter(c => !String(v[c.id] || "").trim());
      if (sin.length) faltan.push(`Check de frenos: faltan ${sin.length} campo(s) por completar`);
    }
    return { ok: faltan.length === 0, faltan, mantActiva, frenosActivo, generalActivo: false };
  }

  // Limpia lo que llega del celular antes de guardarlo (solo claves y valores conocidos).
  function sanitizar(pautas, mant, cl, mantActiva, frenosActivo, generalActivo) {
    cl = cl || {}; const m = cl.mantencion || {}, f = cl.frenos || {};
    const out = {};
    const modelo = buscarModelo(mant, m.modelo), km = Number(m.km);
    if (mantActiva && modelo && kmsDelModelo(modelo).includes(km)) {
      const r = itemsParaServicio(pautas, mant, m.modelo, km, false);
      const validas = new Set([].concat(r.requeridos.map(x => x.key), r.info.map(x => x.key)));
      const hechos = {}, estados = {}, obs = {};
      Object.keys(m.hechos || {}).forEach(k => { if (validas.has(k) && m.hechos[k] === true) hechos[k] = true; });
      Object.keys(m.estados || {}).forEach(k => { if (validas.has(k) && ESTADOS.includes(m.estados[k])) estados[k] = m.estados[k]; });
      Object.keys(m.obs || {}).forEach(k => { if (validas.has(k) && String(m.obs[k]).trim()) obs[k] = String(m.obs[k]).trim().slice(0, 200); });
      out.mantencion = { modelo: modelo.id, km, hechos, estados, obs, pautaOk: km >= 10 && m.pautaOk === true };
      if (km >= 10) {
        const lista = Array.isArray(m.obsPauta) ? m.obsPauta : (m.obsPauta ? [{ n: "", t: String(m.obsPauta) }] : []);
        out.mantencion.obsPauta = lista.map(o => ({ n: String((o && o.n) || "").slice(0, 3), t: String((o && o.t) || "").trim().slice(0, 300) })).filter(o => o.t).slice(0, 20);
        const pt = pautaParaServicio(pautas, mant, modelo.id, km);
        if (pt) out.mantencion.pauta = { combustible: pt.comb.label, filas: pt.filas, periodicos: pt.periodicos, notas: pt.notas };
      }
    }
    if (frenosActivo) {
      const valores = {};
      FRENOS_IDS.forEach(id => { const v = String((f.valores || {})[id] || "").trim().slice(0, 24); if (v) valores[id] = v; });
      out.frenos = { valores, obs: String(f.obs || "").trim().slice(0, 300), batObs: String(f.batObs || "").trim().slice(0, 200) };
    }
    if (generalActivo) {
      const g = cl.general || {}, estados = {}, obs = {}, recs = {};
      GENERAL_SISTEMAS.forEach(x => {
        if (["ok", "atencion", "urgente"].includes((g.estados || {})[x.id])) estados[x.id] = g.estados[x.id];
        const o = String((g.obs || {})[x.id] || "").trim().slice(0, 200); if (o) obs[x.id] = o;
      });
      GENERAL_RECS.forEach(x => { const t = String((g.recs || {})[x.id] || "").trim().slice(0, 400); if (t) recs[x.id] = t; });
      out.general = { estados, obs, recs };
    }
    return out;
  }

  return { GENERAL_SISTEMAS, GENERAL_RECS, GENERAL_ESTADOS, KMS, ESTADOS, FRENOS_CAMPOS, FRENOS_GRUPOS, frenosValorTexto, buscarRef, frenosLimite, frenosAlerta, frenosLimiteTexto, sugerirRef, frenosObligatorio, buscarModelo, kmsDelModelo, itemsParaServicio, combustibleDe, nombreCorto, pautaParaServicio, modoChecklist, validar, sanitizar };
});
