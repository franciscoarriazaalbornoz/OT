const otId = location.pathname.split("/t/")[1];
let ot = null;
let stages = [];
let fotos = [];
let intervaloCuentaRegresiva = null;
let pautas = null;
let pautasMant = null;
let frenosRef = null;
let clGuardadoEnServidor = null;
let cl = { extras:{}, mantencion: { activo:false, modelo:"", km:"", hechos:{}, estados:{}, obs:{}, pautaOk:false, obsPauta:[] }, frenos: { activo:false, valores:{}, obs:"" }, general: { activo:false, estados:{}, obs:{}, recs:{ futuro:"", corto:"", ahora:"" } } };

function escapeHtml(s){
  return String(s).replace(/[&<>"']/g, c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
}

function resizeImageFile(file, maxWidth=1000, quality=0.72){
  return new Promise((resolve, reject)=>{
    const reader = new FileReader();
    reader.onload = e => {
      const img = new Image();
      img.onload = () => {
        let w = img.width, h = img.height;
        if(w > maxWidth){ h = Math.round(h * maxWidth/w); w = maxWidth; }
        const canvas = document.createElement("canvas");
        canvas.width = w; canvas.height = h;
        canvas.getContext("2d").drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL("image/jpeg", quality));
      };
      img.onerror = () => reject(new Error("No se pudo leer la imagen"));
      img.src = e.target.result;
    };
    reader.onerror = () => reject(new Error("No se pudo leer el archivo"));
    reader.readAsDataURL(file);
  });
}

function renderFotos(){
  const grid = document.getElementById("fotosGrid");
  grid.innerHTML = fotos.map(f => `
    <div class="foto-thumb"><img src="${f.dataUrl}"><button class="del" data-foto="${f.id}">✕</button></div>
  `).join("");
  grid.querySelectorAll("[data-foto]").forEach(b=>b.addEventListener("click", ()=>deleteFoto(b.dataset.foto)));
  document.getElementById("addFotoBtn").style.display = fotos.length >= 4 ? "none" : "block";
}

async function addFoto(file){
  const msg = document.getElementById("msg");
  const actor = document.getElementById("actorSelect").value;
  try{
    const dataUrl = await resizeImageFile(file);
    const res = await fetch(`/api/public/ot/${otId}/fotos`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dataUrl, actorNombre: actor })
    });
    const data = await res.json();
    if(!res.ok) throw new Error(data.error || "No se pudo subir la foto");
    fotos.push(data.foto);
    renderFotos();
  }catch(e){
    msg.textContent = e.message;
    msg.className = "msg error";
  }
}

async function deleteFoto(fotoId){
  try{
    await fetch(`/api/public/ot/${otId}/fotos/${fotoId}`, { method: "DELETE" });
    fotos = fotos.filter(f=>f.id!==fotoId);
    renderFotos();
  }catch(e){ /* silencioso */ }
}

async function loadRoster(){
  const sel = document.getElementById("actorSelect");
  const seleccionActual = sel.value;
  // Esta pantalla ahora es solo para técnicos (el lavado tiene su propio QR independiente).
  let roster = [];
  try{
    const params = new URLSearchParams({ sucursal: ot.sucursal || "", rol: "Mecánico" });
    const rosterRes = await fetch(`/api/public/roster?${params.toString()}`);
    const rosterData = await rosterRes.json();
    roster = rosterData.roster || [];
  }catch(e){ /* silencioso: se deja el select como estaba */ }

  sel.innerHTML = `<option value="">Selecciona tu nombre</option>`;
  roster.forEach(u=>{
    const o = document.createElement("option");
    o.value = u.nombre; o.textContent = `${u.nombre} (${u.rol})`;
    sel.appendChild(o);
  });
  if(seleccionActual) sel.value = seleccionActual;
}

async function load(){
  try{
    const res = await fetch(`/api/public/ot/${otId}`);
    if(!res.ok) throw new Error("not found");
    const data = await res.json();
    ot = data.ot; stages = data.stages; fotos = data.fotos || [];
    clGuardadoEnServidor = data.checklist || null;
    await clCargarEstado();

    const savedActor = sessionStorage.getItem("ot-actor-nombre");
    await loadRoster();
    const sel = document.getElementById("actorSelect");
    // Si el trabajo ya está iniciado, se muestra a quien lo inició (así, al volver a buscar la
    // misma patente/OT para finalizar, aparece solo su nombre) — esto manda por sobre el último
    // nombre usado en este celular.
    if(ot.trabajoIniciadoAt && ot.tecnicoTrabajo) sel.value = ot.tecnicoTrabajo;
    else if(savedActor) sel.value = savedActor;
    sel.addEventListener("change", ()=> sessionStorage.setItem("ot-actor-nombre", sel.value));

    render();
    renderFotos();
    renderChecklist();
    document.getElementById("loading").style.display = "none";
    document.getElementById("content").style.display = "block";
  }catch(e){
    document.getElementById("loading").style.display = "none";
    document.getElementById("notFound").style.display = "block";
  }
}

function render(){
  document.getElementById("v_ot").textContent = "OT " + ot.numero;
  document.getElementById("v_cliente").textContent = ot.cliente || "Sin cliente";
  document.getElementById("v_modelo").textContent = [ot.modelo, ot.patente].filter(Boolean).join(" · ");
  document.getElementById("v_etapa").textContent = stages[ot.etapa];

  const pptoBox = document.getElementById("pptoCheckBox");
  const esEtapaPpto = stages[ot.etapa] === "Presupuesto/Aprobación";
  pptoBox.style.display = esEtapaPpto ? "block" : "none";
  if(esEtapaPpto){
    const realizadoOn = !!ot.checkPptoRealizado;
    const autorizadoOn = !!ot.checkPptoAutorizado;
    document.getElementById("pptoRealizadoDot").className = "ppto-status-dot" + (realizadoOn ? " on" : "");
    document.getElementById("pptoRealizadoLabel").parentElement.className = "ppto-status-row" + (realizadoOn ? " on" : "");
    document.getElementById("pptoAutorizadoDot").className = "ppto-status-dot" + (autorizadoOn ? " on" : "");
    document.getElementById("pptoAutorizadoLabel").parentElement.className = "ppto-status-row" + (autorizadoOn ? " on" : "");
  }

  // Esta pantalla ya no depende de en qué etapa esté la OT — solo importa si el trabajo está
  // iniciado o no, para saber cuál de los 2 botones mostrar.
  const yaIniciado = !!ot.trabajoIniciadoAt;
  document.getElementById("inicioTrabajoBtn").style.display = yaIniciado ? "none" : "block";
  document.getElementById("terminoTrabajoBtn").style.display = yaIniciado ? "block" : "none";
  const hint = document.getElementById("inicioTrabajoHint");
  if(yaIniciado){
    const hora = new Date(ot.trabajoIniciadoAt).toLocaleTimeString("es-CL",{hour:"2-digit",minute:"2-digit"});
    hint.textContent = "Iniciado a las " + hora;
    hint.style.display = "block";
    actualizarBloqueoTermino();
  } else {
    hint.style.display = "none";
  }
}

