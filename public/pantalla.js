const STAGE_COLORS = ["#6B7280","#0F8A72","#EB0A1E","#B08900","#1D6FA5","#6B4FA0","#2E8FA6","#1E8A5F"];

function escapeHtml(s){
  return String(s).replace(/[&<>"']/g, c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
}

function getSucursalFromUrl(){
  return new URLSearchParams(location.search).get("sucursal") || "";
}

function actualizarReloj(){
  const el = document.getElementById("tvClock");
  if(el) el.textContent = new Date().toLocaleString("es-CL", { weekday:"long", day:"2-digit", month:"2-digit", hour:"2-digit", minute:"2-digit" });
}

async function mostrarPicker(sucursales){
  document.getElementById("tvScreen").style.display = "none";
  document.getElementById("pickerScreen").style.display = "block";
  document.getElementById("pickerButtons").innerHTML = sucursales.map(s =>
    `<button data-suc="${escapeHtml(s)}">${escapeHtml(s)}</button>`
  ).join("");
  document.querySelectorAll("[data-suc]").forEach(b=>{
    b.addEventListener("click", ()=>{
      const params = new URLSearchParams(location.search);
      params.set("sucursal", b.dataset.suc);
      location.search = params.toString();
    });
  });
}

function renderCitas(data){
  const tiposByValue = {};
  (data.tipos || []).forEach(t => tiposByValue[t.value] = t);
  const el = document.getElementById("tvCitasList");
  const citas = data.citas || [];
  if(citas.length === 0){
    el.innerHTML = `<div class="tv-citas-empty">Sin citas hoy</div>`;
    return;
  }
  const ahora = new Date();
  // Misma escala de 5 niveles que el tablero de escritorio: 45min tono suave, se intensifica
  // cada 15min, rojo pleno a la 1,5h, y "No-Show" a las 2h.
  const nivelAtrasoCita = (fechaHora, estado) => {
    if (estado !== "pendiente") return 0;
    const minutos = (ahora - new Date(fechaHora)) / 60000;
    if (minutos >= 120) return 5;
    if (minutos >= 90) return 4;
    if (minutos >= 75) return 3;
    if (minutos >= 60) return 2;
    if (minutos >= 45) return 1;
    return 0;
  };
  el.innerHTML = citas.map(c => {
    const tipo = tiposByValue[c.tipo];
    const hora = new Date(c.fechaHora).toLocaleTimeString("es-CL", { hour:"2-digit", minute:"2-digit" });
    // Misma prioridad que el tablero de escritorio: escala de atraso/no llegó > convertida >
    // cliente espera > prueba de ruta > sin color (pendiente, a tiempo).
    const nivel = nivelAtrasoCita(c.fechaHora, c.estado);
    const clase = c.estado === "no_show" ? " atraso5"
      : nivel > 0 ? ` atraso${nivel}`
      : c.estado === "convertida" ? " convertida"
      : c.clienteEspera ? " espera"
      : c.pruebaRuta ? " ruta"
      : "";
    return `
      <div class="tv-cita${clase}" style="border-left-color:${tipo ? "#"+tipo.color : "var(--border-strong)"}">
        <div class="hora">${hora}${c.unidadCampana ? `<span class="tv-campana" title="Unidad con campaña">C</span>` : ""}</div>
        <div class="cli">${escapeHtml(c.cliente || "Sin nombre")}</div>
        <div class="pat">${escapeHtml(c.patente || "")}</div>
      </div>`;
  }).join("");
}

function render(data){
  document.getElementById("pickerScreen").style.display = "none";
  document.getElementById("tvScreen").style.display = "flex";
  document.getElementById("tvSucursal").textContent = data.sucursal;

  renderCitas(data);

  const tiposByValue = {};
  (data.tipos || []).forEach(t => tiposByValue[t.value] = t);

  const maxEnColumna = Math.max(0, ...data.stages.map((s,idx)=> data.ots.filter(o=>o.etapa===idx).length));
  const board = document.getElementById("tvBoard");
  board.classList.remove("compact","ultra-compact");
  if(maxEnColumna > 12) board.classList.add("ultra-compact");
  else if(maxEnColumna > 6) board.classList.add("compact");

  board.innerHTML = data.stages.map((stage, idx) => {
    const items = data.ots.filter(o => o.etapa === idx);
    return `
      <div class="tv-col">
        <div class="tv-col-head"><span>${escapeHtml(stage)}</span><span>${items.length}</span></div>
        <div class="tv-col-bar" style="background:${STAGE_COLORS[idx]}"></div>
        <div class="tv-cards">
          ${items.length === 0 ? `<div class="tv-empty">Sin OT</div>` : items.map(o => {
            const tipo = tiposByValue[o.tipo];
            return `
              <div class="tv-card" style="border-left-color:${tipo ? "#"+tipo.color : "var(--border-strong)"}">
                <div class="ot">OT ${escapeHtml(o.numero)}</div>
                <div class="cli">${escapeHtml(o.cliente || "Sin cliente")}</div>
                <div class="mod">${escapeHtml(o.modelo || "")} ${o.patente ? "· " + escapeHtml(o.patente) : ""}</div>
              </div>`;
          }).join("")}
        </div>
      </div>`;
  }).join("");
}

async function cargar(){
  const sucursal = getSucursalFromUrl();
  if(!sucursal){
    try{
      const res = await fetch("/api/public/pantalla");
      const data = await res.json();
      mostrarPicker(data.sucursales || []);
    }catch(e){ /* silencioso */ }
    return;
  }
  try{
    const res = await fetch(`/api/public/pantalla?sucursal=${encodeURIComponent(sucursal)}`);
    const data = await res.json();
    if(!res.ok){
      mostrarPicker(data.sucursales || []);
      return;
    }
    render(data);
  }catch(e){ /* si falla, se mantiene lo último mostrado en pantalla */ }
}

actualizarReloj();
setInterval(actualizarReloj, 30000);
// Al abrir/recargar la página solo consulta si la sucursal está en horario de atención.
if(horarioDeTaller()) cargar();
else mostrarFueraDeHorario();
// Cada 60 s y SOLO en horario de atención de la sucursal (hora de Chile), para que la base de datos
// pueda "dormir" el resto del tiempo (noches y fines de semana). Minutos desde medianoche.
const HORARIOS_SUCURSAL = {
  "Summit Colón": { lj: [8*60, 18*60],       v: [8*60, 17*60] },
  "Matta":        { lj: [8*60, 18*60],       v: [8*60, 17*60] },
  "Rancagua":     { lj: [8*60+30, 18*60+30], v: [8*60+30, 17*60+30] },
  "Calama":       { lj: [8*60+30, 18*60+30], v: [8*60+30, 17*60+30] },
  "Antofagasta":  { lj: [8*60+30, 18*60+30], v: [8*60+30, 17*60+30] }
};
function horarioDeTaller(){
  const h = HORARIOS_SUCURSAL[getSucursalFromUrl()];
  if(!h) return true; // sin sucursal en el link: se muestra el selector, que no consulta datos
  const f = new Intl.DateTimeFormat("en-GB", { timeZone: "America/Santiago", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(new Date());
  const dia = { Sun:0, Mon:1, Tue:2, Wed:3, Thu:4, Fri:5, Sat:6 }[f.find(x=>x.type==="weekday").value];
  const min = (parseInt(f.find(x=>x.type==="hour").value, 10) % 24) * 60 + parseInt(f.find(x=>x.type==="minute").value, 10);
  if(dia < 1 || dia > 5) return false;
  const r = dia === 5 ? h.v : h.lj;
  return min >= r[0] && min < r[1];
}
setInterval(()=>{ if(horarioDeTaller()) cargar(); }, 60000);
// La pantalla queda encendida sin que nadie la toque — solo pide datos nuevos cada 20s, pero
// nunca vuelve a cargar el HTML/JS en sí. Si se publica una mejora mientras está prendida, se
// queda ejecutando la versión vieja indefinidamente. Por eso, cada 3 horas recarga la página
// completa (un parpadeo breve), así cualquier cambio nuevo llega solo, sin depender de que
// alguien la refresque a mano.
setInterval(()=>{ if(horarioDeTaller()) location.reload(); }, 3 * 60 * 60 * 1000);

function mostrarFueraDeHorario(){
  const tv = document.getElementById("tvScreen");
  if(!tv) return;
  document.getElementById("pickerScreen").style.display = "none";
  tv.style.display = "flex";
  document.getElementById("tvSucursal").textContent = getSucursalFromUrl() || "";
  const board = document.getElementById("tvBoard");
  if(!board.children.length) board.innerHTML = `<div style="padding:60px;text-align:center;font-size:24px;color:#9c9a94;grid-column:1/-1;width:100%;">Fuera de horario de atención — el tablero se actualiza solo al abrir el taller.</div>`;
}
