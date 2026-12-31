const $ = id => document.getElementById(id);
const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c]));
async function buscar(){
  const q = $("q").value.trim(); const msg = $("msg"), out = $("out");
  if(!q){ msg.className = "msg error"; msg.textContent = "Escribe el número de OT."; return; }
  msg.className = "msg"; msg.textContent = "Buscando…"; out.innerHTML = "";
  try{
    const res = await fetch("/api/checks/buscar?numero=" + encodeURIComponent(q));
    if(res.status === 401){ location.href = "/"; return; }
    const d = await res.json().catch(()=>({}));
    if(!res.ok) throw new Error(d.error || "No se pudo buscar");
    if(!d.resultados.length){ msg.textContent = "No hay check list guardados para esa OT."; return; }
    msg.textContent = d.resultados.length + (d.resultados.length === 1 ? " resultado" : " resultados");
    out.innerHTML = d.resultados.map(r => {
      const f = r.completadoAt ? new Date(r.completadoAt).toLocaleString("es-CL", { dateStyle:"short", timeStyle:"short" }) : "";
      const base = "/c/" + encodeURIComponent(r.id);
      const hojas = [r.docs.mant ? ["Pauta", "?doc=mant"] : null, r.docs.frenos ? ["Frenos", "?doc=frenos"] : null, r.docs.general ? ["Check general", "?doc=general"] : null, (r.docs.extras && r.docs.extras.length) ? ["Otros check list", "?doc=extras"] : null].filter(Boolean);
      return `<div class="res"><div class="top"><span class="ot">OT ${esc(r.numero)}</span>${r.eliminada ? '<span class="tag del">OT eliminada</span>' : ""}</div>
        <div class="cli">${esc(r.cliente)} · ${esc(r.patente)}</div>
        <div class="meta">${esc(r.sucursal)}${r.tecnico ? " · Técnico: " + esc(r.tecnico) : ""}${f ? " · " + f : ""}</div>
        <div class="acts">${hojas.length > 1 ? `<a class="main" target="_blank" href="${base}">Ver / imprimir todo</a>` : ""}${hojas.map(h => `<a target="_blank" href="${base}${h[1]}">${h[0]}</a>`).join("")}</div></div>`;
    }).join("");
  }catch(e){ msg.className = "msg error"; msg.textContent = e.message; }
}
$("go").addEventListener("click", buscar);
$("q").addEventListener("keydown", e => { if(e.key === "Enter") buscar(); });
$("q").focus();