// Mínimo 10 minutos entre "Inicio" y "Término de trabajo" — mientras no pasen, el botón queda
// bloqueado con una cuenta regresiva visible. El servidor valida lo mismo por su cuenta, así que
// esto es solo para que el técnico vea por qué no puede terminar todavía.
const MINUTOS_MINIMOS_TRABAJO = 10;
function actualizarBloqueoTermino(){
  if(intervaloCuentaRegresiva){ clearInterval(intervaloCuentaRegresiva); intervaloCuentaRegresiva = null; }
  const btn = document.getElementById("terminoTrabajoBtn");
  const countdown = document.getElementById("terminoTrabajoCountdown");

  const tick = () => {
    if(!ot.trabajoIniciadoAt){
      btn.disabled = false;
      countdown.style.display = "none";
      if(intervaloCuentaRegresiva){ clearInterval(intervaloCuentaRegresiva); intervaloCuentaRegresiva = null; }
      return;
    }
    const segundosFaltantes = Math.ceil(MINUTOS_MINIMOS_TRABAJO*60 - (Date.now() - new Date(ot.trabajoIniciadoAt).getTime())/1000);
    if(segundosFaltantes <= 0){
      btn.disabled = false;
      countdown.style.display = "none";
      if(intervaloCuentaRegresiva){ clearInterval(intervaloCuentaRegresiva); intervaloCuentaRegresiva = null; }
      return;
    }
    btn.disabled = true;
    const mm = Math.floor(segundosFaltantes/60), ss = segundosFaltantes%60;
    countdown.textContent = `Disponible en ${mm}:${String(ss).padStart(2,"0")}`;
    countdown.style.display = "block";
  };
  tick();
  intervaloCuentaRegresiva = setInterval(tick, 1000);
}

// Nota: el check de presupuesto es solo de consulta en esta pantalla — no editable desde el QR.
// Nota: el check de lavado ya no vive acá — tiene su propio QR independiente (/lavado).

document.getElementById("inicioTrabajoBtn").addEventListener("click", async ()=>{
  const msg = document.getElementById("msg");
  const actor = document.getElementById("actorSelect").value;
  if(!actor){
    msg.textContent = "Selecciona tu nombre antes de continuar.";
    msg.className = "msg error";
    return;
  }
  try{
    const res = await fetch(`/api/public/ot/${otId}/inicio-trabajo`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ actorNombre: actor })
    });
    const data = await res.json();
    if(!res.ok) throw new Error(data.error || "No se pudo guardar");
    ot = data.ot;
    render();
    renderChecklist();
    msg.textContent = "Inicio de trabajo registrado ✓";
    msg.className = "msg ok";
  }catch(e){
    msg.textContent = e.message;
    msg.className = "msg error";
  }
});
document.getElementById("terminoTrabajoBtn").addEventListener("click", async ()=>{
  const msg = document.getElementById("msg");
  const actor = document.getElementById("actorSelect").value;
  if(!actor){
    msg.textContent = "Selecciona tu nombre antes de continuar.";
    msg.className = "msg error";
    return;
  }
  try{
    await cargarPautas();
    const v = ChecklistLib.validar(pautas, pautasMant, ot.tipo, cl);
    if(!v.ok){
      renderChecklist(true);
      document.getElementById("checklistBox").scrollIntoView({ behavior:"smooth", block:"start" });
      throw new Error("Falta completar el check list: " + v.faltan.join(" · "));
    }
    const res = await fetch(`/api/public/ot/${otId}/termino-trabajo`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ actorNombre: actor, checklist: cl })
    });
    const data = await res.json();
    if(!res.ok) throw new Error(data.error || "No se pudo guardar");
    ot = data.ot;
    if(v.mantActiva || v.frenosActivo || v.generalActivo || (v.extrasActivos||[]).length){ clGuardadoEnServidor = { mantencion: v.mantActiva ? {} : null, frenos: v.frenosActivo ? {} : null, general: v.generalActivo ? {} : null, extras: v.extrasActivos||[] }; try{ localStorage.removeItem("cl2_"+otId); }catch(e){} }
    render();
    renderChecklist();
    msg.textContent = "Término de trabajo registrado ✓";
    msg.className = "msg ok";
  }catch(e){
    msg.textContent = e.message;
    msg.className = "msg error";
  }
});
document.getElementById("addFotoBtn").addEventListener("click", ()=>document.getElementById("fotoInput").click());
document.getElementById("fotoInput").addEventListener("change", (e)=>{
  const file = e.target.files[0];
  if(file) addFoto(file);
  e.target.value = "";
});

load();


