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
    { titulo: "Medición de pastillas / balatas", img: "/images/frenos-pastillas.png", campos: [
      { id: "pas_del_i", label: "Eje delantero · izquierdo", tipo: "mm" },
      { id: "pas_del_d", label: "Eje delantero · derecho", tipo: "mm" },
      { id: "pas_tras_i", label: "Eje trasero · izquierdo", tipo: "mm" },
      { id: "pas_tras_d", label: "Eje trasero · derecho", tipo: "mm" },
      { id: "prox_pas", label: "Próxima inspección (km) (*)", tipo: "km", opcional: true } ] },
    { titulo: "Medición de discos / tambores", img: "/images/frenos-discos.png", campos: [
      { id: "dis_del_i", label: "Eje delantero · izquierdo", tipo: "mm" },
      { id: "dis_del_d", label: "Eje delantero · derecho", tipo: "mm" },
      { id: "dis_tras_i", label: "Eje trasero · izquierdo", tipo: "mm" },
      { id: "dis_tras_d", label: "Eje trasero · derecho", tipo: "mm" },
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
  const FRENOS_IDS = FRENOS_TODOS.map(c => c.id).concat(["ref", "pas_del", "pas_tras", "dis_del", "dis_tras"]); // los 5 últimos: check list antiguos (con referencia de fábrica)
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


  // Check lists adicionales para Trabajo general (el técnico elige cuáles usar, o ninguno).
  // Cada ítem se marca Bueno / Regular / Malo. opc:true = no obligatorio.
  const EXTRAS = [
    { id: "p8", titulo: "8 Puntos de Seguridad", grupos: [
      { t: "Motor", items: ["Nivel de fluidos", "Radiador - refrigerante"] },
      { t: "Sistema eléctrico", items: ["Luces exteriores", "Batería - sistema de carga", "Bocina"] },
      { t: "Frenos", items: ["Inspección de pastillas delanteras y/o traseras"] },
      { t: "Inspección en elevador", items: ["Neumáticos", "Sistema de dirección"] } ] },
    { id: "p11", titulo: "Seguridad 11 Puntos Toyota", grupos: [
      { t: "Lista de chequeo", items: ["Nivel de líquido de freno y embrague", "Inspección visual de frenos delanteros", "Inspección visual de frenos traseros",
        "Inspección visual de amortiguadores delanteros y traseros", "Inspección de niveles (refrigerante - agua limpiaparabrisas)", "Inspección de luces",
        "Inspección de correas de mando", "Inspección de neumáticos", "Inspección de batería", "Inspección de plumillas", "Inspección de extintor"] } ] },
    { id: "usados", titulo: "Inspección Unidades Usadas", ruta: true, grupos: [
      { t: "Inspección visual · Motor", items: ["Pérdidas de aceite motor", "Pérdidas de refrigerante", "Mangueras y cañerías", "Radiador", "Mantenciones"] },
      { t: "Sistema eléctrico", items: ["Panel de instrumentos", "Luces de autodiagnóstico", "Sistema de arranque", "Luces exteriores - interiores", "Calefacción - aire acondicionado", "Radio - CD - parlantes", "Alzavidrios - espejos - sun roof", "Cierre centralizado - alarma"] },
      { t: "Interior", items: ["Tapicería asientos", "Alfombras", "Tablero", "Paneles de puertas", "Maletero"] },
      { t: "Elevador - pozo", items: ["Chasis - carrocería", "Escapes - catalíticos (soldaduras)", "Soportes", "Suspensión", "Barras de dirección", "Neumáticos y llantas"] },
      { t: "Pruebas a ejecutar (en ruta y taller)", items: [["Diagnóstico IDS (solo con MIL/ON)", 1], "Motor", "Caja de cambios", "Embrague", "Transferencia", "Frenos", "Dirección", ["Prueba de gases (solo si requiere)", 1], "Diferenciales"] },
      { t: "Carrocería y exterior", items: ["Pintura", "Abolladuras", "Frontales y torres", "Maletero (bajo alfombras)", "Pilares - zócalos", "Parachoques", "Espejos", "Vidrios"] },
      { t: "Inventario", items: ["Neumático de repuesto", "Gata - llave de ruedas", "Antena", "Póliza, garantías - manuales", "Brazos y plumillas", "Tapas - conos de rueda", "Logos", "Focos y micas", "Molduras", "Copias de llave"] } ] },
    { id: "t10", titulo: "Activación Toyota 10 Relax", labels: { B: "OK", R: "Ajustar / rellenar", M: "Reparación inmediata" },
      nota: "Evaluar según condición del vehículo si se debe realizar prueba de ruta y generar DATA con GTS+. Check para clientes con 3 mantenciones en la red.", grupos: [
      { t: "Exterior del vehículo", items: ["Tomar foto del vehículo por 4 costados y placa de identificación VIN"] },
      { t: "Interior del vehículo", items: ["Dar arranque al vehículo", "Tomar foto del odómetro y testigos", ["En caso de contar con accesorios, verificar instalación", 1]] },
      { t: "Compartimiento motor", items: ["Revisar nivel de aceite de motor", "Revisar nivel de refrigerante de motor", "Revisar nivel de líquido hidráulico de dirección", "Revisar nivel de líquido de frenos"] },
      { t: "Transmisión", items: ["Inspeccionar fugas de aceite", "Inspeccionar ruidos en ralentí o durante el paso de marchas"] },
      { t: "Parte inferior del vehículo", items: ["Revisar fugas en general"] },
      { t: "Sistema de dirección y suspensión", items: ["Verificar estado de terminales axiales", "Verificar estado de fuelles y fugas de las rótulas", "Inspeccionar estado y desgaste de neumáticos", "Inspeccionar estado de llantas"] },
      { t: "Electricidad y sistema híbrido", items: ["Realizar verificación de salud con GTS+ y guardar DATA (DTCs, ROBs, CAN)", "Controlar sistema de carga y arranque", ["Verificar estado de batería híbrida con GTS+ y guardar DATA (solo híbridos)", 1], ["Verificar estado de cableado híbrido en general (solo híbridos)", 1]] } ] },
    { id: "p6", titulo: "6 Puntos de Seguridad Toyota", nota: "Recuerde mantener el extintor al día.", grupos: [
      { t: "Lista de chequeo", items: ["Inspección visual de frenos", "Inspección visual de plumillas", "Inspección filtro de aire y polen", "Inspección nivel y estado de aceite motor", "Inspección visual amortiguadores", "Inspección de luces"] } ] },
    { id: "viaje", titulo: "Inspección de Viaje", nota: "(*) no incluye relleno · (**) no incluye alineación.", grupos: [
      { t: "Niveles", items: ["Nivel y estado de aceite motor (*)", "Nivel líquido de freno y embrague (*)", "Nivel de aceite caja de cambio (*)", ["Nivel de aceite caja de transferencia (solo 4x4) (*)", 1], "Nivel aceite diferencial (*)", "Nivel refrigerante de motor (*)", "Nivel líquido limpiaparabrisas (*)", "Nivel líquido dirección hidráulica (*)"] },
      { t: "Inspección", items: ["Inspección de filtro de aire", "Inspección de líquido de batería", "Inspección sistema de carga del alternador", "Inspección visual frenos delanteros", "Inspección visual frenos traseros", "Inspección visual amortiguadores delanteros", "Inspección visual amortiguadores traseros", "Inspección y estado de neumáticos (5)", "Inspección línea de escape", "Inspección visual tren delantero (**)", "Inspección de mangueras y cañerías", "Inspección correas de mando", "Inspección general de luces", "Inspección de pérdida de agua", "Inspección de pérdida de aceite", "Inspección plumillas"] } ] },
    { id: "hib", titulo: "Clínica Híbrida Toyota", grupos: [
      { t: "Lista de chequeo", items: ["Verificar estado de salud", "Filtro de aire batería híbrida", "Revisión de plumillas", "Revisión de luces", "Revisión de batería"] } ] }
  ].map(e => ({ id: e.id, titulo: e.titulo, ruta: !!e.ruta, nota: e.nota || "", labels: Object.assign({ B: "Bueno", R: "Regular", M: "Malo" }, e.labels || {}), grupos: e.grupos.map((g, gi) => ({ t: g.t, items: g.items.map((it, ii) => {
    const arr = Array.isArray(it) ? it : [it, 0]; return { key: gi + "-" + ii, name: arr[0], opc: !!arr[1] }; }) })) }));
  const PISO_SEGURO = "PISO SEGURO: use siempre correctamente los enganches de seguridad de los pisos (alfombras) y verifique que queden bien fijos. Una alfombra suelta puede interferir con los pedales y poner en riesgo su seguridad.";
  const PISO_SEGURO_VIDEO = "https://www.youtube.com/watch?v=J4qjB0lpET0"; // link del video de Piso Seguro (vacío = sin link)
  const EXTRA_ESTADOS = { B: "Bueno", R: "Regular", M: "Malo" };
  const extraItems = e => [].concat(...e.grupos.map(g => g.items));
  const buscarExtra = id => EXTRAS.find(e => e.id === id) || null;

  // Devuelve { ok, faltan:[...], mantActiva, frenosActivo, generalActivo, extrasActivos }
  function validar(pautas, mant, tipo, cl) {
    const modo = modoChecklist(tipo);
    const faltan = [];
    if (modo === "ninguno") return { ok: true, faltan, mantActiva: false, frenosActivo: false, generalActivo: false, extrasActivos: [] };
    cl = cl || {};
    if (modo === "general") {
      const g = cl.general || {};
      const generalActivo = g.activo === true;
      if (generalActivo) {
        const sin = GENERAL_SISTEMAS.filter(x => !["ok", "atencion", "urgente"].includes((g.estados || {})[x.id]));
        if (sin.length) faltan.push(`Check general: faltan ${sin.length} sistema(s) por evaluar`);
      }
      const extrasActivos = [];
      EXTRAS.forEach(e => {
        const x = (cl.extras || {})[e.id];
        if (!x || x.activo !== true) return;
        extrasActivos.push(e.id);
        const sin = extraItems(e).filter(i => !i.opc && !(EXTRA_ESTADOS[(x.estados || {})[i.key]]));
        if (sin.length) faltan.push(`${e.titulo}: faltan ${sin.length} ítem(s) por marcar`);
      });
      return { ok: faltan.length === 0, faltan, mantActiva: false, frenosActivo: false, generalActivo, extrasActivos };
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
    return { ok: faltan.length === 0, faltan, mantActiva, frenosActivo, generalActivo: false, extrasActivos: [] };
  }

  // Limpia lo que llega del celular antes de guardarlo (solo claves y valores conocidos).
  function sanitizar(pautas, mant, cl, mantActiva, frenosActivo, generalActivo, extrasActivos) {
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
    if (extrasActivos && extrasActivos.length) {
      out.extras = {};
      extrasActivos.forEach(id => {
        const e = buscarExtra(id); if (!e) return;
        const x = (cl.extras || {})[id] || {}, estados = {};
        extraItems(e).forEach(i => { if (EXTRA_ESTADOS[(x.estados || {})[i.key]]) estados[i.key] = x.estados[i.key]; });
        out.extras[id] = { estados, obs: String(x.obs || "").trim().slice(0, 400) };
        if (e.ruta) out.extras[id].rutaPor = String(x.rutaPor || "").trim().slice(0, 80);
      });
    }
    return out;
  }

  return { PISO_SEGURO, PISO_SEGURO_VIDEO, EXTRAS, EXTRA_ESTADOS, extraItems, buscarExtra, GENERAL_SISTEMAS, GENERAL_RECS, GENERAL_ESTADOS, KMS, ESTADOS, FRENOS_CAMPOS, FRENOS_GRUPOS, frenosValorTexto, buscarRef, frenosLimite, frenosAlerta, frenosLimiteTexto, sugerirRef, frenosObligatorio, buscarModelo, kmsDelModelo, itemsParaServicio, combustibleDe, nombreCorto, pautaParaServicio, modoChecklist, validar, sanitizar };
});