// ───────── Check list del técnico ─────────
// Mantención ≥10.000 km: la pauta del cotizador (solo lo que se hace en ese servicio) → "Realizado".
// Primer servicio (5.000 km): inspección con semáforo. Frenos: documento aparte (obligatorio desde 10.000 km).
// Mientras trabaja, lo que marca se guarda solo en este celular; al "Finalizar trabajo" se envía todo junto.
async function cargarPautas(){
  if(pautas && pautasMant && frenosRef) return;
  const [a, b, c] = await Promise.all([fetch("/pautas.json"), fetch("/pautas-mant.json"), fetch("/frenos-ref.json")]);
  pautas = await a.json(); pautasMant = await b.json(); frenosRef = await c.json();
}
function clGuardarBorrador(){ try{ localStorage.setItem("cl2_"+otId, JSON.stringify(cl)); }catch(e){} }
// Filtra las listas por el modelo escrito en la OT (p. ej. "HILUX" → solo versiones Hilux).
// Si nada calza, deja la lista completa. El técnico siempre puede pedir "ver todos".
let verTodosModelos = false, verTodasRefs = false, frenoVista = null;
const FREN_UNIDADES = [
  { id:"fl", titulo:"Rueda delantera izquierda", ids:["neu_fl","gri_fl","cor_fl","glo_fl","dan_fl","tin_fl","tfi_fl"] },
  { id:"fr", titulo:"Rueda delantera derecha", ids:["neu_fr","gri_fr","cor_fr","glo_fr","dan_fr","tin_fr","tfi_fr"] },
  { id:"rl", titulo:"Rueda trasera izquierda", ids:["neu_rl","gri_rl","cor_rl","glo_rl","dan_rl","tin_rl","tfi_rl"] },
  { id:"rr", titulo:"Rueda trasera derecha", ids:["neu_rr","gri_rr","cor_rr","glo_rr","dan_rr","tin_rr","tfi_rr"] },
  { id:"ejeD", titulo:"Eje delantero: pastillas y discos", ids:["pas_del_i","pas_del_d","dis_del_i","dis_del_d"] },
  { id:"ejeT", titulo:"Eje trasero: pastillas/balatas y discos/tambores", ids:["pas_tras_i","pas_tras_d","dis_tras_i","dis_tras_d"] },
  { id:"otros", titulo:"Batería y próxima inspección", ids:["bateria","carga","prox_pas","prox_dis"] }
];
function filtrarPorOt(lista, texto){
  const toks = String(ot.modelo||"").toUpperCase().split(/[^A-Z0-9.]+/).filter(t=>t.length>=3);
  if(!toks.length) return lista;
  const txt = x => texto(x).toUpperCase();
  let c = lista.filter(x=>toks.every(t=>txt(x).includes(t)));
  if(!c.length) c = lista.filter(x=>toks.some(t=>t !== "NEW" && txt(x).includes(t)));
  return c.length ? c : lista;
}
const modelosCandidatos = ()=> filtrarPorOt(pautasMant.modelos, x=>x.etiqueta+" "+x.titulo+" "+x.id);
const refsCandidatas = ()=> filtrarPorOt(frenosRef, x=>x.etiqueta);
function sugerirModelo(){ const c = modelosCandidatos(); return c.length === 1 ? c[0].id : ""; }
async function clCargarEstado(){
  try{ await cargarPautas(); }catch(e){ return; }
  let borrador = null;
  try{ const r = localStorage.getItem("cl2_"+otId); if(r) borrador = JSON.parse(r); }catch(e){}
  if(borrador && borrador.mantencion && borrador.frenos){ cl = borrador; if(!cl.extras) cl.extras = {}; if(!cl.general) cl.general = { activo:false, estados:{}, obs:{}, recs:{ futuro:"", corto:"", ahora:"" } }; return; }
  const g = clGuardadoEnServidor;
  if(g && (g.mantencion || g.frenos)){
    if(g.mantencion) cl.mantencion = { activo:true, modelo:g.mantencion.modelo, km:String(g.mantencion.km), hechos:g.mantencion.hechos||{}, estados:g.mantencion.estados||{}, obs:g.mantencion.obs||{}, pautaOk:g.mantencion.pautaOk===true, obsPauta:Array.isArray(g.mantencion.obsPauta)?g.mantencion.obsPauta:[] };
    if(g.frenos) cl.frenos = { activo:true, valores:g.frenos.valores||{}, obs:g.frenos.obs||"", batObs:g.frenos.batObs||"" };
  } else if(!cl.mantencion.modelo){
    cl.mantencion.modelo = sugerirModelo();
  }

}

const ST_LABEL = { ok:"✔ OK", atencion:"▲ Atención", urgente:"✖ Urgente", na:"— N/A" };
function fmtCant(q, u){ if(q==null || q==="") return ""; return (Math.round(q*100)/100).toString().replace(".",",") + " " + (u||"").toLowerCase(); }

function renderChecklist(marcarFaltantes){
  const box = document.getElementById("checklistBox");
  const links = document.getElementById("verInformeLink");
  const modo = ChecklistLib.modoChecklist(ot.tipo);
  const exGuard = clGuardadoEnServidor && clGuardadoEnServidor.extras ? Object.keys(clGuardadoEnServidor.extras).length : 0;
  const hayGuardado = !!(clGuardadoEnServidor && (clGuardadoEnServidor.guardado || clGuardadoEnServidor.mantencion || clGuardadoEnServidor.frenos || exGuard));
  links.style.display = hayGuardado ? "block" : "none";
  document.getElementById("lnkMant").href = "/c/" + otId + "?doc=mant";
  document.getElementById("lnkFren").href = "/c/" + otId + "?doc=frenos";
  document.getElementById("lnkGen").href = "/c/" + otId + (clGuardadoEnServidor && clGuardadoEnServidor.general && !exGuard ? "?doc=general" : (exGuard && !(clGuardadoEnServidor && clGuardadoEnServidor.general) ? "?doc=extras" : ""));
  document.getElementById("lnkGen").style.display = (clGuardadoEnServidor && (clGuardadoEnServidor.general || exGuard)) ? "block" : "none";
  document.getElementById("lnkMant").style.display = (clGuardadoEnServidor && (clGuardadoEnServidor.guardado || clGuardadoEnServidor.mantencion)) ? "block" : "none";
  document.getElementById("lnkFren").style.display = (clGuardadoEnServidor && (clGuardadoEnServidor.guardado || clGuardadoEnServidor.frenos)) ? "block" : "none";
  if(modo === "ninguno" || !ot.trabajoIniciadoAt || !pautas || !pautasMant || !frenosRef){ box.style.display = "none"; return; }
  if(modo === "general"){ renderGeneral(box, marcarFaltantes); return; }
  const scrollY = window.scrollY;
  box.style.display = "block";
  const m = cl.mantencion, f = cl.frenos;
  const obligatorio = modo === "obligatorio";
  const mantActiva = obligatorio || m.activo;
  const kmNum = Number(m.km);
  const modelo = ChecklistLib.buscarModelo(pautasMant, m.modelo);
  const kmOk = !!modelo && ChecklistLib.kmsDelModelo(modelo).includes(kmNum);
  const frenosForzado = mantActiva && kmOk && ChecklistLib.frenosObligatorio(kmNum);
  const frenosActivo = frenosForzado || f.activo;
  let html = `<div class="cl-title"><span>Check list</span><span class="cl-tag ${obligatorio ? "" : "opt"}">${obligatorio ? "Obligatorio" : "Opcional"}</span></div>`;

  if(!obligatorio){
    html += `<label class="cl-toggle"><input type="checkbox" id="cl_tgMant" ${m.activo ? "checked" : ""}> Incluir pauta de mantención</label>`;
  }
  if(mantActiva){
    let cands = verTodosModelos ? pautasMant.modelos : modelosCandidatos();
    if(m.modelo && !cands.some(x=>x.id===m.modelo)){ verTodosModelos = true; cands = pautasMant.modelos; }
    const filtrado = !verTodosModelos && cands.length < pautasMant.modelos.length;
    const optHtml = x=>`<option value="${escapeHtml(x.id)}" ${m.modelo===x.id?"selected":""}>${escapeHtml(x.etiqueta)}</option>`;
    const opts = marca => cands.filter(x=>x.marca===marca).map(optHtml).join("");
    const selModelo = filtrado ? cands.map(optHtml).join("") : `<optgroup label="Toyota">${opts("Toyota")}</optgroup><optgroup label="Lexus">${opts("Lexus")}</optgroup>`;
    const kms = modelo ? ChecklistLib.kmsDelModelo(modelo) : [];
    html += `<div class="cl-sub" style="${obligatorio ? "border-top:none;padding-top:0;margin-top:0;" : ""}">Pauta de mantención</div>
      <div class="cl-sel">
        <div><label>Modelo</label><select id="cl_modelo"><option value="">Selecciona…</option>${selModelo}</select>${filtrado ? `<a href="#" class="cl-vt" id="cl_vtModelos">Mostrar todos los modelos</a>` : ""}</div>
        <div><label>Kilometraje</label><select id="cl_km" ${modelo ? "" : "disabled"}><option value="">Selecciona…</option>${kms.map(k=>`<option value="${k}" ${String(k)===String(m.km)?"selected":""}>${k===5 ? "Rev 15 días" : (k*1000).toLocaleString("es-CL")+" km"}</option>`).join("")}</select></div>
      </div>`;
    if(modelo){ const cb = ChecklistLib.combustibleDe(modelo); html += `<div class="cl-comb cl-comb-${cb.id}">Combustible: <b>${cb.label}</b></div>`; }
    const r = kmOk ? ChecklistLib.itemsParaServicio(pautas, pautasMant, m.modelo, kmNum, frenosActivo) : null;
    if(r && r.modo === "hecho"){
      const hechos = m.hechos;
      const pt = ChecklistLib.pautaParaServicio(pautas, pautasMant, m.modelo, kmNum);
      if(pt){
        const cnt = { I:0, C:0, R:0 }; pt.filas.forEach(f=>{ if(cnt[f.code]!=null) cnt[f.code]++; });
        let sec = "";
        const filas = pt.filas.map(f=>{
          const h = f.sec !== sec ? `<div class="cl-psec">${escapeHtml(f.sec)}</div>` : ""; sec = f.sec;
          return h + `<div class="cl-prow"><span class="cl-pn">${escapeHtml(f.n)}</span><div class="cl-pname">${escapeHtml(f.name)}${f.detail ? `<small>${escapeHtml(f.detail)}</small>` : ""}</div><span class="cl-pa cl-pa-${f.code}">${f.accion}</span></div>`;
        }).join("");
        const notas = Object.keys(pt.notas).map(k=>`<div>${escapeHtml(k)} ${escapeHtml(pt.notas[k])}</div>`).join("");
        html += `<details class="cl-pauta"><summary>Pauta de mantenimiento ${(kmNum*1000).toLocaleString("es-CL")} km · ${pt.filas.length} puntos<span>${cnt.C} cambiar · ${cnt.I} inspeccionar · ${cnt.R} realizar</span></summary>
          <div class="cl-note" style="margin:4px 0 6px;">Guía de lo que se realiza en esta mantención (solo informativo).</div>${filas}
          ${pt.periodicos.length ? `<div class="cl-pfoot"><b>Controles periódicos:</b> ${pt.periodicos.map(escapeHtml).join(" · ")}</div>` : ""}
          ${notas ? `<div class="cl-pfoot">${notas}</div>` : ""}
          <div class="cl-pfoot">I: Inspeccionar, cambiar y/o corregir según sea necesario · C: Cambiar o reemplazar · R: Realizar</div></details>`;
      }
      html += `<div class="cl-note" style="margin:8px 0 4px;"><b>Repuestos e insumos a reemplazar</b> (ayuda):</div><ul class="cl-info">${r.requeridos.map(x=>`<li>${escapeHtml(x.item.n)}</li>`).join("")}</ul>`;
      html += `<label class="cl-item cl-hecho cl-pautaok ${marcarFaltantes && m.pautaOk !== true ? "falta" : ""}"><input type="checkbox" id="cl_pautaOk" ${m.pautaOk===true?"checked":""}><div><div class="cl-name">Pauta de mantenimiento ${(kmNum*1000).toLocaleString("es-CL")} km realizada</div><div class="cl-det">Marca cuando hayas completado la pauta</div></div></label>`;
      const obsL = Array.isArray(m.obsPauta) ? m.obsPauta : [];
      html += `<div class="cl-field"><label>Observaciones de la pauta (opcional)</label>
        <select id="cl_obsN"><option value="">General (sin ítem)</option>${pt ? pt.filas.map(f=>`<option value="${f.n}">${f.n}. ${escapeHtml(f.name.slice(0,48))}</option>`).join("") : ""}</select>
        <div class="cl-row" style="margin-top:6px;"><input id="cl_obsT" maxlength="300" placeholder="Escribe la observación"><button type="button" class="cl-nuevo" id="cl_obsAdd">Agregar</button></div>
        ${obsL.map((o,i)=>`<div class="cl-obsit"><span><b>${o.n ? "Ítem " + escapeHtml(o.n) : "General"}:</b> ${escapeHtml(o.t)}</span><button type="button" data-obsdel="${i}" aria-label="Quitar">✕</button></div>`).join("")}</div>`;
      if(!r.requeridos.length) html += `<div class="cl-note">Esta mantención no tiene repuestos ni insumos en la pauta; solo mano de obra.</div>`;
    } else if(r && r.modo === "inspeccion"){
      html += `<div class="cl-note" style="margin:6px 0 8px;">Rev 15 días: solo inspección.</div>`;
      r.requeridos.forEach(x=>{
        const est = m.estados[x.key];
        const falta = marcarFaltantes && !est;
        const botones = ["ok","atencion","urgente"].concat(x.naOk ? ["na"] : []);
        html += `<div class="cl-item ${falta ? "falta" : ""}">
          <div class="cl-name"><span class="cl-code">${escapeHtml(x.codigo)}</span>${escapeHtml(x.item.name)}</div>
          ${x.item.detail ? `<div class="cl-det">${escapeHtml(x.item.detail)}</div>` : ""}
          <div class="cl-btns">${botones.map(b=>`<button type="button" class="cl-btn ${b} ${est===b?"on":""}" data-key="${x.key}" data-st="${b}">${ST_LABEL[b]}</button>`).join("")}</div>
          ${(est==="atencion"||est==="urgente") ? `<input class="cl-obs" data-obs="${x.key}" placeholder="Observación (opcional)" value="${escapeHtml(m.obs[x.key]||"")}">` : ""}
        </div>`;
      });
      if(r.cubiertosFrenos.length) html += `<div class="cl-note">Frenos se registran en el check de frenos.</div>`;
    }
  }

  if(mantActiva && kmOk && !frenosForzado){
    html += `<label class="cl-toggle"><input type="checkbox" id="cl_tgFren" ${f.activo ? "checked" : ""}> Incluir check de frenos (opcional en este servicio)</label>`;
  }
  if(!mantActiva && !obligatorio){
    html += `<label class="cl-toggle"><input type="checkbox" id="cl_tgFren" ${f.activo ? "checked" : ""}> Incluir check de frenos</label>`;
  }
  if(frenosActivo){
    html += `<div class="cl-sub" id="frenoTop">Check de frenos, torque y neumáticos${frenosForzado ? "" : " (opcional)"}</div>`;
    const ref = null; // sin referencia de fábrica: el técnico mide y registra, no hay mínimos pre-cargados



    const todos = ChecklistLib.FRENOS_GRUPOS.reduce((a,g)=>a.concat(g.campos),[]);
    const campo = id => todos.find(c=>c.id===id);
    const unidades = FREN_UNIDADES.map(u=>Object.assign({}, u, { campos: u.ids.map(campo) }));
    const listo = u => u.campos.every(c=>c.opcional || String(f.valores[c.id]||"").trim());


    const u = unidades.find(x=>x.id===frenoVista);
    if(!u){
      const st = id => { const x = unidades.find(q=>q.id===id); return listo(x) ? "ok" : (marcarFaltantes ? "mal" : ""); };
      const hechas = unidades.filter(listo).length;
      html += `<div class="cl-note" style="margin:4px 0 6px;">Toca cada rueda, eje o la batería para completar sus datos. <b>${hechas} de ${unidades.length}</b> listos.</div>
        <svg viewBox="0 0 300 430" class="cl-car" role="img" aria-label="Vehículo">
          <rect x="82" y="22" width="136" height="386" rx="46" fill="#E9EAEE" stroke="#8A8D96" stroke-width="3"/>
          <path d="M104 118 Q150 96 196 118 L190 168 Q150 158 110 168 Z" fill="#B9C6D6" stroke="#8A8D96" stroke-width="2"/>
          <path d="M108 292 Q150 304 192 292 L198 338 Q150 352 102 338 Z" fill="#B9C6D6" stroke="#8A8D96" stroke-width="2"/>
          <rect x="102" y="178" width="96" height="104" rx="14" fill="#F6F7F9" stroke="#B3B6BE" stroke-width="2"/>
          <g class="cl-u ${st("ejeD")}" data-unit="ejeD"><rect x="104" y="72" width="92" height="30" rx="8"/><text x="150" y="92" text-anchor="middle">EJE DEL.</text></g>
          <g class="cl-u ${st("ejeT")}" data-unit="ejeT"><rect x="104" y="352" width="92" height="30" rx="8"/><text x="150" y="372" text-anchor="middle">EJE TRAS.</text></g>
          <g class="cl-u ${st("otros")}" data-unit="otros"><rect x="106" y="212" width="88" height="36" rx="8"/><text x="150" y="235" text-anchor="middle">BATERÍA</text></g>
          <g class="cl-u cl-w ${st("fl")}" data-unit="fl"><rect x="22" y="60" width="52" height="98" rx="12"/><text x="48" y="116" text-anchor="middle">DEL.</text><text x="48" y="130" text-anchor="middle">IZQ.</text></g>
          <g class="cl-u cl-w ${st("fr")}" data-unit="fr"><rect x="226" y="60" width="52" height="98" rx="12"/><text x="252" y="116" text-anchor="middle">DEL.</text><text x="252" y="130" text-anchor="middle">DER.</text></g>
          <g class="cl-u cl-w ${st("rl")}" data-unit="rl"><rect x="22" y="290" width="52" height="98" rx="12"/><text x="48" y="346" text-anchor="middle">TRAS.</text><text x="48" y="360" text-anchor="middle">IZQ.</text></g>
          <g class="cl-u cl-w ${st("rr")}" data-unit="rr"><rect x="226" y="290" width="52" height="98" rx="12"/><text x="252" y="346" text-anchor="middle">TRAS.</text><text x="252" y="360" text-anchor="middle">DER.</text></g>
        </svg>
        <div class="cl-leg"><span class="ok">✔ Completo</span><span>Pendiente</span></div>
        <img src="/images/frenos-apriete.png" class="cl-ref" alt="Secuencia de apriete"><div class="cl-note" style="text-align:center;">Recuerda el sentido de apriete de las tuercas</div>
        <div class="cl-note">(*) La duración de los componentes de freno depende de la forma de conducción, que difiere a los kilómetros recorridos.</div>
        <div class="cl-field"><label>Observaciones (opcional)</label><input data-fren-obs value="${escapeHtml(f.obs||"")}"></div>`;
    } else {
      html += `<div id="frenoPanel" class="cl-panel"><div class="cl-panel-hd"><b>${escapeHtml(u.titulo)}</b></div>`;
      if(u.id === "ejeD" || u.id === "ejeT") html += `<div style="display:flex;gap:6px;"><img src="/images/frenos-pastillas.png" class="cl-ref" alt="" style="flex:1;min-width:0;max-height:100px"><img src="/images/frenos-discos.png" class="cl-ref" alt="" style="flex:1;min-width:0;max-height:100px"></div>`;
      const esEje = u.id === "ejeD" || u.id === "ejeT";
      if(esEje) html += `<div class="cl-note">Mide el lado izquierdo: se copia solo al derecho. Si el derecho es distinto, corrígelo.</div>`;
      u.campos.forEach(c=>{
        const val = f.valores[c.id] || "";
        if(esEje){
          const esPas = c.id.indexOf("pas_") === 0, tras = u.id === "ejeT";
          const nom = esPas ? (tras ? "Pastillas / balatas" : "Pastillas") : (tras ? "Discos / tambores" : "Discos");
          const lado = c.id.endsWith("_i") ? "izquierdo" : "derecho";
          const vacio = marcarFaltantes && !val;
          html += `<div class="cl-field ${vacio ? "falta" : ""}"><label>${nom} ${lado} (mm)</label><input type="number" step="any" inputmode="decimal" data-fren="${c.id}" data-prev="${escapeHtml(val)}" value="${escapeHtml(val)}" placeholder="mm"></div>`;
          return;
        }
        const vacio = marcarFaltantes && !c.opcional && !val;
        let ctl = "";
        if(c.tipo === "mm" || c.tipo === "nm" || c.tipo === "km") ctl = `<input type="number" step="any" inputmode="decimal" data-fren="${c.id}" value="${escapeHtml(val)}" placeholder="${c.tipo === "km" ? "km" : c.tipo}">`;
        else if(c.tipo === "brm") ctl = `<div class="cl-seg">${[["B","Bueno"],["R","Regular"],["M","Malo"]].map(([k,t])=>`<button type="button" class="${val===k?"on":""}" data-frs="${c.id}" data-v="${k}">${t}</button>`).join("")}</div>`;
        else ctl = `<div class="cl-seg">${[["si","Sí"],["no","No"]].map(([k,t])=>`<button type="button" class="${val===k?"on":""}" data-frs="${c.id}" data-v="${k}">${t}</button>`).join("")}</div>`;
        const lt = c.lim ? ChecklistLib.frenosLimiteTexto(ref, c) : "";
        const al = c.lim ? ChecklistLib.frenosAlerta(ref, c, val) : "";
        html += `<div class="cl-field ${vacio ? "falta" : ""}"><label>${escapeHtml(c.label)}${lt ? ` <span class="cl-lim">· ${escapeHtml(lt)}</span>` : ""}</label>${ctl}${c.lim ? `<div class="cl-alerta" id="al_${c.id}">${escapeHtml(al)}</div>` : ""}</div>`;
      });
      if(u.id === "fl" || u.id === "fr" || u.id === "rl" || u.id === "rr") html += `<div class="cl-note">Grietas, cortes, globo y daño vienen en "No": cambia solo lo que encuentres.</div>`;
      if(u.id === "otros") html += `<div class="cl-field"><label>Comentario batería / alternador / otros (opcional)</label><textarea id="cl_batObs" rows="2" maxlength="200" placeholder="Ej: borne sulfatado, alternador con ruido">${escapeHtml(f.batObs||"")}</textarea></div>`;
      const iu = FREN_UNIDADES.findIndex(x=>x.id===u.id), sig = FREN_UNIDADES[iu+1];
      const esRueda = ["fl","fr","rl","rr"].includes(u.id);
      if(esRueda) html += `<button type="button" class="cl-all" id="cl_copiarProf">Copiar esta profundidad a las ruedas aún vacías</button><button type="button" class="cl-all" id="cl_copiarTorque">Usar este torque en las otras ruedas</button><div class="cl-note">Después de copiar puedes editar cada rueda.</div>`;
      if(u.id === "otros") html += `<button type="button" class="cl-all" id="cl_batBueno">Batería y carga: todo Bueno</button>`;
      html += `<button type="button" class="cl-all cl-listo" id="cl_sigUnidad">${sig ? "Listo, siguiente: " + escapeHtml(sig.titulo.split(":")[0]) + " →" : "✔ Listo, volver al vehículo"}</button>`;
      html += `<button type="button" class="cl-all" id="cl_volverAuto">Volver al vehículo</button></div>`;
    }
  }

  const v = ChecklistLib.validar(pautas, pautasMant, ot.tipo, cl);
  html += `<div class="cl-prog" style="color:${v.ok ? "#0F5A38" : "#B8143C"}">${v.ok ? "✔ Check list completo" : v.faltan.map(escapeHtml).join("<br>")}</div>`;
  box.innerHTML = html;
  window.scrollTo(0, scrollY);

  const on = (id, ev, fn) => { const el = document.getElementById(id); if(el) el.addEventListener(ev, fn); };
  on("cl_tgMant", "change", e=>{ cl.mantencion.activo = e.target.checked; clGuardarBorrador(); renderChecklist(); });
  on("cl_tgFren", "change", e=>{ cl.frenos.activo = e.target.checked; clGuardarBorrador(); renderChecklist(); });
  on("cl_vtModelos", "click", e=>{ e.preventDefault(); verTodosModelos = true; renderChecklist(); });
  on("cl_vtRefs", "click", e=>{ e.preventDefault(); verTodasRefs = true; renderChecklist(); });
  on("cl_obsAdd", "click", ()=>{ const tx = document.getElementById("cl_obsT").value.trim(); if(!tx) return; if(!Array.isArray(cl.mantencion.obsPauta)) cl.mantencion.obsPauta = []; cl.mantencion.obsPauta.push({ n: document.getElementById("cl_obsN").value, t: tx }); clGuardarBorrador(); renderChecklist(); });
  box.querySelectorAll("[data-obsdel]").forEach(bt=>bt.addEventListener("click", ()=>{ cl.mantencion.obsPauta.splice(Number(bt.dataset.obsdel),1); clGuardarBorrador(); renderChecklist(); }));
  on("cl_pautaOk", "change", e=>{ cl.mantencion.pautaOk = e.target.checked; clGuardarBorrador(); renderChecklist(); });
  on("cl_modelo", "change", e=>{ Object.assign(cl.mantencion, { modelo:e.target.value, km:"", hechos:{}, estados:{}, obs:{}, pautaOk:false, obsPauta:[] }); clGuardarBorrador(); renderChecklist(); });
  on("cl_km", "change", e=>{ Object.assign(cl.mantencion, { km:e.target.value, hechos:{}, estados:{}, obs:{}, pautaOk:false, obsPauta:[] }); clGuardarBorrador(); renderChecklist(); });
  box.querySelectorAll(".cl-btn").forEach(b=>b.addEventListener("click", ()=>{
    cl.mantencion.estados[b.dataset.key] = b.dataset.st;
    if(b.dataset.st === "ok" || b.dataset.st === "na") delete cl.mantencion.obs[b.dataset.key];
    clGuardarBorrador(); renderChecklist();
  }));
  box.querySelectorAll("[data-obs]").forEach(i=>i.addEventListener("input", ()=>{ cl.mantencion.obs[i.dataset.obs] = i.value; clGuardarBorrador(); }));
  box.querySelectorAll("[data-unit]").forEach(g=>g.addEventListener("click", ()=>{
    frenoVista = g.dataset.unit;
    const un = FREN_UNIDADES.find(x=>x.id===frenoVista);
    if(["fl","fr","rl","rr"].includes(frenoVista)) ["gri_","cor_","glo_","dan_"].forEach(pf=>{ const id = pf + frenoVista; if(!cl.frenos.valores[id]) cl.frenos.valores[id] = "no"; });
    clGuardarBorrador(); renderChecklist(); const t = document.getElementById("frenoPanel"); if(t) t.scrollIntoView({block:"start"});
  }));
  const bo = document.getElementById("cl_batObs"); if(bo) bo.addEventListener("input", ()=>{ cl.frenos.batObs = bo.value; clGuardarBorrador(); });
  on("cl_sigUnidad", "click", ()=>{
    const iu = FREN_UNIDADES.findIndex(x=>x.id===frenoVista), sig = FREN_UNIDADES[iu+1];
    if(!sig){ frenoVista = null; renderChecklist(); const t = document.getElementById("frenoTop"); if(t) t.scrollIntoView({block:"start"}); return; }
    frenoVista = sig.id;
    if(["fl","fr","rl","rr"].includes(frenoVista)) ["gri_","cor_","glo_","dan_"].forEach(pf=>{ const id = pf + frenoVista; if(!cl.frenos.valores[id]) cl.frenos.valores[id] = "no"; });
    clGuardarBorrador(); renderChecklist(); const p = document.getElementById("frenoPanel"); if(p) p.scrollIntoView({block:"start"});
  });
  on("cl_copiarTorque", "click", ()=>{
    const v = cl.frenos.valores, o = frenoVista;
    if(!v["tin_"+o] || !v["tfi_"+o]){ alert("Primero escribe el torque inicial y final de esta rueda."); return; }
    ["fl","fr","rl","rr"].forEach(k=>{ if(k !== o){ v["tin_"+k] = v["tin_"+o]; v["tfi_"+k] = v["tfi_"+o]; } });
    clGuardarBorrador(); renderChecklist();
  });
  on("cl_copiarProf", "click", ()=>{
    const v = cl.frenos.valores, o = frenoVista;
    if(!v["neu_"+o]){ alert("Primero escribe la profundidad de esta rueda."); return; }
    ["fl","fr","rl","rr"].forEach(k=>{ if(k !== o && !v["neu_"+k]) v["neu_"+k] = v["neu_"+o]; });
    clGuardarBorrador(); renderChecklist();
  });
  box.querySelectorAll('[data-fren$="_i"]').forEach(i=>i.addEventListener("change", ()=>{
    const v = cl.frenos.valores, idD = i.dataset.fren.slice(0,-2) + "_d", prev = i.dataset.prev || "";
    if(!v[idD] || v[idD] === prev) v[idD] = i.value;
    i.dataset.prev = i.value; clGuardarBorrador(); renderChecklist();
  }));
  on("cl_batBueno", "click", ()=>{ const v = cl.frenos.valores; if(!v.bateria) v.bateria = "B"; if(!v.carga) v.carga = "B"; clGuardarBorrador(); renderChecklist(); });
  on("cl_volverAuto", "click", ()=>{ frenoVista = null; renderChecklist(); const t = document.getElementById("frenoTop"); if(t) t.scrollIntoView({block:"start"}); });
  const selRef = box.querySelector("[data-fren-ref]"); if(selRef) selRef.addEventListener("change", ()=>{ cl.frenos.valores.ref = selRef.value; clGuardarBorrador(); renderChecklist(); });
  box.querySelectorAll("[data-fren-std]").forEach(bt=>bt.addEventListener("click", ()=>{ cl.frenos.valores[bt.dataset.frenStd] = bt.dataset.std; clGuardarBorrador(); renderChecklist(); }));
  box.querySelectorAll("[data-frs]").forEach(bt=>bt.addEventListener("click", ()=>{ cl.frenos.valores[bt.dataset.frs] = bt.dataset.v; clGuardarBorrador(); renderChecklist(); }));
  box.querySelectorAll("[data-fren]").forEach(i=>i.addEventListener("input", ()=>{
    cl.frenos.valores[i.dataset.fren] = i.value; clGuardarBorrador();
    const campo = ChecklistLib.FRENOS_CAMPOS.concat(ChecklistLib.FRENOS_GRUPOS.reduce((a,g)=>a.concat(g.campos),[])).find(c=>c.id===i.dataset.fren);
    const alEl = document.getElementById("al_"+i.dataset.fren);
    if(alEl && campo) alEl.textContent = ChecklistLib.frenosAlerta(ChecklistLib.buscarRef(frenosRef, cl.frenos.valores.ref), campo, i.value);
    const p = box.querySelector(".cl-prog"); const vv = ChecklistLib.validar(pautas, pautasMant, ot.tipo, cl);
    p.style.color = vv.ok ? "#0F5A38" : "#B8143C"; p.innerHTML = vv.ok ? "✔ Check list completo" : vv.faltan.map(escapeHtml).join("<br>");
  }));
  const fo = box.querySelector("[data-fren-obs]"); if(fo) fo.addEventListener("input", ()=>{ cl.frenos.obs = fo.value; clGuardarBorrador(); });
}

// Check general (trabajos generales): opcional, semáforo en 9 sistemas + 3 recomendaciones.
function renderGeneral(box, marcarFaltantes){
  const scrollY = window.scrollY, g = cl.general;
  if(!cl.extras) cl.extras = {};
  const exAct = id => !!(cl.extras[id] && cl.extras[id].activo);
  const exDe = id => { if(!cl.extras[id]) cl.extras[id] = { activo:false, estados:{}, obs:"", rutaPor:"" }; return cl.extras[id]; };
  box.style.display = "block";
  let html = `<div class="cl-title"><span>Check list</span><span class="cl-tag opt">Opcional</span></div>
    <div class="cl-note" style="margin:2px 0 6px;">Elige cuál usar (uno, varios o ninguno):</div>
    <label class="cl-toggle"><input type="checkbox" id="cg_tg" ${g.activo ? "checked" : ""}> Check general (9 sistemas)</label>`;
  ChecklistLib.EXTRAS.forEach(e=>{ html += `<label class="cl-toggle"><input type="checkbox" data-extog="${e.id}" ${exAct(e.id) ? "checked" : ""}> ${escapeHtml(e.titulo)}</label>`; });
  if(g.activo){
    html += `<div class="cl-sub">Check general</div><div class="cl-note" style="margin:4px 0 8px;">✔ Buen estado · ▲ Desgaste normal a considerar · ✖ Requiere atención (impacta seguridad o funcionamiento)</div>`;
    html += `<button type="button" class="cl-all" id="cg_todoOk">Marcar sin respuesta como ✔ Buen estado</button>`;
    ChecklistLib.GENERAL_SISTEMAS.forEach(x=>{
      const est = g.estados[x.id], falta = marcarFaltantes && !est;
      html += `<div class="cl-item ${falta ? "falta" : ""}"><div class="cl-name">${escapeHtml(x.label)}</div>
        <div class="cl-btns">${["ok","atencion","urgente"].map(b=>`<button type="button" class="cl-btn ${b} ${est===b?"on":""}" data-gk="${x.id}" data-st="${b}">${ChecklistLib.GENERAL_ESTADOS[b]}</button>`).join("")}</div>
        ${(est==="atencion"||est==="urgente") ? `<input class="cl-obs" data-gobs="${x.id}" placeholder="Observación (opcional)" value="${escapeHtml(g.obs[x.id]||"")}">` : ""}</div>`;
    });
    ChecklistLib.GENERAL_RECS.forEach(x=>{
      html += `<div class="cl-field"><label>${escapeHtml(x.label)} <span class="cl-lim">· ${escapeHtml(x.sub)}</span></label><input data-grec="${x.id}" value="${escapeHtml(g.recs[x.id]||"")}"></div>`;
    });
  }
  ChecklistLib.EXTRAS.forEach(e=>{
    if(!exAct(e.id)) return;
    const x = exDe(e.id), items = ChecklistLib.extraItems(e), resp = items.filter(i=>ChecklistLib.EXTRA_ESTADOS[x.estados[i.key]]).length;
    html += `<div class="cl-sub">${escapeHtml(e.titulo)} · ${resp} de ${items.length}</div>
      <button type="button" class="cl-all" data-extodo="${e.id}">Marcar sin respuesta como ${escapeHtml(e.labels.B)}</button>${e.nota ? `<div class="cl-note">${escapeHtml(e.nota)}</div>` : ""}`;
    e.grupos.forEach(gr=>{
      html += `<div class="cl-note" style="margin:10px 0 2px;font-weight:800;">${escapeHtml(gr.t)}</div>`;
      gr.items.forEach(i=>{
        const est = x.estados[i.key], falta = marcarFaltantes && !i.opc && !est;
        html += `<div class="cl-item ${falta ? "falta" : ""}"><div class="cl-name">${escapeHtml(i.name)}</div>
          <div class="cl-btns">${[["B","ok",e.labels.B],["R","atencion",e.labels.R],["M","urgente",e.labels.M]].map(([k,c,tx])=>`<button type="button" class="cl-btn ${c} ${est===k?"on":""}" data-exk="${e.id}|${i.key}" data-exv="${k}">${tx}</button>`).join("")}</div></div>`;
      });
    });
    if(e.ruta) html += `<div class="cl-field"><label>Prueba de ruta hecha por (opcional)</label><input data-exruta="${e.id}" value="${escapeHtml(x.rutaPor||"")}"></div>`;
    html += `<div class="cl-field"><label>Observaciones (opcional)</label><textarea data-exobs="${e.id}" rows="3" maxlength="400">${escapeHtml(x.obs||"")}</textarea></div>`;
  });
  if(g.activo || ChecklistLib.EXTRAS.some(e=>exAct(e.id))){
    const v = ChecklistLib.validar(pautas, pautasMant, ot.tipo, cl);
    html += `<div class="cl-prog" style="color:${v.ok ? "#0F5A38" : "#B8143C"}">${v.ok ? "✔ Check list completo" : v.faltan.map(escapeHtml).join("<br>")}</div>`;
  }
  html += `<div class="cl-note" style="margin-top:10px;border:1px solid #C8102E;border-radius:8px;padding:6px 8px;">${escapeHtml(ChecklistLib.PISO_SEGURO)}</div>`;
  box.innerHTML = html;
  window.scrollTo(0, scrollY);
  document.getElementById("cg_tg").addEventListener("change", e=>{ cl.general.activo = e.target.checked; clGuardarBorrador(); renderChecklist(); });
  box.querySelectorAll("[data-extog]").forEach(c=>c.addEventListener("change", ()=>{ exDe(c.dataset.extog).activo = c.checked; clGuardarBorrador(); renderChecklist(); }));
  box.querySelectorAll("[data-extodo]").forEach(b=>b.addEventListener("click", ()=>{ const e = ChecklistLib.buscarExtra(b.dataset.extodo), x = exDe(e.id); ChecklistLib.extraItems(e).forEach(i=>{ if(!i.opc && !x.estados[i.key]) x.estados[i.key] = "B"; }); clGuardarBorrador(); renderChecklist(); }));
  box.querySelectorAll("[data-exk]").forEach(b=>b.addEventListener("click", ()=>{ const [id,key] = b.dataset.exk.split("|"); exDe(id).estados[key] = b.dataset.exv; clGuardarBorrador(); renderChecklist(); }));
  box.querySelectorAll("[data-exobs]").forEach(i=>i.addEventListener("input", ()=>{ exDe(i.dataset.exobs).obs = i.value; clGuardarBorrador(); }));
  box.querySelectorAll("[data-exruta]").forEach(i=>i.addEventListener("input", ()=>{ exDe(i.dataset.exruta).rutaPor = i.value; clGuardarBorrador(); }));
  const tok = document.getElementById("cg_todoOk"); if(tok) tok.addEventListener("click", ()=>{ ChecklistLib.GENERAL_SISTEMAS.forEach(x=>{ if(!cl.general.estados[x.id]) cl.general.estados[x.id] = "ok"; }); clGuardarBorrador(); renderChecklist(); });
  box.querySelectorAll("[data-gk]").forEach(b=>b.addEventListener("click", ()=>{
    cl.general.estados[b.dataset.gk] = b.dataset.st; if(b.dataset.st === "ok") delete cl.general.obs[b.dataset.gk];
    clGuardarBorrador(); renderChecklist();
  }));
  box.querySelectorAll("[data-gobs]").forEach(i=>i.addEventListener("input", ()=>{ cl.general.obs[i.dataset.gobs] = i.value; clGuardarBorrador(); }));
  box.querySelectorAll("[data-grec]").forEach(i=>i.addEventListener("input", ()=>{ cl.general.recs[i.dataset.grec] = i.value; clGuardarBorrador(); }));
}
