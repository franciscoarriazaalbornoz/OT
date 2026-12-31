const express = require("express");
const session = require("express-session");
const bcrypt = require("bcryptjs");
const path = require("path");
const { Pool } = require("pg");
const QRCode = require("qrcode");
const XLSX = require("xlsx");
const ExcelJS = require("exceljs");
const fs = require("fs");
const ChecklistLib = require("./public/checklist-lib.js");
// Pautas de mantención por km (Toyota) — archivo estático, no consulta la base de datos.
const PAUTAS = JSON.parse(fs.readFileSync(path.join(__dirname, "public", "pautas.json"), "utf8"));
// Pauta valorizada por modelo (la misma del cotizador): lo que se realiza en cada mantención de 10.000 a 200.000 km.
const PAUTAS_MANT = JSON.parse(fs.readFileSync(path.join(__dirname, "public", "pautas-mant.json"), "utf8"));

if (!process.env.DATABASE_URL) {
  console.error("Falta la variable de entorno DATABASE_URL (cadena de conexión a Postgres).");
  console.error("Ver README.md, sección 'Despliegue gratuito en la nube'.");
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL.includes('sslmode=disable') ? false : { rejectUnauthorized: false }
});

const STAGES = ["Recepción","Esperando asignación","En trabajo","Presupuesto/Aprobación","Repuestos","Control de calidad","Lavado","Entrega"];
const SUCURSALES = ["Summit Colón","Rancagua","Matta","Antofagasta","Calama"];
// "Rancagua DyP" es un valor de sucursal SOLO para OT — no es un local aparte con citas o
// usuarios propios. Comparte la agenda de Citas y los usuarios de "Rancagua".
const SUCURSALES_OT = [...SUCURSALES, "Rancagua DyP"];

// Qué valores de sucursal puede ver/editar en OT un usuario con esta sucursal asignada.
// Rancagua ve las dos; el resto solo la suya.
function sucursalesAccesibles(sucUsuario) {
  return sucUsuario === "Rancagua" ? ["Rancagua", "Rancagua DyP"] : [sucUsuario];
}
const ROLES = ["Recepción","Asesor de servicio","Mecánico","Repuestos","Control de calidad","Lavado y entrega","Jefe de taller","Torre de control","Administrador","Contact Center","Visita"];
// Solo estos roles pueden marcar/desmarcar el check de presupuesto (Administrador siempre puede, por diseño general de la app).
const ROLES_PPTO = ["Asesor de servicio", "Jefe de taller", "Torre de control", "Repuestos"];
// Solo estos roles pueden ver y gestionar Citas previas (Administrador siempre puede).
const ROLES_CITAS = ["Recepción", "Jefe de taller", "Torre de control", "Asesor de servicio", "Control de calidad"];
const TIPOS_TRABAJO = [
  { value: "mantencion", label: "Mantención", color: "EB0A1E" },
  { value: "general", label: "Trabajo general", color: "E8B400" },
  { value: "dyp", label: "DyP", color: "6B4FA0" },
  { value: "fir", label: "FIR", color: "181818" },
  { value: "garantia", label: "Garantía / Campaña / Primer servicio", color: "1E8A5F" },
];

function rowToUser(r) {
  return {
    id: r.id, username: r.username, passwordHash: r.password_hash,
    nombre: r.nombre, rol: r.rol, sucursal: r.sucursal || "",
    mustChangePassword: r.must_change_password
  };
}
function rowToOt(r) {
  return {
    id: r.id, numero: r.numero, patente: r.patente || "",
    fechaIngreso: r.fecha_ingreso ? new Date(r.fecha_ingreso).toISOString().slice(0,10) : "",
    fechaEntrega: r.fecha_entrega ? new Date(r.fecha_entrega).toISOString().slice(0,16) : "",
    cliente: r.cliente || "", modelo: r.modelo || "", sucursal: r.sucursal || "",
    etapa: r.etapa, responsable: r.responsable || "", prioridad: r.prioridad || "normal",
    tipo: r.tipo || "general",
    checkLavado: r.check_lavado === true,
    checkPptoRealizado: r.check_ppto_realizado === true,
    checkPptoAutorizado: r.check_ppto_autorizado === true,
    trabajoIniciadoAt: r.trabajo_iniciado_at ? new Date(r.trabajo_iniciado_at).toISOString() : null,
    tecnicoTrabajo: r.tecnico_trabajo || "",
    tieneChecklist: r.checklist != null,
    cono: r.cono || "",
    trabajoTerminadoAt: r.trabajo_terminado_at ? new Date(r.trabajo_terminado_at).toISOString() : null,
    notas: r.notas || "", creadoPor: r.creado_por || "",
    updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : ""
  };
}
function publicUser(u) {
  return { id: u.id, username: u.username, nombre: u.nombre, rol: u.rol, sucursal: u.sucursal, mustChangePassword: !!u.mustChangePassword, sucursalesAccesibles: sucursalesAccesibles(u.sucursal) };
}
function uid(prefix) { return prefix + "_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }

// Mantiene el orden visual de la OT: los campos de texto libre se guardan en mayúsculas.
// Nunca se aplica a campos de lista fija (sucursal, tipo, rol, etc.) para no romper su coincidencia.
function up(v) { return v === undefined || v === null ? v : String(v).toUpperCase(); }

// Helpers de días hábiles (lunes a viernes, sin calendario de feriados) para el cruce
// No-Show -> reactivación. Trabajan solo con la fecha (sin hora).
function soloFecha(d) {
  const x = new Date(d);
  return new Date(x.getFullYear(), x.getMonth(), x.getDate());
}
function sumarDiasHabiles(fechaBase, dias) {
  const d = soloFecha(fechaBase);
  let agregados = 0;
  while (agregados < dias) {
    d.setDate(d.getDate() + 1);
    const dow = d.getDay();
    if (dow !== 0 && dow !== 6) agregados++;
  }
  return d;
}
// Días hábiles contados estrictamente hacia adelante desde "desde" (exclusive) hasta "hasta"
// (inclusive). Si ambas fechas son el mismo día, devuelve 0.
function diasHabilesEntre(desde, hasta) {
  let d = soloFecha(desde);
  const fin = soloFecha(hasta);
  let dias = 0;
  while (d < fin) {
    d.setDate(d.getDate() + 1);
    const dow = d.getDay();
    if (dow !== 0 && dow !== 6) dias++;
  }
  return dias;
}

async function logCambioEtapa(otId, etapaAnterior, etapaNueva, actor, origen) {
  await pool.query(
    "INSERT INTO etapa_historial (id, ot_id, etapa_anterior, etapa_nueva, actor, origen, created_at) VALUES ($1,$2,$3,$4,$5,$6, now())",
    [uid("hist"), otId, etapaAnterior, etapaNueva, actor || "", origen]
  );
}

// Registra la unidad en la tabla independiente apenas la OT llega a la última etapa ("Entrega").
// No depende de que la OT siga existiendo después — así el reporte mensual no se pierde si
// alguien borra la OT del tablero más adelante.
async function registrarEntregaSiCorresponde(ot) {
  if (ot.etapa !== STAGES.length - 1) return;
  await pool.query(
    `INSERT INTO unidades_entregadas (id, ot_id, numero, patente, cliente, sucursal, tipo, tecnico, trabajo_iniciado_at, trabajo_terminado_at, fecha_entrega, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now(), now())
     ON CONFLICT (ot_id) DO UPDATE SET numero=$3, patente=$4, cliente=$5, sucursal=$6, tipo=$7, tecnico=$8, trabajo_iniciado_at=$9, trabajo_terminado_at=$10, fecha_entrega=now()`,
    [uid("entrega"), ot.id, ot.numero, ot.patente, ot.cliente, ot.sucursal, ot.tipo, ot.tecnicoTrabajo || "", ot.trabajoIniciadoAt || null, ot.trabajoTerminadoAt || null]
  );
}

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      nombre TEXT NOT NULL,
      rol TEXT NOT NULL,
      sucursal TEXT DEFAULT '',
      must_change_password BOOLEAN DEFAULT true
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ots (
      id TEXT PRIMARY KEY,
      numero TEXT NOT NULL,
      patente TEXT DEFAULT '',
      fecha_ingreso DATE,
      cliente TEXT DEFAULT '',
      modelo TEXT DEFAULT '',
      sucursal TEXT DEFAULT '',
      etapa INTEGER DEFAULT 0,
      responsable TEXT DEFAULT '',
      prioridad TEXT DEFAULT 'normal',
      notas TEXT DEFAULT '',
      creado_por TEXT DEFAULT '',
      updated_at TIMESTAMPTZ DEFAULT now()
    );
  `);
  // Migración: agrega la columna de fecha/hora de entrega si la tabla ya existía sin ella
  await pool.query(`ALTER TABLE ots ADD COLUMN IF NOT EXISTS fecha_entrega TIMESTAMPTZ;`);
  await pool.query(`ALTER TABLE ots ADD COLUMN IF NOT EXISTS tipo TEXT DEFAULT 'general';`);
  await pool.query(`ALTER TABLE ots ADD COLUMN IF NOT EXISTS check_lavado BOOLEAN DEFAULT false;`);
  await pool.query(`ALTER TABLE ots ADD COLUMN IF NOT EXISTS check_ppto_realizado BOOLEAN DEFAULT false;`);
  await pool.query(`ALTER TABLE ots ADD COLUMN IF NOT EXISTS check_ppto_autorizado BOOLEAN DEFAULT false;`);
  await pool.query(`ALTER TABLE ots ADD COLUMN IF NOT EXISTS trabajo_iniciado_at TIMESTAMPTZ;`);
  await pool.query(`ALTER TABLE ots ADD COLUMN IF NOT EXISTS tecnico_trabajo TEXT;`);
  await pool.query(`ALTER TABLE ots ADD COLUMN IF NOT EXISTS cono TEXT DEFAULT '';`);
  await pool.query(`ALTER TABLE ots ADD COLUMN IF NOT EXISTS trabajo_terminado_at TIMESTAMPTZ;`);
  await pool.query(`ALTER TABLE ots ADD COLUMN IF NOT EXISTS checklist JSONB;`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS etapa_historial (
      id TEXT PRIMARY KEY,
      ot_id TEXT NOT NULL REFERENCES ots(id) ON DELETE CASCADE,
      etapa_anterior INTEGER,
      etapa_nueva INTEGER NOT NULL,
      actor TEXT DEFAULT '',
      origen TEXT DEFAULT '',
      created_at TIMESTAMPTZ DEFAULT now()
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS citas (
      id TEXT PRIMARY KEY,
      patente TEXT DEFAULT '',
      cliente TEXT DEFAULT '',
      telefono TEXT DEFAULT '',
      modelo TEXT DEFAULT '',
      fecha_hora TIMESTAMPTZ NOT NULL,
      sucursal TEXT DEFAULT '',
      tipo TEXT DEFAULT 'general',
      estado TEXT DEFAULT 'pendiente',
      notas TEXT DEFAULT '',
      creado_por TEXT DEFAULT '',
      ot_id TEXT REFERENCES ots(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ DEFAULT now()
    );
  `);
  await pool.query(`ALTER TABLE citas ADD COLUMN IF NOT EXISTS cliente_espera BOOLEAN DEFAULT false;`);
  await pool.query(`ALTER TABLE citas ADD COLUMN IF NOT EXISTS prueba_ruta BOOLEAN DEFAULT false;`);
  await pool.query(`ALTER TABLE citas ADD COLUMN IF NOT EXISTS numero_cita TEXT DEFAULT '';`);
  await pool.query(`ALTER TABLE citas ADD COLUMN IF NOT EXISTS unidad_campana BOOLEAN DEFAULT false;`);
  // Único cuando viene informado (permite muchas citas con numero_cita vacío, como las creadas
  // a mano) — así se puede usar como identificador confiable para no duplicar al reimportar.
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS citas_numero_cita_uk ON citas (numero_cita) WHERE numero_cita <> '';`);
  // Tabla independiente (SIN relación de borrado en cascada con ots): registra cada unidad apenas
  // llega a "Entrega", para que el reporte mensual sobreviva aunque luego se borre la OT del tablero.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS unidades_entregadas (
      id TEXT PRIMARY KEY,
      ot_id TEXT UNIQUE,
      numero TEXT DEFAULT '',
      patente TEXT DEFAULT '',
      cliente TEXT DEFAULT '',
      sucursal TEXT DEFAULT '',
      tipo TEXT DEFAULT 'general',
      tecnico TEXT DEFAULT '',
      fecha_entrega TIMESTAMPTZ DEFAULT now(),
      created_at TIMESTAMPTZ DEFAULT now()
    );
  `);
  await pool.query(`ALTER TABLE unidades_entregadas ADD COLUMN IF NOT EXISTS tecnico TEXT DEFAULT '';`);
  await pool.query(`ALTER TABLE unidades_entregadas ADD COLUMN IF NOT EXISTS trabajo_iniciado_at TIMESTAMPTZ;`);
  await pool.query(`ALTER TABLE unidades_entregadas ADD COLUMN IF NOT EXISTS trabajo_terminado_at TIMESTAMPTZ;`);
  // Auditoría independiente (SIN relación con ots): registra quién borró cada OT y cuándo,
  // con una foto de cómo estaba justo antes de borrarse.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ots_eliminadas (
      id TEXT PRIMARY KEY,
      ot_id TEXT,
      numero TEXT DEFAULT '',
      patente TEXT DEFAULT '',
      cliente TEXT DEFAULT '',
      sucursal TEXT DEFAULT '',
      tipo TEXT DEFAULT 'general',
      etapa INTEGER,
      eliminado_por TEXT DEFAULT '',
      eliminado_en TIMESTAMPTZ DEFAULT now(),
      fecha_ingreso DATE
    );
  `);
  await pool.query(`ALTER TABLE ots_eliminadas ADD COLUMN IF NOT EXISTS fecha_ingreso DATE;`);
  // Copia del check list y de los datos de la OT al borrarla, para poder reimprimir los check después.
  await pool.query(`ALTER TABLE ots_eliminadas ADD COLUMN IF NOT EXISTS checklist JSONB;`);
  await pool.query(`ALTER TABLE ots_eliminadas ADD COLUMN IF NOT EXISTS snapshot JSONB;`);
  // Foto del usuario justo antes de borrarlo — para que el reporte de uso siga mostrando su
  // rol y sucursal aunque la cuenta ya no exista.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS usuarios_eliminados (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      username TEXT DEFAULT '',
      nombre TEXT DEFAULT '',
      rol TEXT DEFAULT '',
      sucursal TEXT DEFAULT '',
      eliminado_por TEXT DEFAULT '',
      eliminado_en TIMESTAMPTZ DEFAULT now()
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ot_fotos (
      id TEXT PRIMARY KEY,
      ot_id TEXT NOT NULL REFERENCES ots(id) ON DELETE CASCADE,
      data_url TEXT NOT NULL,
      creado_por TEXT DEFAULT '',
      created_at TIMESTAMPTZ DEFAULT now()
    );
  `);
  const { rows } = await pool.query("SELECT COUNT(*)::int AS n FROM users");
  if (rows[0].n === 0) {
    const hash = bcrypt.hashSync("summit2026", 10);
    await pool.query(
      `INSERT INTO users (id, username, password_hash, nombre, rol, sucursal, must_change_password)
       VALUES ($1,$2,$3,$4,$5,$6,true)`,
      ["u_admin", "admin", hash, "Administrador", "Administrador", ""]
    );
    console.log("Usuario inicial creado -> usuario: admin / clave: summit2026 (cámbiala apenas entres)");
  }

  // Migración de una sola vez por el rediseño de etapas: "Diagnóstico" (posición 1) desapareció
  // como etapa propia — las OT que quedaron ahí pasan a "En trabajo" (posición 4), ya que están
  // siendo atendidas. El resto de las posiciones no cambia de significado. Se ejecuta UNA sola
  // vez (marca en app_settings) — si no, cada reinicio del servidor movería mal cualquier OT
  // nueva que legítimamente esté en "Esperando asignación" (que ahora ocupa esa misma posición).
  const { rows: yaMigrado } = await pool.query("SELECT value FROM app_settings WHERE key='migracion_etapas_v1'");
  if (!yaMigrado[0]) {
    const migradas = await pool.query("UPDATE ots SET etapa=4 WHERE etapa=1");
    await pool.query("INSERT INTO app_settings (key, value) VALUES ('migracion_etapas_v1', 'ok') ON CONFLICT (key) DO NOTHING");
    if (migradas.rowCount > 0) console.log(`Migración de etapas: ${migradas.rowCount} OT movidas de Diagnóstico a En trabajo.`);
  }

  // Migración de una sola vez por el segundo rediseño: "En trabajo" se mueve de la posición 4 a
  // la posición 2 (justo después de "Esperando asignación"), y "Presupuesto/Aprobación" y
  // "Repuestos" se corren un lugar hacia atrás (2→3, 3→4). Es una permutación cíclica entre las
  // posiciones 2, 3 y 4 — se resuelve en una sola sentencia con CASE para no pisar valores a
  // medio camino. Recepción(0), Esperando asignación(1), Control de calidad(5), Lavado(6) y
  // Entrega(7) no cambian de posición. Misma lógica de marca en app_settings que la migración
  // anterior, para que no se repita en cada reinicio del servidor.
  const { rows: yaMigradoV2 } = await pool.query("SELECT value FROM app_settings WHERE key='migracion_etapas_v2'");
  if (!yaMigradoV2[0]) {
    const migradasV2 = await pool.query(
      "UPDATE ots SET etapa = CASE etapa WHEN 2 THEN 3 WHEN 3 THEN 4 WHEN 4 THEN 2 ELSE etapa END WHERE etapa IN (2,3,4)"
    );
    await pool.query("INSERT INTO app_settings (key, value) VALUES ('migracion_etapas_v2', 'ok') ON CONFLICT (key) DO NOTHING");
    if (migradasV2.rowCount > 0) console.log(`Migración de etapas v2: ${migradasV2.rowCount} OT reordenadas (En trabajo pasa a la posición 2).`);
  }
}

const app = express();
app.use(express.json({ limit: "6mb" }));
app.set("trust proxy", 1); // necesario en Render/Railway (detrás de proxy) para que la cookie de sesión funcione
app.use(session({
  secret: process.env.SESSION_SECRET || "cambia-este-secreto-en-produccion",
  resave: false,
  saveUninitialized: false,
  cookie: {
    maxAge: 1000 * 60 * 60 * 12,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax"
  }
}));

// --- Caché en memoria para bajar el consumo de Neon (cada consulta mantiene despierto el cómputo) ---
// Se vacía completa apenas ocurre cualquier escritura (POST/PUT/DELETE exitoso), así el tablero
// nunca muestra datos viejos tras un cambio hecho en la app; el TTL es solo un respaldo.
const CACHE_TTL_MS = 30 * 1000;
const cacheDatos = new Map();
function cacheGet(k) { const e = cacheDatos.get(k); return e && e.exp > Date.now() ? e.v : null; }
function cacheSet(k, v, ttl) { cacheDatos.set(k, { v, exp: Date.now() + (ttl || CACHE_TTL_MS) }); return v; }
function cacheLimpiar() { cacheDatos.clear(); }
app.use((req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS") {
    res.on("finish", cacheLimpiar);
  }
  next();
});

function requireAuth(req, res, next) {
  if (!req.session.userId) return res.status(401).json({ error: "No autenticado" });
  next();
}
async function requireAdmin(req, res, next) {
  const { rows } = await pool.query("SELECT * FROM users WHERE id=$1", [req.session.userId]);
  if (!rows[0] || rows[0].rol !== "Administrador") return res.status(403).json({ error: "Solo administradores" });
  next();
}

// Para el reporte de No-Show: además de Administrador, Contact Center también puede descargarlo
// (es de solo lectura en todo lo demás, pero este reporte puntual sí lo necesita).
async function requireAdminOContactCenter(req, res, next) {
  const { rows } = await pool.query("SELECT * FROM users WHERE id=$1", [req.session.userId]);
  if (!rows[0] || !["Administrador", "Contact Center", "Jefe de taller"].includes(rows[0].rol)) {
    return res.status(403).json({ error: "Solo Administrador, Contact Center o Jefe de taller" });
  }
  next();
}

// Para los 6 reportes: además de Administrador (que ve todas las sucursales), Jefe de taller
// también puede descargarlos — pero cada uno queda acotado a su propia sucursal (el filtrado
// real va dentro de cada endpoint, usando currentUserAccess; esto solo controla quién entra).
async function requireAdminOJefeTaller(req, res, next) {
  const { rows } = await pool.query("SELECT * FROM users WHERE id=$1", [req.session.userId]);
  if (!rows[0] || (rows[0].rol !== "Administrador" && rows[0].rol !== "Jefe de taller")) {
    return res.status(403).json({ error: "Solo Administrador o Jefe de taller" });
  }
  next();
}

// Devuelve { rol, sucursal, isAdmin } del usuario autenticado, o null si no existe.
// La sucursal asignada al usuario es mandante: define qué OT puede ver/tocar (salvo Administrador, que ve todo).
async function currentUserAccess(req) {
  const kUser = "acc:" + req.session.userId;
  const enCache = cacheGet(kUser);
  if (enCache) return enCache;
  const { rows } = await pool.query("SELECT rol, sucursal FROM users WHERE id=$1", [req.session.userId]);
  if (!rows[0]) return null;
  return cacheSet(kUser, calcularAcceso(rows), 60 * 1000);
}
function calcularAcceso(rows) {
  // "isAdmin" sigue siendo solo Administrador (puede crear/editar/borrar todo, exportar, importar).
  // "veTodasSucursales" también incluye a Contact Center: ve el tablero completo de OT y Citas
  // de todas las sucursales, pero SOLO para mirar — no puede modificar nada (eso se valida aparte
  // en cada endpoint de escritura).
  return {
    rol: rows[0].rol, sucursal: rows[0].sucursal, isAdmin: rows[0].rol === "Administrador",
    veTodasSucursales: rows[0].rol === "Administrador" || rows[0].rol === "Contact Center" || rows[0].rol === "Visita",
    sucursalesAccesibles: sucursalesAccesibles(rows[0].sucursal)
  };
}

// Verifica que el usuario autenticado tenga acceso a la sucursal de una OT puntual.
// Devuelve null si tiene acceso, o un objeto {status, error} listo para responder si no.
async function checkOtAccess(req, otId) {
  const acc = await currentUserAccess(req);
  if (!acc) return { status: 401, error: "No autenticado" };
  const { rows } = await pool.query("SELECT sucursal FROM ots WHERE id=$1", [otId]);
  if (!rows[0]) return { status: 404, error: "OT no encontrada" };
  if (!acc.veTodasSucursales && !acc.sucursalesAccesibles.includes(rows[0].sucursal)) {
    return { status: 403, error: "Esta OT pertenece a otra sucursal — no tienes acceso a ella" };
  }
  return null;
}

// Verifica que el usuario tenga el rol habilitado para Citas (Asesor de servicio, Jefe de
// taller o Administrador). Devuelve null si tiene acceso, o {status,error} si no.
async function checkCitasAccess(req) {
  const acc = await currentUserAccess(req);
  if (!acc) return { status: 401, error: "No autenticado" };
  if (!acc.isAdmin && !ROLES_CITAS.includes(acc.rol)) {
    return { status: 403, error: "Solo Recepción, Asesor de servicio, Control de calidad, Jefe de taller o Administrador pueden gestionar Citas." };
  }
  return null;
}

// Ver el tablero de Citas es más permisivo que gestionarlas: todos pueden verlo,
// salvo Mecánico y Lavado y entrega (su trabajo pasa por el QR del taller, no por Citas).
const ROLES_CITAS_SIN_VER = ["Mecánico", "Lavado y entrega"];
async function checkCitasVerAccess(req) {
  const acc = await currentUserAccess(req);
  if (!acc) return { status: 401, error: "No autenticado" };
  if (!acc.isAdmin && ROLES_CITAS_SIN_VER.includes(acc.rol)) {
    return { status: 403, error: "Tu rol no tiene acceso a Citas." };
  }
  return null;
}

// Si el usuario no es Administrador, deja solo las citas de SU propia sucursal — así, cuando
// el Excel trae varias sucursales mezcladas, cada secretaria importa únicamente lo suyo.
function filtrarCitasPorSucursal(citas, acc) {
  if (acc.isAdmin) return { citas, omitidasPorSucursal: 0 };
  const propias = citas.filter(c => (c.sucursal || "").trim().toLowerCase() === (acc.sucursal || "").trim().toLowerCase());
  return { citas: propias, omitidasPorSucursal: citas.length - propias.length };
}

// --- Autenticación ---
app.post("/api/login", async (req, res) => {
  const { username, password } = req.body || {};
  const { rows } = await pool.query("SELECT * FROM users WHERE username=$1", [(username || "").trim().toLowerCase()]);
  const user = rows[0] ? rowToUser(rows[0]) : null;
  if (!user || !bcrypt.compareSync(password || "", user.passwordHash)) {
    return res.status(401).json({ error: "Usuario o clave incorrectos" });
  }
  req.session.userId = user.id;
  res.json({ user: publicUser(user) });
});

app.post("/api/logout", (req, res) => { req.session.destroy(() => res.json({ ok: true })); });

app.get("/api/me", requireAuth, async (req, res) => {
  const { rows } = await pool.query("SELECT * FROM users WHERE id=$1", [req.session.userId]);
  if (!rows[0]) return res.status(401).json({ error: "No autenticado" });
  res.json({ user: publicUser(rowToUser(rows[0])), stages: STAGES, sucursales: SUCURSALES, sucursalesOt: SUCURSALES_OT, roles: ROLES, tipos: TIPOS_TRABAJO });
});

app.post("/api/change-password", requireAuth, async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  const { rows } = await pool.query("SELECT * FROM users WHERE id=$1", [req.session.userId]);
  const user = rows[0] ? rowToUser(rows[0]) : null;
  if (!user || !bcrypt.compareSync(currentPassword || "", user.passwordHash)) {
    return res.status(400).json({ error: "Clave actual incorrecta" });
  }
  if (!newPassword || newPassword.length < 6) {
    return res.status(400).json({ error: "La nueva clave debe tener al menos 6 caracteres" });
  }
  await pool.query("UPDATE users SET password_hash=$1, must_change_password=false WHERE id=$2",
    [bcrypt.hashSync(newPassword, 10), user.id]);
  res.json({ ok: true });
});

// --- Usuarios (administrador) ---
app.get("/api/users", requireAuth, requireAdmin, async (req, res) => {
  const { rows } = await pool.query("SELECT * FROM users ORDER BY nombre");
  res.json({ users: rows.map(r => publicUser(rowToUser(r))) });
});

app.post("/api/users", requireAuth, requireAdmin, async (req, res) => {
  const { username, nombre, rol, sucursal, password } = req.body || {};
  if (!username || !nombre || !rol || !password) return res.status(400).json({ error: "Faltan campos obligatorios" });
  const uname = username.trim().toLowerCase();
  const existing = await pool.query("SELECT id FROM users WHERE username=$1", [uname]);
  if (existing.rows[0]) return res.status(400).json({ error: "Ese usuario ya existe" });
  const newUser = {
    id: uid("u"), username: uname, passwordHash: bcrypt.hashSync(password, 10),
    nombre, rol, sucursal: sucursal || "", mustChangePassword: true
  };
  await pool.query(
    `INSERT INTO users (id, username, password_hash, nombre, rol, sucursal, must_change_password)
     VALUES ($1,$2,$3,$4,$5,$6,true)`,
    [newUser.id, newUser.username, newUser.passwordHash, newUser.nombre, newUser.rol, newUser.sucursal]
  );
  res.json({ user: publicUser(newUser) });
});

app.post("/api/users/importar-excel", requireAuth, requireAdmin, async (req, res) => {
  const { fileBase64 } = req.body || {};
  if (!fileBase64) return res.status(400).json({ error: "Falta el archivo" });

  let rows;
  try {
    const base64Clean = fileBase64.includes(",") ? fileBase64.split(",")[1] : fileBase64;
    const buffer = Buffer.from(base64Clean, "base64");
    const wb = XLSX.read(buffer, { type: "buffer" });
    const sheet = wb.Sheets[wb.SheetNames[0]];
    rows = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: "" });
  } catch (e) {
    return res.status(400).json({ error: "No se pudo leer el archivo. ¿Es un Excel o CSV válido?" });
  }
  if (rows.length < 2) return res.status(400).json({ error: "El archivo no tiene filas de datos." });

  const colMap = mapearColumnas(rows[0], {
    usuario: ["usuario", "username", "nombre usuario"],
    nombre: ["nombre", "nombre completo"],
    rol: ["rol"],
    sucursal: ["sucursal"],
    clave: ["clave", "clave_inicial", "clave inicial", "password"]
  });

  let creados = 0, existentes = 0;
  const errores = [];

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (!row || row.every(c => c === "" || c === null || c === undefined)) continue;
    const get = (campo) => colMap[campo] !== undefined ? String(row[colMap[campo]] || "").trim() : "";

    const username = get("usuario").toLowerCase();
    const nombre = get("nombre");
    const rol = get("rol");
    const sucursal = get("sucursal");
    const clave = get("clave") || "taller2026";

    if (!username || !nombre) { errores.push(`Fila ${i+1}: falta usuario o nombre.`); continue; }
    if (!ROLES.includes(rol)) { errores.push(`Fila ${i+1} (${username}): rol "${rol}" no reconocido.`); continue; }
    if (sucursal && !SUCURSALES.includes(sucursal)) { errores.push(`Fila ${i+1} (${username}): sucursal "${sucursal}" no reconocida.`); continue; }

    const existing = await pool.query("SELECT id FROM users WHERE username=$1", [username]);
    if (existing.rows[0]) { existentes++; continue; }

    await pool.query(
      `INSERT INTO users (id, username, password_hash, nombre, rol, sucursal, must_change_password)
       VALUES ($1,$2,$3,$4,$5,$6,true)`,
      [uid("u"), username, bcrypt.hashSync(clave, 10), nombre, rol, sucursal || ""]
    );
    creados++;
  }

  res.json({ creados, existentes, totalFilas: rows.length - 1, errores });
});

app.delete("/api/users/:id", requireAuth, requireAdmin, async (req, res) => {
  if (req.params.id === req.session.userId) return res.status(400).json({ error: "No puedes eliminar tu propio usuario" });
  const { rows: existingRows } = await pool.query("SELECT * FROM users WHERE id=$1", [req.params.id]);
  if (existingRows[0]) {
    const u = existingRows[0];
    const { rows: adminRows } = await pool.query("SELECT nombre FROM users WHERE id=$1", [req.session.userId]);
    await pool.query(
      `INSERT INTO usuarios_eliminados (id, user_id, username, nombre, rol, sucursal, eliminado_por, eliminado_en)
       VALUES ($1,$2,$3,$4,$5,$6,$7, now())`,
      [uid("uelim"), u.id, u.username, u.nombre, u.rol, u.sucursal, adminRows[0] ? adminRows[0].nombre : ""]
    );
  }
  await pool.query("DELETE FROM users WHERE id=$1", [req.params.id]);
  res.json({ ok: true });
});

// --- OT ---
app.get("/api/ots", requireAuth, async (req, res) => {
  const acc = await currentUserAccess(req);
  if (!acc) return res.status(401).json({ error: "No autenticado" });
  const kOts = "ots:" + (acc.veTodasSucursales ? "*" : acc.sucursalesAccesibles.join("|"));
  const otsCache = cacheGet(kOts);
  if (otsCache) return res.json(otsCache);
  const { rows } = acc.veTodasSucursales
    ? await pool.query("SELECT * FROM ots ORDER BY updated_at DESC")
    : await pool.query("SELECT * FROM ots WHERE sucursal = ANY($1::text[]) ORDER BY updated_at DESC", [acc.sucursalesAccesibles]);

  // Una sola consulta extra para saber cuáles OT tienen fotos (en vez de una consulta por OT).
  const { rows: fotoCounts } = rows.length
    ? await pool.query("SELECT ot_id, COUNT(*)::int AS n FROM ot_fotos WHERE ot_id = ANY($1::text[]) GROUP BY ot_id", [rows.map(r=>r.id)])
    : { rows: [] };
  const conFotos = new Set(fotoCounts.filter(f => f.n > 0).map(f => f.ot_id));

  res.json(cacheSet(kOts, { ots: rows.map(r => ({ ...rowToOt(r), tieneFotos: conFotos.has(r.id) })) }));
});

// Excel descargable del tablero de OT tal como se está viendo — mismos filtros de sucursal,
// prioridad, tipo y búsqueda que el tablero en pantalla, para poder cotejar lo publicado. Solo
// para los roles que necesitan auditar el tablero completo (más allá de mirar la pantalla).
app.get("/api/ots/exportar-excel", requireAuth, async (req, res) => {
  const acc = await currentUserAccess(req);
  if (!acc) return res.status(401).json({ error: "No autenticado" });
  if (!["Jefe de taller", "Torre de control", "Administrador"].includes(acc.rol)) {
    return res.status(403).json({ error: "Tu rol no tiene acceso a exportar el tablero." });
  }
  const { rows } = acc.veTodasSucursales
    ? await pool.query("SELECT * FROM ots ORDER BY sucursal, etapa, updated_at DESC")
    : await pool.query("SELECT * FROM ots WHERE sucursal = ANY($1::text[]) ORDER BY etapa, updated_at DESC", [acc.sucursalesAccesibles]);

  const { sucursal, prioridad, tipo, busqueda } = req.query;
  const busquedaNorm = String(busqueda || "").trim().toUpperCase().replace(/-/g, "");
  const otsFiltradas = rows.map(rowToOt).filter(o => {
    if (sucursal && o.sucursal !== sucursal) return false;
    if (prioridad && o.prioridad !== prioridad) return false;
    if (tipo && o.tipo !== tipo) return false;
    if (busquedaNorm) {
      const patenteNorm = (o.patente || "").toUpperCase().replace(/-/g, "");
      const numeroNorm = (o.numero || "").toUpperCase();
      if (!patenteNorm.includes(busquedaNorm) && !numeroNorm.includes(busquedaNorm)) return false;
    }
    return true;
  });

  const tipoLabel = (v) => (TIPOS_TRABAJO.find(t => t.value === v) || {}).label || v;
  const diasEnTaller = (fechaIngreso) => {
    if (!fechaIngreso) return "";
    const d = new Date(String(fechaIngreso).slice(0,10) + "T00:00:00");
    return Math.floor((Date.now() - d.getTime()) / 86400000);
  };
  // Formato "OT-0" + los últimos 6 dígitos — para que calce con la numeración de Dynamics y sea
  // más fácil de ordenar/cruzar en Excel. Si el número tiene menos de 6 dígitos (una OT creada a
  // mano, ej. "45213"), se rellena con ceros a la izquierda en vez de dejarlo corto.
  const otFormatoDynamics = (numero) => {
    const digitos = String(numero || "").replace(/\D/g, "");
    if (!digitos) return "";
    return "OT-0" + digitos.slice(-6).padStart(6, "0");
  };
  const aoa = [["Etapa", "N° OT", "N° OT Dynamics", "Cono", "Cliente", "Patente", "Modelo", "Tipo de trabajo", "Sucursal", "Prioridad", "Días en taller", "Presupuesto OK", "Lavado OK", "Fecha de entrega"]];
  otsFiltradas.forEach(o => {
    aoa.push([
      STAGES[o.etapa] || "", o.numero || "", otFormatoDynamics(o.numero), o.cono || "", o.cliente || "", o.patente || "", o.modelo || "",
      tipoLabel(o.tipo), o.sucursal || "", o.prioridad === "alta" ? "Alta" : "Normal", diasEnTaller(o.fechaIngreso),
      o.checkPptoAutorizado ? "SI" : (o.checkPptoRealizado ? "Realizado" : "NO"), o.checkLavado ? "SI" : "NO",
      o.fechaEntrega ? new Date(o.fechaEntrega).toLocaleString("es-CL") : ""
    ]);
  });
  // --- Libro con ExcelJS (permite bordes, negrita y celdas combinadas, que SheetJS no escribe) ---
  const wb6 = new ExcelJS.Workbook();
  const wsT = wb6.addWorksheet("Tablero de OT");
  aoa.forEach((fila, i) => {
    const r = wsT.addRow(fila);
    if (i === 0) r.font = { bold: true };
  });
  wsT.columns.forEach((c, i) => { c.width = [16, 10, 16, 8, 30, 11, 18, 26, 16, 10, 12, 16, 12, 22][i] || 14; });
  wsT.views = [{ state: "frozen", ySplit: 1 }];

  // --- Hoja(s) "Inventario": mismo formato del archivo de referencia (formato inventario.xlsx) ---
  // Una hoja por sucursal presente en el filtro (el inventario del taller es por sucursal). Si
  // hay una sola, se llama simplemente "Inventario". Solo unidades que siguen en el taller
  // (se excluye la etapa "Entrega"). Leyenda de Tipo: 1 Mantención, 2 Trabajos Generales,
  // 3 Garantía de Fábrica, 4 Campaña, 5 Cía de Seguro, 6 Reclamo. DyP -> 5 y FIR -> 6.
  // "Trabajo": LISTO desde Control de calidad en adelante (o si la OT tiene término de trabajo
  // marcado); antes de eso EN PROCESO.
  const INV_TIPO_CODIGO = { mantencion: 1, general: 2, garantia: 3, dyp: 5, fir: 6 };
  const INV_LEYENDA = ["Mantencion", "Trabajos Generales", "Garantia de Fabrica", "Campaña", "Cia de Seguro", "Reclamo"];
  const ETAPA_CONTROL_CALIDAD = STAGES.indexOf("Control de calidad");
  const ETAPA_ENTREGA = STAGES.indexOf("Entrega");
  const fechaUTC = (iso) => iso ? new Date(String(iso).slice(0, 10) + "T00:00:00Z") : null;
  const fechaChile = (ts) => ts ? fechaUTC(new Date(ts).toLocaleDateString("en-CA", { timeZone: "America/Santiago" })) : null;
  const enTaller = otsFiltradas.filter(o => o.etapa !== ETAPA_ENTREGA);
  const sucursalesInv = [...new Set(enTaller.map(o => o.sucursal || "Sin sucursal"))].sort();
  if (sucursalesInv.length === 0) sucursalesInv.push(sucursal || (acc.sucursalesAccesibles && acc.sucursalesAccesibles[0]) || "");
  const borde = { top: { style: "thin" }, left: { style: "thin" }, bottom: { style: "thin" }, right: { style: "thin" } };
  const nombresUsados = new Set(["Tablero de OT"]);
  sucursalesInv.forEach(suc => {
    let nombre = sucursalesInv.length === 1 ? "Inventario" : ("Inventario " + suc);
    nombre = nombre.replace(/[\\/?*\[\]:]/g, "").slice(0, 31);
    while (nombresUsados.has(nombre)) nombre = nombre.slice(0, 28) + "_" + nombresUsados.size;
    nombresUsados.add(nombre);
    const ws = wb6.addWorksheet(nombre);
    ws.columns = [5.14, 11.86, 10.86, 15.43, 8.86, 19.71, 27.57, 36.43, 17, 17.43, 8, 2, 19.14].map(w => ({ width: w }));

    ws.mergeCells("A1:E1");
    ws.getCell("A1").value = "INVENTARIO DE UNIDADES";
    ws.getCell("F1").value = "Sucursal";
    ws.getCell("G1").value = suc;
    ws.getCell("H1").value = "Fecha";
    ws.mergeCells("I1:J1");
    ws.getCell("I1").value = { formula: "TODAY()", result: new Date() };
    ws.getCell("I1").numFmt = "dd-mm-yyyy";
    ["A1", "F1", "G1", "H1", "I1"].forEach(a => { ws.getCell(a).font = { bold: true, name: "Calibri", size: 11 }; });
    ws.getCell("A1").alignment = { horizontal: "center", vertical: "middle" };
    ws.getCell("F1").alignment = ws.getCell("G1").alignment = { horizontal: "left", vertical: "middle" };
    ws.getCell("H1").alignment = ws.getCell("I1").alignment = { horizontal: "center", vertical: "middle" };
    for (let c = 1; c <= 10; c++) ws.getCell(1, c).border = borde;

    const encabezados = ["N°", "Patente", "Ot", "F. de ingreso", "Tipo", "Trabajo", "Comentarios", "Cliente", "Fecha Término Reparación", "Fecha Estimada Entrega"];
    encabezados.forEach((t, i) => {
      const c = ws.getCell(2, i + 1);
      c.value = t;
      c.font = { bold: true, name: "Calibri", size: 10 };
      c.alignment = { horizontal: i === 5 ? "left" : "center", vertical: "middle", wrapText: true };
      c.border = borde;
    });
    ws.getRow(2).height = 25.5;
    ws.views = [{ state: "frozen", ySplit: 2 }];
    ws.pageSetup = { orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0 };

    const unidades = enTaller.filter(o => (o.sucursal || "Sin sucursal") === suc)
      .sort((a, b) => String(a.fechaIngreso).localeCompare(String(b.fechaIngreso)) || String(a.numero).localeCompare(String(b.numero)));
    const totalFilas = Math.max(66, unidades.length);
    for (let i = 0; i < totalFilas; i++) {
      const o = unidades[i];
      const fila = 3 + i;
      const digitos = o ? String(o.numero || "").replace(/\D/g, "") : "";
      const valores = [
        i + 1,
        o ? (o.patente || "") : "",
        o ? (digitos ? Number(digitos.slice(-6)) : (o.numero || "")) : "",
        o ? fechaUTC(o.fechaIngreso) : null,
        o ? (INV_TIPO_CODIGO[o.tipo] || "") : "",
        o ? ((o.etapa >= ETAPA_CONTROL_CALIDAD || o.trabajoTerminadoAt) ? "LISTO" : "EN PROCESO") : "",
        o ? String(o.notas || "").replace(/\s*[\r\n]+\s*/g, " ").trim() : "",
        o ? (o.cliente || "") : "",
        o ? fechaChile(o.trabajoTerminadoAt) : null,
        o ? fechaUTC(o.fechaEntrega) : null
      ];
      valores.forEach((v, j) => {
        const c = ws.getCell(fila, j + 1);
        c.value = v === "" ? null : v;
        c.font = { name: "Calibri", size: 10 };
        c.border = borde;
        const centrado = [1, 2, 3, 4, 8, 9].includes(j);
        c.alignment = { horizontal: j === 0 ? undefined : (centrado ? "center" : "left"), vertical: "middle" };
        if (j === 3 || j === 8 || j === 9) c.numFmt = "dd-mm-yyyy";
      });
    }

    // Leyenda de códigos de Tipo (columnas L:M, como en el formato de referencia)
    INV_LEYENDA.forEach((txt, i) => {
      const a = ws.getCell(3 + i, 12), b = ws.getCell(3 + i, 13);
      a.value = i + 1; b.value = txt;
      a.font = b.font = { name: "Calibri", size: 10 };
      a.border = b.border = borde;
    });
  });

  const buffer6 = await wb6.xlsx.writeBuffer();

  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="tablero-ot-${new Date().toISOString().slice(0,10)}.xlsx"`);
  res.send(Buffer.from(buffer6));
});

// Avisa si un número de OT ya está registrado — para que la app muestre una alerta mientras se
// está escribiendo, antes de guardar. No expone datos del cliente de otra sucursal, solo si
// existe y en cuál sucursal quedó, para no filtrar información entre sucursales.
app.get("/api/ots/existe-numero", requireAuth, async (req, res) => {
  const numero = String(req.query.numero || "").trim().toUpperCase();
  const excluirId = String(req.query.excluirId || "");
  if (!numero) return res.json({ existe: false });
  const { rows } = await pool.query(
    "SELECT sucursal, etapa FROM ots WHERE UPPER(numero)=$1 AND id <> $2 LIMIT 1",
    [numero, excluirId]
  );
  if (!rows[0]) return res.json({ existe: false });
  res.json({ existe: true, sucursal: rows[0].sucursal, etapa: STAGES[rows[0].etapa] || "" });
});

// Avisa si la patente ya tiene una OT ABIERTA (no en "Entrega") — para evitar crear una segunda
// OT para la misma unidad por error. El número de la OT que ya existe es, en la práctica, el
// mismo número con el que se identifica esa unidad en Dynamics (el equipo usa la misma
// numeración en ambos sistemas), así que mostrarlo ya responde "en qué OT de Dynamics" está.
app.get("/api/ots/existe-patente", requireAuth, async (req, res) => {
  const patente = up(String(req.query.patente || "").trim()).replace(/-/g, "");
  const excluirId = String(req.query.excluirId || "");
  if (!patente) return res.json({ existe: false });
  const idxEntrega = STAGES.indexOf("Entrega");
  const { rows } = await pool.query(
    "SELECT numero, sucursal, etapa FROM ots WHERE REPLACE(UPPER(patente),'-','')=$1 AND etapa <> $2 AND id <> $3 LIMIT 1",
    [patente, idxEntrega, excluirId]
  );
  if (!rows[0]) return res.json({ existe: false });
  res.json({ existe: true, numero: rows[0].numero, sucursal: rows[0].sucursal, etapa: STAGES[rows[0].etapa] || "" });
});

app.post("/api/ots", requireAuth, async (req, res) => {
  const b = req.body || {};
  if (!b.numero || !String(b.numero).trim()) return res.status(400).json({ error: "Falta el número de OT" });
  const acc = await currentUserAccess(req);
  if (!acc) return res.status(401).json({ error: "No autenticado" });
  if (["Contact Center","Visita"].includes(acc.rol)) return res.status(403).json({ error: "Tu perfil es de solo lectura — no puedes crear ni modificar OT." });
  const { rows: urows } = await pool.query("SELECT * FROM users WHERE id=$1", [req.session.userId]);
  const user = urows[0] ? rowToUser(urows[0]) : null;
  const id = uid("ot");

  // Si la patente tiene una cita pendiente agendada para HOY, la única forma de crear la OT es
  // convirtiendo esa cita (botón "Convertir en OT") — así no se pierde el número de cita ni el
  // resto de los datos que trae la cita, y no quedan dos caminos distintos para la misma unidad.
  // El flujo de conversión manda "desdeCitaId" para saltarse este bloqueo.
  const patenteNormNueva = up(String(b.patente || "").trim()).replace(/-/g, "");
  if (patenteNormNueva && !b.desdeCitaId) {
    const ahora = new Date();
    const fmtHoy = new Intl.DateTimeFormat("en-US", { timeZone: "America/Santiago", year: "numeric", month: "2-digit", day: "2-digit" });
    const partesHoy = fmtHoy.formatToParts(ahora).reduce((acc2, p) => { acc2[p.type] = p.value; return acc2; }, {});
    const inicioHoy = crearFechaChile(parseInt(partesHoy.year, 10), parseInt(partesHoy.month, 10) - 1, parseInt(partesHoy.day, 10), 0, 0);
    const finHoy = crearFechaChile(parseInt(partesHoy.year, 10), parseInt(partesHoy.month, 10) - 1, parseInt(partesHoy.day, 10), 23, 59);
    const { rows: citaHoyRows } = await pool.query(
      "SELECT id FROM citas WHERE REPLACE(UPPER(patente),'-','')=$1 AND estado='pendiente' AND fecha_hora >= $2 AND fecha_hora <= $3 LIMIT 1",
      [patenteNormNueva, inicioHoy, finHoy]
    );
    if (citaHoyRows[0]) {
      return res.status(400).json({ error: "Esta patente tiene una cita agendada para hoy — conviértela desde Citas en vez de crear la OT directamente.", citaId: citaHoyRows[0].id });
    }
  }

  const tipoFinal = TIPOS_TRABAJO.some(t=>t.value===b.tipo) ? b.tipo : "general";
  // Al crear la OT, si no se indica una etapa a propósito: DyP queda en "Recepción" (posición 0);
  // el resto de los tipos de trabajo parte directo en "Esperando asignación" (posición 1).
  const etapaPorDefecto = tipoFinal === "dyp" ? 0 : 1;
  const etapa = Number.isInteger(b.etapa) ? b.etapa : etapaPorDefecto;
  const fecha = b.fechaIngreso || new Date().toISOString().slice(0, 10);
  // La sucursal del usuario sigue siendo mandante: si no es Administrador, la OT queda dentro de
  // su propio conjunto de sucursales accesibles (para la mayoría, solo la suya; para Rancagua,
  // también Rancagua DyP si lo elige a propósito) — nunca en una sucursal ajena.
  const sucursalFinal = acc.isAdmin
    ? (b.sucursal || SUCURSALES_OT[0])
    : (acc.sucursalesAccesibles.includes(b.sucursal) ? b.sucursal : acc.sucursal);
  await pool.query(
    `INSERT INTO ots (id, numero, patente, fecha_ingreso, fecha_entrega, cliente, modelo, sucursal, etapa, responsable, prioridad, tipo, notas, creado_por, cono, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15, now())`,
    [id, up(String(b.numero).trim()), up(b.patente) || "", fecha, b.fechaEntrega || null, up(b.cliente) || "", up(b.modelo) || "",
     sucursalFinal, etapa, up(b.responsable) || "", b.prioridad === "alta" ? "alta" : "normal",
     tipoFinal,
     up(b.notas) || "", user ? user.nombre : "", up(String(b.cono || "").trim()).slice(0, 4)]
  );
  const { rows } = await pool.query("SELECT * FROM ots WHERE id=$1", [id]);
  await logCambioEtapa(id, null, etapa, user ? user.nombre : "", "creacion");
  await registrarEntregaSiCorresponde(rowToOt(rows[0]));
  res.json({ ot: rowToOt(rows[0]) });
});

app.put("/api/ots/:id", requireAuth, async (req, res) => {
  const acc = await currentUserAccess(req);
  if (!acc) return res.status(401).json({ error: "No autenticado" });
  if (["Contact Center","Visita"].includes(acc.rol)) return res.status(403).json({ error: "Tu perfil es de solo lectura — no puedes crear ni modificar OT." });
  const { rows: existingRows } = await pool.query("SELECT * FROM ots WHERE id=$1", [req.params.id]);
  if (!existingRows[0]) return res.status(404).json({ error: "OT no encontrada" });
  const existing = rowToOt(existingRows[0]);
  if (!acc.isAdmin && !acc.sucursalesAccesibles.includes(existing.sucursal)) {
    return res.status(403).json({ error: "Esta OT pertenece a otra sucursal — no tienes acceso a ella" });
  }
  const b = req.body || {};
  const merged = { ...existing, ...b };
  // Un usuario que no sea Administrador no puede mover la OT fuera de su conjunto de sucursales
  // accesibles (para Rancagua, puede alternar libremente entre Rancagua y Rancagua DyP).
  if (!acc.isAdmin && !acc.sucursalesAccesibles.includes(merged.sucursal)) merged.sucursal = acc.sucursal;
  // El check de presupuesto solo lo puede marcar/desmarcar Asesor de servicio, Jefe de taller,
  // Repuestos o Administrador — cualquier otro rol que envíe un cambio ahí queda ignorado,
  // sin afectar el resto de los campos que sí haya editado.
  if (!acc.isAdmin && !ROLES_PPTO.includes(acc.rol)) {
    merged.checkPptoRealizado = existing.checkPptoRealizado;
    merged.checkPptoAutorizado = existing.checkPptoAutorizado;
  }
  await pool.query(
    `UPDATE ots SET numero=$1, patente=$2, fecha_ingreso=$3, fecha_entrega=$4, cliente=$5, modelo=$6, sucursal=$7,
     etapa=$8, responsable=$9, prioridad=$10, tipo=$11, notas=$12, check_lavado=$13,
     check_ppto_realizado=$14, check_ppto_autorizado=$15, cono=$16, updated_at=now() WHERE id=$17`,
    [up(merged.numero), up(merged.patente), merged.fechaIngreso || null, merged.fechaEntrega || null, up(merged.cliente), up(merged.modelo),
     merged.sucursal, merged.etapa, up(merged.responsable), merged.prioridad,
     TIPOS_TRABAJO.some(t=>t.value===merged.tipo) ? merged.tipo : "general",
     up(merged.notas), merged.checkLavado === true,
     merged.checkPptoRealizado === true, merged.checkPptoAutorizado === true, up(String(merged.cono || "").trim()).slice(0, 4), req.params.id]
  );
  const { rows } = await pool.query("SELECT * FROM ots WHERE id=$1", [req.params.id]);
  if (merged.etapa !== existing.etapa) {
    const { rows: urows } = await pool.query("SELECT nombre FROM users WHERE id=$1", [req.session.userId]);
    await logCambioEtapa(req.params.id, existing.etapa, merged.etapa, urows[0] ? urows[0].nombre : "", "escritorio");
    await registrarEntregaSiCorresponde(rowToOt(rows[0]));
  }
  res.json({ ot: rowToOt(rows[0]) });
});

app.delete("/api/ots/:id", requireAuth, async (req, res) => {
  const acc = await currentUserAccess(req);
  if (!acc) return res.status(401).json({ error: "No autenticado" });
  if (["Contact Center","Visita"].includes(acc.rol)) return res.status(403).json({ error: "Tu perfil es de solo lectura — no puedes eliminar OT." });
  const { rows: existingRows } = await pool.query("SELECT * FROM ots WHERE id=$1", [req.params.id]);
  if (existingRows[0] && !acc.isAdmin && !acc.sucursalesAccesibles.includes(existingRows[0].sucursal)) {
    return res.status(403).json({ error: "Esta OT pertenece a otra sucursal — no tienes acceso a ella" });
  }
  if (existingRows[0]) {
    const ot = rowToOt(existingRows[0]);
    const { rows: urows } = await pool.query("SELECT nombre FROM users WHERE id=$1", [req.session.userId]);
    await pool.query(
      `INSERT INTO ots_eliminadas (id, ot_id, numero, patente, cliente, sucursal, tipo, etapa, eliminado_por, eliminado_en, fecha_ingreso, checklist, snapshot)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, now(), $10, $11, $12)`,
      [uid("elim"), ot.id, ot.numero, ot.patente, ot.cliente, ot.sucursal, ot.tipo, ot.etapa, urows[0] ? urows[0].nombre : "", ot.fechaIngreso || null,
       existingRows[0].checklist ? JSON.stringify(existingRows[0].checklist) : null, existingRows[0].checklist ? JSON.stringify(ot) : null]
    );
  }
  await pool.query("DELETE FROM ots WHERE id=$1", [req.params.id]);
  res.json({ ok: true });
});

// --- Fotos por OT (máximo 4) ---
async function contarFotos(otId) {
  const { rows } = await pool.query("SELECT COUNT(*)::int AS n FROM ot_fotos WHERE ot_id=$1", [otId]);
  return rows[0].n;
}
function rowToFoto(r) {
  return { id: r.id, dataUrl: r.data_url, creadoPor: r.creado_por || "", createdAt: r.created_at };
}

app.get("/api/ots/:id/fotos", requireAuth, async (req, res) => {
  const denied = await checkOtAccess(req, req.params.id);
  if (denied) return res.status(denied.status).json({ error: denied.error });
  const { rows } = await pool.query("SELECT * FROM ot_fotos WHERE ot_id=$1 ORDER BY created_at", [req.params.id]);
  res.json({ fotos: rows.map(rowToFoto) });
});

app.post("/api/ots/:id/fotos", requireAuth, async (req, res) => {
  const denied = await checkOtAccess(req, req.params.id);
  if (denied) return res.status(denied.status).json({ error: denied.error });
  const acc = await currentUserAccess(req);
  if (["Contact Center","Visita"].includes(acc.rol)) return res.status(403).json({ error: "Tu perfil es de solo lectura — no puedes subir fotos." });
  const { dataUrl } = req.body || {};
  if (!dataUrl) return res.status(400).json({ error: "Falta la imagen" });
  if ((await contarFotos(req.params.id)) >= 4) return res.status(400).json({ error: "Ya hay 4 fotos en esta OT (máximo permitido)" });
  const { rows: urows } = await pool.query("SELECT nombre FROM users WHERE id=$1", [req.session.userId]);
  const id = uid("foto");
  await pool.query(
    "INSERT INTO ot_fotos (id, ot_id, data_url, creado_por, created_at) VALUES ($1,$2,$3,$4,now())",
    [id, req.params.id, dataUrl, urows[0] ? urows[0].nombre : ""]
  );
  res.json({ foto: { id, dataUrl } });
});

app.delete("/api/ots/:id/fotos/:fotoId", requireAuth, async (req, res) => {
  const denied = await checkOtAccess(req, req.params.id);
  if (denied) return res.status(denied.status).json({ error: denied.error });
  const acc = await currentUserAccess(req);
  if (["Contact Center","Visita"].includes(acc.rol)) return res.status(403).json({ error: "Tu perfil es de solo lectura — no puedes eliminar fotos." });
  await pool.query("DELETE FROM ot_fotos WHERE id=$1 AND ot_id=$2", [req.params.fotoId, req.params.id]);
  res.json({ ok: true });
});

function rowToCita(r) {
  return {
    id: r.id, patente: r.patente || "", cliente: r.cliente || "", telefono: r.telefono || "",
    modelo: r.modelo || "", fechaHora: r.fecha_hora ? new Date(r.fecha_hora).toISOString() : "",
    sucursal: r.sucursal || "", tipo: r.tipo || "general", estado: r.estado || "pendiente",
    clienteEspera: r.cliente_espera === true, pruebaRuta: r.prueba_ruta === true,
    numeroCita: r.numero_cita || "",
    unidadCampana: r.unidad_campana === true,
    notas: r.notas || "", creadoPor: r.creado_por || "", otId: r.ot_id || null
  };
}

// --- Sincronización de citas desde un Excel compartido (OneDrive/SharePoint) ---

function normalizarHeader(h) {
  return String(h || "").toLowerCase().trim()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, ""); // quita tildes
}

const HEADER_ALIASES = {
  fecha: ["fecha", "fecha cita", "fecha de cita", "fechacita"],
  hora: ["hora", "hora cita", "hora de cita"],
  fechaHora: ["fechahora", "fecha y hora", "fecha/hora"],
  patente: ["patente", "placa", "ppu"],
  cliente: ["cliente", "nombre", "nombre cliente", "nombre de cliente"],
  telefono: ["telefono", "fono", "celular", "contacto"],
  modelo: ["modelo", "vehiculo", "auto"],
  marca: ["marca"],
  sucursal: ["sucursal"],
  tipo: ["tipo", "tipo de trabajo", "tipotrabajo", "descripcion", "descripcion trabajo"],
  notas: ["notas", "observaciones", "comentarios"],
  esperaCliente: ["lo espera", "espera", "cliente espera", "cliente lo espera"],
  fir: ["fir"],
  pruebaRuta: ["ruta", "prueba de ruta", "prueba ruta"],
  numeroCita: ["n° cita", "n cita", "nro cita", "numero cita", "número de cita"],
  unidadCampana: ["unidad con campaña", "unidad con campana", "unidad campaña", "unidad campana", "campaña", "campana"],
  fechaReagenda: ["fecha reagenda"],
  horaReagenda: ["hora reagenda"]
};

// Interpreta valores tipo "SI"/"NO" (o variantes) de columnas booleanas del Excel.
function esSi(v) {
  const norm = normalizarHeader(v);
  return norm === "si" || norm === "x" || norm === "1" || norm === "true" || norm === "yes";
}

// Traduce texto libre de la columna "Descripción" (o similar) al tipo de trabajo interno.
// Ej: "TRABAJO GENERAL" -> general, "MANTENCION" -> mantencion, "PRIMER SERVICIO" -> garantia.
function mapearTipoDesdeTexto(texto) {
  const norm = normalizarHeader(texto);
  if (!norm) return "general";
  if (norm.includes("mantenc")) return "mantencion";
  if (norm.includes("primer servicio") || norm.includes("garantia") || norm.includes("campana")) return "garantia";
  if (norm.includes("dyp") || norm.includes("desaboll") || norm.includes("pintura")) return "dyp";
  if (norm === "fir" || norm.includes(" fir") || norm.includes("fir ") || norm.startsWith("fir")) return "fir";
  return "general";
}

// Encuentra a qué sucursal conocida corresponde el nombre de una pestaña del Excel
// (ej: la pestaña "Colón" calza con nuestra sucursal "Summit Colón").
function nombreSucursalDesdeHoja(nombreHoja) {
  const norm = normalizarHeader(nombreHoja);
  return SUCURSALES.find(s => {
    const ns = normalizarHeader(s);
    return ns.includes(norm) || norm.includes(ns);
  }) || null;
}

function mapearColumnas(headerRow, aliases) {
  const aliasMap = aliases || HEADER_ALIASES;
  const map = {};
  headerRow.forEach((raw, idx) => {
    const norm = normalizarHeader(raw);
    for (const [campo, alias] of Object.entries(aliasMap)) {
      if (alias.includes(norm) && map[campo] === undefined) map[campo] = idx;
    }
  });
  return map;
}

// Construye la fecha/hora correcta en UTC a partir de una hora de RELOJ DE CHILE (America/Santiago),
// sin depender de en qué zona horaria esté corriendo el servidor (Render corre en UTC por defecto,
// así que construir la fecha "a la ingenua" con new Date(año,mes,dia,hh,mm) la deja mal — trata la
// hora de Chile como si ya fuera UTC). Respeta automáticamente el horario de verano/invierno chileno.
function crearFechaChile(anio, mes, dia, hh, mm) {
  const pruebaUTC = new Date(Date.UTC(anio, mes, dia, hh, mm, 0));
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Santiago", hour12: false,
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit"
  });
  const partes = fmt.formatToParts(pruebaUTC).reduce((acc, p) => { acc[p.type] = p.value; return acc; }, {});
  const horaChile = partes.hour === "24" ? 0 : parseInt(partes.hour, 10);
  const comoSiFueraUTC = Date.UTC(parseInt(partes.year,10), parseInt(partes.month,10)-1, parseInt(partes.day,10), horaChile, parseInt(partes.minute,10));
  const offsetMs = comoSiFueraUTC - pruebaUTC.getTime();
  return new Date(pruebaUTC.getTime() - offsetMs);
}

function excelDateToJSDate(v) {
  // xlsx con cellDates:true ya entrega Date de JS para celdas de fecha reales.
  if (v instanceof Date) return v;
  if (typeof v === "string" && v.trim()) {
    const s = v.trim();
    // Formato chileno escrito como texto: DD/MM/YYYY o D/M/YYYY.
    const m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (m) {
      const dia = parseInt(m[1], 10), mes = parseInt(m[2], 10), anio = parseInt(m[3], 10);
      if (mes >= 1 && mes <= 12 && dia >= 1 && dia <= 31) return new Date(anio, mes - 1, dia);
    }
    // Variante con guion, a veces con la hora pegada al final: DD-MM-YYYY o "DD-MM-YYYY HH:MM".
    const m2 = s.match(/^(\d{1,2})-(\d{1,2})-(\d{4})/);
    if (m2) {
      const dia = parseInt(m2[1], 10), mes = parseInt(m2[2], 10), anio = parseInt(m2[3], 10);
      if (mes >= 1 && mes <= 12 && dia >= 1 && dia <= 31) return new Date(anio, mes - 1, dia);
    }
    const d = new Date(s);
    if (!isNaN(d.getTime())) return d;
  }
  return null;
}

function excelHoraToHHMM(v) {
  if (v instanceof Date) {
    return String(v.getHours()).padStart(2,"0") + ":" + String(v.getMinutes()).padStart(2,"0");
  }
  if (typeof v === "number") { // fracción de día
    const totalMin = Math.round(v * 24 * 60);
    return String(Math.floor(totalMin/60)).padStart(2,"0") + ":" + String(totalMin%60).padStart(2,"0");
  }
  if (typeof v === "string" && /^\d{1,2}:\d{2}/.test(v.trim())) return v.trim().slice(0,5);
  return null;
}

function toDirectDownloadUrl(url) {
  // Convierte un link de OneDrive/SharePoint "para compartir" en uno de descarga directa.
  if (/1drv\.ms|onedrive\.live\.com/i.test(url)) {
    if (/[?&]download=1/.test(url)) return url;
    return url + (url.includes("?") ? "&" : "?") + "download=1";
  }
  if (/sharepoint\.com/i.test(url)) {
    if (/[?&]download=1/.test(url)) return url;
    return url + (url.includes("?") ? "&" : "?") + "download=1";
  }
  return url;
}

const MESES_ES = ["enero","febrero","marzo","abril","mayo","junio","julio","agosto","septiembre","octubre","noviembre","diciembre"];

// Corrige fechas nativas de Excel donde día y mes quedaron invertidos (pasa cuando quien
// cargó esos datos tenía el Excel en formato mes/día en vez de día/mes chileno). Solo actúa
// sobre celdas de fecha REAL de Excel (no texto, que ya se interpreta aparte como día/mes).
// Usa como referencia las fechas de esa misma pestaña que NO tienen ninguna ambigüedad posible
// (día > 12, así que no puede confundirse con un mes) y eran las más cercanas en la planilla —
// si el intercambio día/mes acerca más esa fila a su referencia más cercana, se intercambia;
// si no, se deja tal cual. Las filas sin ninguna ancla cercana no se tocan.
function corregirFechasAmbiguas(rows, idxFecha) {
  const anclas = [];
  const fechasDistintas = new Set();
  for (let i = 1; i < rows.length; i++) {
    const v = rows[i][idxFecha];
    if (v instanceof Date) {
      if (v.getDate() > 12) anclas.push({ pos: i, mes: v.getMonth() + 1 });
      fechasDistintas.add(`${v.getFullYear()}-${v.getMonth()}-${v.getDate()}`);
    }
  }

  // Si la pestaña NO tiene ninguna fecha sin ambigüedad (ningún día > 12) Y ADEMÁS hay varias
  // fechas distintas (un histórico real, con muchas citas repartidas en el tiempo), se asume
  // formato chileno día/mes por defecto en todas las fechas ambiguas — esto es lo que
  // confirmamos con el cliente para el caso de Rancagua. Pero si TODAS las filas comparten
  // exactamente la misma fecha (como pasa con "Detalle citas", que es un resumen de un solo
  // día), no hay nada que "corregir" — esa única fecha ya viene bien tal cual, y aplicar el
  // intercambio la movería a un día equivocado sin ninguna razón real para hacerlo.
  if (anclas.length === 0 && fechasDistintas.size > 1) {
    for (let i = 1; i < rows.length; i++) {
      const v = rows[i][idxFecha];
      if (!(v instanceof Date)) continue;
      const dia = v.getDate(), mes = v.getMonth() + 1;
      if (dia > 12 || mes > 12 || dia === mes) continue;
      rows[i][idxFecha] = new Date(v.getFullYear(), dia - 1, mes);
    }
    return;
  }
  if (anclas.length === 0) return; // una sola fecha compartida por todas las filas: se deja tal cual

  for (let i = 1; i < rows.length; i++) {
    const v = rows[i][idxFecha];
    if (!(v instanceof Date)) continue;
    const dia = v.getDate(), mes = v.getMonth() + 1;
    if (dia > 12 || mes > 12 || dia === mes) continue; // sin ambigüedad, o da igual

    let mejor = null, mejorDist = Infinity;
    for (const a of anclas) {
      const dist = Math.abs(a.pos - i);
      if (dist < mejorDist) { mejorDist = dist; mejor = a; }
    }
    if (!mejor) continue;

    const distCiclica = (a, b) => Math.min(Math.abs(a - b), 12 - Math.abs(a - b));
    const distOriginal = distCiclica(mes, mejor.mes);
    const distIntercambiada = distCiclica(dia, mejor.mes);
    if (distIntercambiada < distOriginal) {
      rows[i][idxFecha] = new Date(v.getFullYear(), dia - 1, mes);
    }
  }
}

function parsearFilasCitas(rows, colMap, sucursalFija) {
  const citas = [];
  const errores = [];

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (!row || row.every(c => c === "" || c === null || c === undefined)) continue;
    const get = (campo) => colMap[campo] !== undefined ? row[colMap[campo]] : "";

    // Fila divisoria de mes (ej: "MAYO" repetido en varias columnas, incluida a veces la de
    // cliente en vez de la de fecha) — se ignora en silencio, no es una cita real.
    const rawFecha = colMap.fecha !== undefined ? get("fecha") : null;
    const rawCliente = colMap.cliente !== undefined ? get("cliente") : null;
    const esDivisoria = (v) => typeof v === "string" && MESES_ES.includes(normalizarHeader(v));
    if (esDivisoria(rawFecha) || esDivisoria(rawCliente)) continue;
    if (typeof rawCliente === "string" && normalizarHeader(rawCliente).includes("sin agendamiento")) continue;

    let fechaHoraISO = null;
    let horaStrOriginal = "09:00";
    if (colMap.fechaHora !== undefined) {
      const d = excelDateToJSDate(get("fechaHora"));
      if (d) fechaHoraISO = d.toISOString();
    } else if (colMap.fecha !== undefined) {
      const fechaD = excelDateToJSDate(get("fecha"));
      const horaStr = colMap.hora !== undefined ? (excelHoraToHHMM(get("hora")) || "09:00") : "09:00";
      horaStrOriginal = horaStr;
      if (fechaD && horaStr) {
        const [hh, mm] = horaStr.split(":").map(Number);
        const combinado = crearFechaChile(fechaD.getFullYear(), fechaD.getMonth(), fechaD.getDate(), hh, mm);
        fechaHoraISO = combinado.toISOString();
      }
    }
    if (!fechaHoraISO) {
      // Filas divisorias tipo "ABRIL" / "MAYO" (rótulos de mes repetidos en varias columnas,
      // sin cliente ni patente real) se ignoran en silencio — no son citas reales.
      const tieneCliente = String(get("cliente") || "").trim() !== "";
      const tienePatente = String(get("patente") || "").trim() !== "";
      if (tieneCliente || tienePatente) errores.push(`Fila ${i+1}: no se pudo interpretar la fecha/hora.`);
      continue;
    }

    // Si la cita fue reagendada (columnas "Fecha reagenda" / "Hora reagenda"), esa es la fecha
    // real a usar de aquí en adelante — reemplaza a la fecha original de la cita, tal como
    // corresponde a una cita que efectivamente se movió a otro día/hora.
    if (colMap.fechaReagenda !== undefined) {
      const fechaReagendaD = excelDateToJSDate(get("fechaReagenda"));
      if (fechaReagendaD) {
        const horaReagendaStr = colMap.horaReagenda !== undefined
          ? (excelHoraToHHMM(get("horaReagenda")) || horaStrOriginal || "09:00")
          : (horaStrOriginal || "09:00");
        const [hhR, mmR] = horaReagendaStr.split(":").map(Number);
        fechaHoraISO = crearFechaChile(fechaReagendaD.getFullYear(), fechaReagendaD.getMonth(), fechaReagendaD.getDate(), hhR, mmR).toISOString();
      }
    }

    // Marca + Modelo combinados (ej: "TOYOTA" + "4RUNNER" -> "TOYOTA 4RUNNER").
    const marca = colMap.marca !== undefined ? String(get("marca") || "").trim() : "";
    const modeloRaw = String(get("modelo") || "").trim();
    const modeloFinal = [marca, modeloRaw].filter(Boolean).join(" ").trim();

    // Si la sucursal viene como columna explícita (ej. "Colón" en vez de "Summit Colón"), se
    // normaliza contra los nombres oficiales — la misma lógica que ya usamos para nombres de
    // pestaña — para que no quede guardada con un valor que no calza con ninguna sucursal real
    // y termine invisible en los filtros.
    const sucursalFinal = sucursalFija || (colMap.sucursal !== undefined
      ? (nombreSucursalDesdeHoja(String(get("sucursal") || "").trim()) || String(get("sucursal") || "").trim())
      : "");
    const tipoTexto = get("tipo");
    let tipoFinal = colMap.tipo !== undefined
      ? (TIPOS_TRABAJO.some(t => t.value === normalizarHeader(tipoTexto)) ? normalizarHeader(tipoTexto) : mapearTipoDesdeTexto(tipoTexto))
      : "general";
    // La columna FIR manda: si viene marcada "SI", el tipo de trabajo queda en FIR sin importar
    // lo que diga la Descripción — así, al convertir la cita en OT, ya sale con el borde negro.
    if (colMap.fir !== undefined && esSi(get("fir"))) tipoFinal = "fir";

    citas.push({
      fechaHora: fechaHoraISO,
      patente: String(get("patente") || "").trim(),
      cliente: String(get("cliente") || "").trim(),
      telefono: String(get("telefono") || "").trim(),
      modelo: modeloFinal,
      sucursal: sucursalFinal,
      tipo: tipoFinal,
      clienteEspera: colMap.esperaCliente !== undefined && esSi(get("esperaCliente")),
      pruebaRuta: colMap.pruebaRuta !== undefined && esSi(get("pruebaRuta")),
      numeroCita: colMap.numeroCita !== undefined ? String(get("numeroCita") || "").trim() : "",
      unidadCampana: colMap.unidadCampana !== undefined && esSi(get("unidadCampana")),
      notas: colMap.notas !== undefined ? String(get("notas") || "").trim() : ""
    });
  }
  return { citas, errores };
}

// Lee el Excel de citas soportando dos formatos:
//  1) Una sola hoja con columna "Sucursal" explícita por fila.
//  2) Una pestaña por sucursal, sin columna Sucursal (el nombre de la pestaña ES la sucursal) —
//     formato real usado por Grupo Summit. En este caso, un usuario que no sea Administrador
//     solo procesa la pestaña de SU propia sucursal; el resto de las pestañas se ignoran.
function parsearExcelBuffer(buffer, acc) {
  const wb = XLSX.read(buffer, { type: "buffer", cellDates: true });
  const resultado = { citas: [], errores: [], columnasDetectadas: [] };

  // Si el archivo trae una hoja "Detalle citas" (el resumen diario, con Sucursal y N° Cita ya
  // incluidos), se usa SOLO esa — es el formato preferido y más confiable. El resto de las
  // pestañas (por sucursal, o auxiliares como "Todas las citas"/"Agenda") se ignoran.
  const hojaDetalle = wb.SheetNames.find(n => normalizarHeader(n) === "detalle citas");
  const hojasAProcesar = hojaDetalle ? [hojaDetalle] : wb.SheetNames;

  for (const nombreHoja of hojasAProcesar) {
    const sheet = wb.Sheets[nombreHoja];
    const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: "" });
    if (rows.length < 2) continue;
    const colMap = mapearColumnas(rows[0]);
    if (Object.keys(colMap).length === 0) continue; // pestaña sin columnas reconocibles (ej. un resumen), se ignora

    let sucursalFija = null;
    if (colMap.sucursal === undefined) {
      sucursalFija = nombreSucursalDesdeHoja(nombreHoja);
      if (!sucursalFija) continue; // pestaña que no corresponde a ninguna sucursal conocida
      if (acc && !acc.isAdmin && sucursalFija !== acc.sucursal) continue; // no es la sucursal del usuario
    }

    if (colMap.fecha !== undefined) corregirFechasAmbiguas(rows, colMap.fecha);
    // La fecha de reagenda es distinta por cada fila (a diferencia de la fecha del día, que en
    // "Detalle citas" suele ser una sola para toda la hoja) — necesita su propia corrección de
    // ambigüedad día/mes, independiente de la columna de fecha principal.
    if (colMap.fechaReagenda !== undefined) corregirFechasAmbiguas(rows, colMap.fechaReagenda);

    const { citas, errores } = parsearFilasCitas(rows, colMap, sucursalFija);
    resultado.citas.push(...citas);
    resultado.errores.push(...errores.map(e => hojasAProcesar.length > 1 ? `[${nombreHoja}] ${e}` : e));
    resultado.columnasDetectadas = Object.keys(colMap);
  }

  if (resultado.citas.length === 0 && resultado.errores.length === 0) {
    const contexto = acc && !acc.isAdmin ? ` para tu sucursal (${acc.sucursal})` : "";
    resultado.errores.push(`No se encontraron citas reconocibles${contexto}. Pestañas del archivo: ${wb.SheetNames.join(", ")}`);
  }

  return resultado;
}

async function descargarYParsearExcel(url, acc) {
  const directUrl = toDirectDownloadUrl(url);
  const res = await fetch(directUrl, { redirect: "follow" });
  if (!res.ok) throw new Error(`No se pudo descargar el archivo (HTTP ${res.status}). Verifica que el link sea público ("cualquiera con el link puede ver").`);
  const buffer = Buffer.from(await res.arrayBuffer());
  return parsearExcelBuffer(buffer, acc);
}

// Aplica una lista de citas ya parseadas: crea las nuevas, actualiza las que ya existían
// (mismo criterio que la sincronización por link: patente + fecha/hora exacta).
async function upsertCitasParseadas(citas, actor) {
  if (citas.length === 0) return { creadas: 0, actualizadas: 0 };

  // 1) Dos consultas para saber cuáles ya existen (en vez de una consulta por cita).
  // El número de cita es único a nivel de TODA la tabla (sin importar la sucursal) — por eso su
  // búsqueda no se puede limitar a las sucursales del archivo que se está importando: si una
  // cita quedó guardada antes con una sucursal mal escrita (ej. "Colón" en vez de "Summit
  // Colón"), igual hay que encontrarla por su número para corregirla, no crear una fila nueva
  // que chocaría con el número ya existente.
  const sucursales = [...new Set(citas.map(c => c.sucursal || SUCURSALES[0]))];
  const numerosCitaBatch = [...new Set(citas.map(c => c.numeroCita).filter(Boolean))];
  const [porSucursal, porNumero] = await Promise.all([
    pool.query("SELECT id, patente, fecha_hora FROM citas WHERE sucursal = ANY($1::text[])", [sucursales]),
    numerosCitaBatch.length
      ? pool.query("SELECT id, numero_cita FROM citas WHERE numero_cita = ANY($1::text[])", [numerosCitaBatch])
      : { rows: [] }
  ]);
  // El número de cita (cuando el Excel lo trae) es el identificador más confiable — no depende
  // de que la fecha/hora quede exactamente igual entre una carga y otra. Si no viene número de
  // cita (por ejemplo, una cita creada a mano), se sigue usando patente + fecha/hora como antes.
  const mapaPorNumero = new Map(porNumero.rows.map(r => [r.numero_cita, r.id]));
  const mapaPorPatenteFecha = new Map();
  for (const r of porSucursal.rows) {
    const clave = `${(r.patente || "").toUpperCase()}|${new Date(r.fecha_hora).toISOString()}`;
    mapaPorPatenteFecha.set(clave, r.id);
  }
  const buscarExistente = (c) => {
    if (c.numeroCita && mapaPorNumero.has(c.numeroCita)) return mapaPorNumero.get(c.numeroCita);
    const clave = `${(c.patente || "").toUpperCase()}|${new Date(c.fechaHora).toISOString()}`;
    return mapaPorPatenteFecha.get(clave);
  };

  const aInsertarMapa = new Map();
  const aActualizar = [];
  for (const c of citas) {
    const idExistente = buscarExistente(c);
    const claveDedupe = c.numeroCita || `${(c.patente || "").toUpperCase()}|${new Date(c.fechaHora).toISOString()}`;
    if (idExistente) aActualizar.push({ ...c, id: idExistente });
    else aInsertarMapa.set(claveDedupe, c); // si el propio archivo repite la fila, se queda con la última
  }
  const aInsertar = [...aInsertarMapa.values()];

  // 2) Inserciones nuevas en bloques grandes (una sola sentencia INSERT por bloque de hasta 200 filas,
  // en vez de una sentencia por fila).
  const TAMANO_BLOQUE = 200;
  for (let i = 0; i < aInsertar.length; i += TAMANO_BLOQUE) {
    const bloque = aInsertar.slice(i, i + TAMANO_BLOQUE);
    const valores = [];
    const params = [];
    bloque.forEach((c, idx) => {
      const base = idx * 14;
      valores.push(`($${base+1},$${base+2},$${base+3},$${base+4},$${base+5},$${base+6},$${base+7},$${base+8},'pendiente',$${base+9},$${base+10},$${base+11},$${base+12},$${base+13},$${base+14}, now())`);
      params.push(uid("cita"), c.patente, c.cliente, c.telefono, c.modelo, c.fechaHora, c.sucursal || SUCURSALES[0], c.tipo, c.notas, actor + " (Excel)", c.clienteEspera === true, c.pruebaRuta === true, c.numeroCita || "", c.unidadCampana === true);
    });
    await pool.query(
      `INSERT INTO citas (id, patente, cliente, telefono, modelo, fecha_hora, sucursal, tipo, estado, notas, creado_por, cliente_espera, prueba_ruta, numero_cita, unidad_campana, created_at) VALUES ${valores.join(",")}`,
      params
    );
  }

  // 3) Actualizaciones en paralelo, con un límite de conexiones a la vez (en vez de una por una en fila).
  const CONCURRENCIA = 8;
  for (let i = 0; i < aActualizar.length; i += CONCURRENCIA) {
    const bloque = aActualizar.slice(i, i + CONCURRENCIA);
    await Promise.all(bloque.map(c =>
      pool.query(
        `UPDATE citas SET cliente=$1, telefono=$2, modelo=$3, sucursal=$4, tipo=$5, notas=$6, cliente_espera=$7, prueba_ruta=$8, fecha_hora=$9, numero_cita=COALESCE(NULLIF($10,''), numero_cita), unidad_campana=$11 WHERE id=$12`,
        [c.cliente, c.telefono, c.modelo, c.sucursal || SUCURSALES[0], c.tipo, c.notas, c.clienteEspera === true, c.pruebaRuta === true, c.fechaHora, c.numeroCita || "", c.unidadCampana === true, c.id]
      )
    ));
  }

  return { creadas: aInsertar.length, actualizadas: aActualizar.length };
}

app.get("/api/settings/citas-excel-url", requireAuth, requireAdmin, async (req, res) => {
  const { rows } = await pool.query("SELECT value FROM app_settings WHERE key='citas_excel_url'");
  res.json({ url: rows[0] ? rows[0].value : "" });
});

app.put("/api/settings/citas-excel-url", requireAuth, requireAdmin, async (req, res) => {
  const { url } = req.body || {};
  await pool.query(
    `INSERT INTO app_settings (key, value) VALUES ('citas_excel_url', $1)
     ON CONFLICT (key) DO UPDATE SET value=$1`,
    [url || ""]
  );
  res.json({ ok: true });
});

app.post("/api/citas/sincronizar", requireAuth, async (req, res) => {
  const denied = await checkCitasAccess(req);
  if (denied) return res.status(denied.status).json({ error: denied.error });
  const acc = await currentUserAccess(req);
  const { rows } = await pool.query("SELECT value FROM app_settings WHERE key='citas_excel_url'");
  const url = rows[0] ? rows[0].value : "";
  if (!url) return res.status(400).json({ error: "No hay un link de Excel configurado. Pídele a un administrador que lo configure." });

  let parsed;
  try {
    parsed = await descargarYParsearExcel(url, acc);
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }

  const { citas: citasFiltradas, omitidasPorSucursal } = filtrarCitasPorSucursal(parsed.citas, acc);
  const { rows: urows } = await pool.query("SELECT nombre FROM users WHERE id=$1", [req.session.userId]);
  const actor = urows[0] ? urows[0].nombre : "";
  const { creadas, actualizadas } = await upsertCitasParseadas(citasFiltradas, actor);

  res.json({ creadas, actualizadas, omitidasPorSucursal, totalFilas: parsed.citas.length, errores: parsed.errores, columnasDetectadas: parsed.columnasDetectadas });
});

app.post("/api/citas/importar-excel", requireAuth, async (req, res) => {
  const denied = await checkCitasAccess(req);
  if (denied) return res.status(denied.status).json({ error: denied.error });
  const acc = await currentUserAccess(req);
  const { fileBase64 } = req.body || {};
  if (!fileBase64) return res.status(400).json({ error: "Falta el archivo" });

  let parsed;
  try {
    const base64Clean = fileBase64.includes(",") ? fileBase64.split(",")[1] : fileBase64;
    const buffer = Buffer.from(base64Clean, "base64");
    parsed = parsearExcelBuffer(buffer, acc);
  } catch (e) {
    return res.status(400).json({ error: "No se pudo leer el archivo. ¿Es un Excel o CSV válido?" });
  }

  const { citas: citasFiltradas, omitidasPorSucursal } = filtrarCitasPorSucursal(parsed.citas, acc);
  const { rows: urows } = await pool.query("SELECT nombre FROM users WHERE id=$1", [req.session.userId]);
  const actor = urows[0] ? urows[0].nombre : "";
  const { creadas, actualizadas } = await upsertCitasParseadas(citasFiltradas, actor);

  res.json({ creadas, actualizadas, omitidasPorSucursal, totalFilas: parsed.citas.length, errores: parsed.errores, columnasDetectadas: parsed.columnasDetectadas });
});

app.get("/api/citas", requireAuth, async (req, res) => {
  await marcarNoShowSiHaceFalta();
  const denied = await checkCitasVerAccess(req);
  if (denied) return res.status(denied.status).json({ error: denied.error });
  const acc = await currentUserAccess(req);
  const { desde, hasta } = req.query;
  if (!desde || !hasta) return res.status(400).json({ error: "Faltan los parámetros desde/hasta" });
  const { rows } = acc.veTodasSucursales
    ? await pool.query("SELECT * FROM citas WHERE fecha_hora >= $1 AND fecha_hora < $2 ORDER BY fecha_hora", [desde, hasta])
    : await pool.query("SELECT * FROM citas WHERE fecha_hora >= $1 AND fecha_hora < $2 AND sucursal=$3 ORDER BY fecha_hora", [desde, hasta, acc.sucursal]);
  res.json({ citas: rows.map(rowToCita) });
});

app.post("/api/citas", requireAuth, async (req, res) => {
  const denied = await checkCitasAccess(req);
  if (denied) return res.status(denied.status).json({ error: denied.error });
  const acc = await currentUserAccess(req);
  const b = req.body || {};
  if (!b.fechaHora) return res.status(400).json({ error: "Falta la fecha y hora de la cita" });
  const { rows: urows } = await pool.query("SELECT nombre FROM users WHERE id=$1", [req.session.userId]);
  const id = uid("cita");
  const sucursalFinal = acc.isAdmin ? (b.sucursal || SUCURSALES[0]) : acc.sucursal;
  await pool.query(
    `INSERT INTO citas (id, patente, cliente, telefono, modelo, fecha_hora, sucursal, tipo, estado, notas, creado_por, cliente_espera, prueba_ruta, numero_cita, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'pendiente',$9,$10,$11,$12,$13, now())`,
    [id, b.patente || "", b.cliente || "", b.telefono || "", b.modelo || "", b.fechaHora,
     sucursalFinal, TIPOS_TRABAJO.some(t=>t.value===b.tipo) ? b.tipo : "general",
     b.notas || "", urows[0] ? urows[0].nombre : "", b.clienteEspera === true, b.pruebaRuta === true, ""]
  );
  const { rows } = await pool.query("SELECT * FROM citas WHERE id=$1", [id]);
  res.json({ cita: rowToCita(rows[0]) });
});

app.put("/api/citas/:id", requireAuth, async (req, res) => {
  const denied = await checkCitasAccess(req);
  if (denied) return res.status(denied.status).json({ error: denied.error });
  const acc = await currentUserAccess(req);
  const { rows: existingRows } = await pool.query("SELECT * FROM citas WHERE id=$1", [req.params.id]);
  if (!existingRows[0]) return res.status(404).json({ error: "Cita no encontrada" });
  const existing = rowToCita(existingRows[0]);
  if (!acc.isAdmin && existing.sucursal !== acc.sucursal) {
    return res.status(403).json({ error: "Esta cita pertenece a otra sucursal — no tienes acceso a ella" });
  }
  const b = req.body || {};
  const merged = { ...existing, ...b };
  if (!acc.isAdmin) merged.sucursal = acc.sucursal;
  await pool.query(
    `UPDATE citas SET patente=$1, cliente=$2, telefono=$3, modelo=$4, fecha_hora=$5, sucursal=$6, tipo=$7, estado=$8, notas=$9, ot_id=$10, cliente_espera=$11, prueba_ruta=$12 WHERE id=$13`,
    [merged.patente, merged.cliente, merged.telefono, merged.modelo, merged.fechaHora, merged.sucursal,
     TIPOS_TRABAJO.some(t=>t.value===merged.tipo) ? merged.tipo : "general",
     ["pendiente","convertida","no_show"].includes(merged.estado) ? merged.estado : "pendiente",
     merged.notas, merged.otId || null, merged.clienteEspera === true, merged.pruebaRuta === true, req.params.id]
  );
  const { rows } = await pool.query("SELECT * FROM citas WHERE id=$1", [req.params.id]);
  res.json({ cita: rowToCita(rows[0]) });
});

app.delete("/api/citas/:id", requireAuth, requireAdmin, async (req, res) => {
  await pool.query("DELETE FROM citas WHERE id=$1", [req.params.id]);
  res.json({ ok: true });
});

// Borrado masivo de citas — solo Administrador. Pensado para limpiar duplicados o partir de
// cero antes de una reimportación limpia. Si se manda ?sucursal=X, borra solo esa sucursal;
// si no, borra todas.
app.delete("/api/citas", requireAuth, requireAdmin, async (req, res) => {
  const { sucursal } = req.query;
  const { rowCount } = sucursal
    ? await pool.query("DELETE FROM citas WHERE sucursal=$1", [sucursal])
    : await pool.query("DELETE FROM citas");
  res.json({ ok: true, eliminadas: rowCount });
});

// --- Acceso por QR para técnicos (sin login, pensado para celular) ---
app.get("/api/ots/:id/qr", requireAuth, async (req, res) => {
  const denied = await checkOtAccess(req, req.params.id);
  if (denied) return res.status(denied.status).json({ error: denied.error });
  const { rows } = await pool.query("SELECT * FROM ots WHERE id=$1", [req.params.id]);
  if (!rows[0]) return res.status(404).json({ error: "OT no encontrada" });
  const ot = rowToOt(rows[0]);
  const url = `${req.protocol}://${req.get("host")}/t/${ot.id}`;
  try {
    const dataUrl = await QRCode.toDataURL(url, { margin: 1, width: 260 });
    res.json({ dataUrl, url, numero: ot.numero });
  } catch (e) {
    res.status(500).json({ error: "No se pudo generar el código QR" });
  }
});

app.get("/api/public/ot/:id", async (req, res) => {
  const { rows } = await pool.query("SELECT * FROM ots WHERE id=$1", [req.params.id]);
  if (!rows[0]) {
    // OT borrada: si tenía check list, se sigue pudiendo ver/reimprimir desde el archivo.
    const { rows: el } = await pool.query("SELECT checklist, snapshot FROM ots_eliminadas WHERE ot_id=$1 AND checklist IS NOT NULL ORDER BY eliminado_en DESC LIMIT 1", [req.params.id]);
    if (el[0] && el[0].snapshot) return res.json({ ot: el[0].snapshot, stages: STAGES, tipos: TIPOS_TRABAJO, fotos: [], checklist: el[0].checklist, eliminada: true });
    return res.status(404).json({ error: "Esta OT ya no existe o fue eliminada" });
  }
  const { rows: fotoRows } = await pool.query("SELECT * FROM ot_fotos WHERE ot_id=$1 ORDER BY created_at", [req.params.id]);
  res.json({ ot: rowToOt(rows[0]), stages: STAGES, tipos: TIPOS_TRABAJO, fotos: fotoRows.map(rowToFoto), checklist: rows[0].checklist || null });
});

app.post("/api/public/ot/:id/fotos", async (req, res) => {
  const { rows } = await pool.query("SELECT id FROM ots WHERE id=$1", [req.params.id]);
  if (!rows[0]) return res.status(404).json({ error: "Esta OT ya no existe o fue eliminada" });
  const { dataUrl, actorNombre } = req.body || {};
  if (!dataUrl) return res.status(400).json({ error: "Falta la imagen" });
  if ((await contarFotos(req.params.id)) >= 4) return res.status(400).json({ error: "Ya hay 4 fotos en esta OT (máximo permitido)" });
  const id = uid("foto");
  await pool.query(
    "INSERT INTO ot_fotos (id, ot_id, data_url, creado_por, created_at) VALUES ($1,$2,$3,$4,now())",
    [id, req.params.id, dataUrl, actorNombre || ""]
  );
  res.json({ foto: { id, dataUrl } });
});

app.delete("/api/public/ot/:id/fotos/:fotoId", async (req, res) => {
  await pool.query("DELETE FROM ot_fotos WHERE id=$1 AND ot_id=$2", [req.params.fotoId, req.params.id]);
  res.json({ ok: true });
});

app.get("/api/public/roster", async (req, res) => {
  const { sucursal, rol } = req.query;
  // El rol Administrador nunca aparece en esta lista pública, sin importar el filtro —
  // el "quién hizo el cambio" del taller es siempre una persona operativa, no la cuenta de gestión.

  // Sin filtros: comportamiento anterior (compatibilidad con otras pantallas que lo usen así).
  if (!sucursal && !rol) {
    const { rows } = await pool.query("SELECT nombre, rol FROM users WHERE rol<>'Administrador' ORDER BY nombre");
    return res.json({ roster: rows });
  }

  const condiciones = ["rol<>'Administrador'"];
  const params = [];
  if (sucursal) { params.push(sucursal); condiciones.push(`sucursal=$${params.length}`); }
  if (rol) { params.push(rol); condiciones.push(`rol=$${params.length}`); }
  const where = `WHERE ${condiciones.join(" AND ")}`;

  let { rows } = await pool.query(`SELECT nombre, rol FROM users ${where} ORDER BY nombre`, params);

  // Respaldo: si el filtro por rol+sucursal queda vacío (nadie de ese rol cargado en esa sucursal
  // todavía), no dejamos al técnico sin ninguna opción — mostramos toda la sucursal en su lugar
  // (sigue sin incluir al Administrador).
  if (rows.length === 0 && sucursal) {
    const fallback = await pool.query("SELECT nombre, rol FROM users WHERE sucursal=$1 AND rol<>'Administrador' ORDER BY nombre", [sucursal]);
    rows = fallback.rows;
  }

  res.json({ roster: rows });
});

app.put("/api/public/ot/:id/check-lavado", async (req, res) => {
  const { rows } = await pool.query("SELECT id FROM ots WHERE id=$1", [req.params.id]);
  if (!rows[0]) return res.status(404).json({ error: "Esta OT ya no existe o fue eliminada" });
  const { value } = req.body || {};
  await pool.query("UPDATE ots SET check_lavado=$1, updated_at=now() WHERE id=$2", [value === true, req.params.id]);
  const { rows: updated } = await pool.query("SELECT * FROM ots WHERE id=$1", [req.params.id]);
  res.json({ ot: rowToOt(updated[0]) });
});

app.put("/api/public/ot/:id/inicio-trabajo", async (req, res) => {
  const { rows } = await pool.query("SELECT * FROM ots WHERE id=$1", [req.params.id]);
  if (!rows[0]) return res.status(404).json({ error: "Esta OT ya no existe o fue eliminada" });
  const existing = rowToOt(rows[0]);
  const { actorNombre } = req.body || {};
  // El QR del técnico ahora es independiente de en qué etapa esté la OT — al dar inicio, la
  // etapa salta directo a "En trabajo" si todavía no estaba ahí (así el técnico no tiene que
  // preocuparse de mover la OT a mano antes de partir).
  const idxEnTrabajo = STAGES.indexOf("En trabajo");
  await pool.query(
    "UPDATE ots SET trabajo_iniciado_at=now(), trabajo_terminado_at=NULL, tecnico_trabajo=$1, etapa=$2, updated_at=now() WHERE id=$3",
    [actorNombre || "", idxEnTrabajo, req.params.id]
  );
  if (idxEnTrabajo !== existing.etapa) {
    await logCambioEtapa(req.params.id, existing.etapa, idxEnTrabajo, actorNombre || "", "tecnico");
  }
  const { rows: updated } = await pool.query("SELECT * FROM ots WHERE id=$1", [req.params.id]);
  res.json({ ot: rowToOt(updated[0]) });
});

app.put("/api/public/ot/:id/termino-trabajo", async (req, res) => {
  const { rows } = await pool.query("SELECT * FROM ots WHERE id=$1", [req.params.id]);
  if (!rows[0]) return res.status(404).json({ error: "Esta OT ya no existe o fue eliminada" });
  const existing = rowToOt(rows[0]);
  // Mínimo 10 minutos entre "Inicio" y "Término" — evita que se marquen ambos casi juntos sin
  // trabajo real de por medio. Se valida acá (no solo en el botón deshabilitado del celular) para
  // que no se pueda saltar llamando la API directo.
  const MINUTOS_MINIMOS_TRABAJO = 10;
  if (existing.trabajoIniciadoAt) {
    const minutosTranscurridos = (Date.now() - new Date(existing.trabajoIniciadoAt).getTime()) / 60000;
    if (minutosTranscurridos < MINUTOS_MINIMOS_TRABAJO) {
      const faltan = Math.ceil(MINUTOS_MINIMOS_TRABAJO - minutosTranscurridos);
      return res.status(400).json({ error: `Deben pasar al menos ${MINUTOS_MINIMOS_TRABAJO} minutos desde el inicio de trabajo — faltan ${faltan} min.` });
    }
  }
  const idxControlCalidad = STAGES.indexOf("Control de calidad");
  const { actorNombre, checklist } = req.body || {};
  // Check list del técnico: obligatorio en Mantención (frenos desde 10.000 km), opcional en
  // Trabajo general, no aplica al resto. Se valida acá para que no se pueda saltar llamando la API.
  const vCl = ChecklistLib.validar(PAUTAS, PAUTAS_MANT, existing.tipo, checklist);
  if (!vCl.ok) return res.status(400).json({ error: "Falta completar el check list: " + vCl.faltan.join(" · ") });
  let clGuardar = null;
  if (vCl.mantActiva || vCl.frenosActivo || vCl.generalActivo || (vCl.extrasActivos || []).length) {
    clGuardar = { ...ChecklistLib.sanitizar(PAUTAS, PAUTAS_MANT, checklist, vCl.mantActiva, vCl.frenosActivo, vCl.generalActivo, vCl.extrasActivos), tecnico: actorNombre || existing.tecnicoTrabajo || "", completadoAt: new Date().toISOString() };
  }
  await pool.query("UPDATE ots SET trabajo_terminado_at=now(), etapa=$1, checklist=COALESCE($3::jsonb, checklist), updated_at=now() WHERE id=$2", [idxControlCalidad, req.params.id, clGuardar ? JSON.stringify(clGuardar) : null]);
  if (idxControlCalidad !== existing.etapa) {
    await logCambioEtapa(req.params.id, existing.etapa, idxControlCalidad, actorNombre || existing.tecnicoTrabajo || "", "tecnico");
  }
  const { rows: updated } = await pool.query("SELECT * FROM ots WHERE id=$1", [req.params.id]);
  res.json({ ot: rowToOt(updated[0]) });
});

// Nota: el check de presupuesto NO tiene endpoint público de escritura a propósito.
// El técnico (QR sin login) solo puede VERLO — ya viaja incluido en GET /api/public/ot/:id.
// Marcarlo/desmarcarlo está restringido a Asesor de servicio, Jefe de taller, Repuestos y
// Administrador, únicamente desde la app de escritorio (con sesión), vía PUT /api/ots/:id.

app.put("/api/public/ot/:id/stage", async (req, res) => {
  const { rows } = await pool.query("SELECT * FROM ots WHERE id=$1", [req.params.id]);
  if (!rows[0]) return res.status(404).json({ error: "Esta OT ya no existe o fue eliminada" });
  const { etapa, actorNombre } = req.body || {};
  if (!Number.isInteger(etapa) || etapa < 0 || etapa >= STAGES.length) return res.status(400).json({ error: "Etapa inválida" });
  const existing = rowToOt(rows[0]);
  // El "Responsable" de la OT queda como se definió al crearla (o como lo edite alguien de
  // escritorio a propósito) — moverla desde el QR ya NO lo pisa. Quién hizo cada cambio de etapa
  // queda igual registrado en el historial (logCambioEtapa, abajo).
  await pool.query("UPDATE ots SET etapa=$1, updated_at=now() WHERE id=$2",
    [etapa, req.params.id]);
  if (etapa !== existing.etapa) {
    await logCambioEtapa(req.params.id, existing.etapa, etapa, actorNombre || "", "tecnico");
  }
  const { rows: updatedRows } = await pool.query("SELECT * FROM ots WHERE id=$1", [req.params.id]);
  if (etapa !== existing.etapa) await registrarEntregaSiCorresponde(rowToOt(updatedRows[0]));
  res.json({ ot: rowToOt(updatedRows[0]), stages: STAGES });
});

app.get("/api/public/consulta", async (req, res) => {
  const patente = (req.query.patente || "").trim().toUpperCase().replace(/[\s-]+/g, "");
  if (!patente) return res.status(400).json({ error: "Ingresa tu patente" });
  const { rows } = await pool.query(
    "SELECT * FROM ots WHERE UPPER(REPLACE(REPLACE(patente,' ',''),'-','')) = $1 ORDER BY updated_at DESC LIMIT 1",
    [patente]
  );
  if (!rows[0]) return res.status(404).json({ error: "No encontramos una orden de trabajo activa con esa patente" });
  const ot = rowToOt(rows[0]);
  const { rows: fotoRows } = await pool.query("SELECT data_url FROM ot_fotos WHERE ot_id=$1 ORDER BY created_at", [ot.id]);
  res.json({
    ot: {
      numero: ot.numero, modelo: ot.modelo, patente: ot.patente,
      sucursal: ot.sucursal, etapa: ot.etapa, fechaEntrega: ot.fechaEntrega, updatedAt: ot.updatedAt
    },
    fotos: fotoRows.map(r => r.data_url),
    stages: STAGES
  });
});

app.get("/api/public/buscar", async (req, res) => {
  const q = (req.query.q || "").trim();
  if (!q) return res.json({ resultados: [] });
  // Compara la patente sin guion en ambos lados: da igual si el técnico lo escribe con guion,
  // sin guion, o si la OT quedó guardada de una forma distinta a como se busca.
  const qSinGuion = q.replace(/-/g, "");
  const { rows } = await pool.query(
    `SELECT id, numero, patente, cliente, modelo, etapa FROM ots
     WHERE REPLACE(UPPER(patente), '-', '') LIKE UPPER($1) OR UPPER(numero) LIKE UPPER($2)
     ORDER BY updated_at DESC LIMIT 8`,
    [`%${qSinGuion}%`, `%${q}%`]
  );
  res.json({ resultados: rows, stages: STAGES, tipos: TIPOS_TRABAJO });
});

app.get("/taller", (req, res) => { res.sendFile(path.join(__dirname, "public", "buscar.html")); });
app.get("/lavado", (req, res) => { res.sendFile(path.join(__dirname, "public", "buscar_lavado.html")); });

app.get("/api/qr/taller", requireAuth, async (req, res) => {
  const url = `${req.protocol}://${req.get("host")}/taller`;
  try {
    const dataUrl = await QRCode.toDataURL(url, { margin: 1, width: 280 });
    res.json({ dataUrl, url });
  } catch (e) {
    res.status(500).json({ error: "No se pudo generar el código QR" });
  }
});

app.get("/api/qr/lavado", requireAuth, async (req, res) => {
  const url = `${req.protocol}://${req.get("host")}/lavado`;
  try {
    const dataUrl = await QRCode.toDataURL(url, { margin: 1, width: 280 });
    res.json({ dataUrl, url });
  } catch (e) {
    res.status(500).json({ error: "No se pudo generar el código QR" });
  }
});

app.get("/api/qr/consulta", requireAuth, async (req, res) => {
  const url = `${req.protocol}://${req.get("host")}/consulta`;
  try {
    const dataUrl = await QRCode.toDataURL(url, { margin: 1, width: 280 });
    res.json({ dataUrl, url });
  } catch (e) {
    res.status(500).json({ error: "No se pudo generar el código QR" });
  }
});

app.get("/pantalla", (req, res) => { res.sendFile(path.join(__dirname, "public", "pantalla.html")); });

app.get("/api/public/pantalla", async (req, res) => {
  const sucursal = req.query.sucursal || "";
  if (!sucursal || !SUCURSALES.includes(sucursal)) {
    return res.status(400).json({ error: "Falta indicar una sucursal válida en el link", sucursales: SUCURSALES });
  }
  const kPant = "pantalla:" + sucursal;
  const pantCache = cacheGet(kPant);
  if (pantCache) return res.json(pantCache);
  const { rows } = await pool.query("SELECT * FROM ots WHERE sucursal=$1 ORDER BY updated_at DESC", [sucursal]);
  const ots = rows.map(rowToOt).map(o => ({
    numero: o.numero, patente: o.patente, cliente: o.cliente, modelo: o.modelo,
    etapa: o.etapa, prioridad: o.prioridad, tipo: o.tipo, fechaEntrega: o.fechaEntrega
  }));

  // Citas de HOY (hora de Chile) para esa misma sucursal — para la franja angosta de la pantalla.
  const ahora = new Date();
  const fmtHoy = new Intl.DateTimeFormat("en-US", { timeZone: "America/Santiago", year: "numeric", month: "2-digit", day: "2-digit" });
  const partesHoy = fmtHoy.formatToParts(ahora).reduce((acc, p) => { acc[p.type] = p.value; return acc; }, {});
  const inicioHoy = crearFechaChile(parseInt(partesHoy.year, 10), parseInt(partesHoy.month, 10) - 1, parseInt(partesHoy.day, 10), 0, 0);
  const finHoy = crearFechaChile(parseInt(partesHoy.year, 10), parseInt(partesHoy.month, 10) - 1, parseInt(partesHoy.day, 10), 23, 59);
  const { rows: citasRows } = await pool.query(
    "SELECT patente, cliente, fecha_hora, tipo, estado, cliente_espera, prueba_ruta, unidad_campana FROM citas WHERE sucursal=$1 AND fecha_hora >= $2 AND fecha_hora <= $3 ORDER BY fecha_hora",
    [sucursal, inicioHoy, finHoy]
  );
  const citas = citasRows.map(c => ({
    patente: c.patente, cliente: c.cliente, tipo: c.tipo, estado: c.estado,
    clienteEspera: c.cliente_espera === true, pruebaRuta: c.prueba_ruta === true,
    unidadCampana: c.unidad_campana === true,
    fechaHora: c.fecha_hora ? new Date(c.fecha_hora).toISOString() : ""
  }));

  res.json(cacheSet(kPant, { sucursal, ots, citas, stages: STAGES, tipos: TIPOS_TRABAJO }));
});

app.get("/consulta", (req, res) => { res.sendFile(path.join(__dirname, "public", "consulta.html")); });

app.get("/c/:id", (req, res) => { res.sendFile(path.join(__dirname, "public", "informe-check.html")); });
app.get("/checks", (req, res) => { res.sendFile(path.join(__dirname, "public", "checks.html")); });

// Buscador de check list por N° de OT (también encuentra OT ya eliminadas). Solo Jefe de taller, Torre de control y Administrador.
app.get("/api/checks/buscar", requireAuth, async (req, res) => {
  const acc = await currentUserAccess(req);
  if (!acc) return res.status(401).json({ error: "No autenticado" });
  if (!["Jefe de taller", "Torre de control", "Administrador"].includes(acc.rol)) return res.status(403).json({ error: "Tu perfil no tiene acceso a este buscador" });
  const q = String(req.query.numero || "").trim().slice(0, 30);
  if (!q) return res.json({ resultados: [] });
  const like = "%" + q.replace(/[%_\\]/g, m => "\\" + m) + "%";
  const [a, b] = await Promise.all([
    pool.query("SELECT id, numero, patente, cliente, sucursal, checklist, false AS eliminada FROM ots WHERE checklist IS NOT NULL AND numero ILIKE $1 ORDER BY (checklist->>'completadoAt') DESC NULLS LAST LIMIT 30", [like]),
    pool.query("SELECT ot_id AS id, numero, patente, cliente, sucursal, checklist, true AS eliminada FROM ots_eliminadas WHERE checklist IS NOT NULL AND numero ILIKE $1 ORDER BY eliminado_en DESC LIMIT 30", [like])
  ]);
  const resultados = a.rows.concat(b.rows)
    .filter(r => acc.isAdmin || acc.sucursalesAccesibles.includes(r.sucursal))
    .map(r => { const c = r.checklist || {}; return { id: r.id, numero: r.numero, patente: r.patente, cliente: r.cliente, sucursal: r.sucursal, eliminada: r.eliminada,
      completadoAt: c.completadoAt || null, tecnico: c.tecnico || "", docs: { mant: !!c.mantencion, frenos: !!c.frenos, general: !!c.general, extras: Object.keys(c.extras || {}) } }; });
  res.json({ resultados });
});
app.get("/t/:id", (req, res) => { res.sendFile(path.join(__dirname, "public", "tecnico.html")); });
app.get("/l/:id", (req, res) => { res.sendFile(path.join(__dirname, "public", "lavado.html")); });

// --- Reportes (solo Administrador) ---
app.get("/api/reportes/tiempos", requireAuth, requireAdminOJefeTaller, async (req, res) => {
  const acc = await currentUserAccess(req);
  const desde = req.query.desde || "2000-01-01";
  const hastaRaw = req.query.hasta;
  const hasta = hastaRaw ? new Date(new Date(hastaRaw).getTime() + 86400000).toISOString() : new Date(9999,0,1).toISOString();
  // Si no es Administrador, se ignora lo que venga en la URL y se fuerza su(s) propia(s)
  // sucursal(es) — así no se puede pedir el reporte de otra sucursal cambiando el parámetro a
  // mano. Ojo: una persona puede tener más de una sucursal accesible (ej. Rancagua + Rancagua
  // DyP), así que se filtra con una lista, no con un solo valor.
  const sucursalesFiltro = acc.veTodasSucursales
    ? (req.query.sucursal ? [req.query.sucursal] : null)
    : acc.sucursalesAccesibles;

  const { rows: otRows } = await pool.query(
    `SELECT * FROM ots WHERE fecha_ingreso >= $1 AND fecha_ingreso < $2 ${sucursalesFiltro ? "AND sucursal = ANY($3::text[])" : ""}`,
    sucursalesFiltro ? [desde, hasta, sucursalesFiltro] : [desde, hasta]
  );
  const otIds = otRows.map(r => r.id);
  let histRows = [];
  if (otIds.length > 0) {
    const { rows } = await pool.query(
      `SELECT * FROM etapa_historial WHERE ot_id = ANY($1) ORDER BY ot_id, created_at`,
      [otIds]
    );
    histRows = rows;
  }

  const historialPorOt = {};
  histRows.forEach(h => {
    if (!historialPorOt[h.ot_id]) historialPorOt[h.ot_id] = [];
    historialPorOt[h.ot_id].push(h);
  });

  const sumaPorEtapa = STAGES.map(() => 0);
  const cuentaPorEtapa = STAGES.map(() => 0);
  const detalle = [];

  otRows.forEach(otRow => {
    const ot = rowToOt(otRow);
    const hist = historialPorOt[ot.id] || [];
    let saltos = 0;
    for (let i = 0; i < hist.length; i++) {
      const h = hist[i];
      const desdeEtapa = h.etapa_anterior;
      const hastaEtapa = h.etapa_nueva;
      if (desdeEtapa !== null && Math.abs(hastaEtapa - desdeEtapa) > 1) saltos++;
      const inicio = new Date(h.created_at);
      const finProx = hist[i+1] ? new Date(hist[i+1].created_at) : new Date();
      const horas = (finProx - inicio) / 3600000;
      if (hastaEtapa >= 0 && hastaEtapa < STAGES.length && horas >= 0) {
        sumaPorEtapa[hastaEtapa] += horas;
        cuentaPorEtapa[hastaEtapa] += 1;
      }
    }
    const primeraEntrada = hist[0] ? new Date(hist[0].created_at) : null;
    const ultimaEntrada = hist[hist.length-1] ? new Date(hist[hist.length-1].created_at) : null;
    const tiempoTotalHoras = primeraEntrada ? ((ot.etapa === STAGES.length-1 && ultimaEntrada ? ultimaEntrada : new Date()) - primeraEntrada) / 3600000 : null;
    detalle.push({
      id: ot.id, numero: ot.numero, patente: ot.patente, cliente: ot.cliente, sucursal: ot.sucursal,
      tipo: ot.tipo, etapa: ot.etapa, tiempoTotalHoras, saltos,
      cambios: hist.map(h => ({ etapaAnterior: h.etapa_anterior, etapaNueva: h.etapa_nueva, actor: h.actor, origen: h.origen, fecha: h.created_at }))
    });
  });

  const promedioPorEtapa = STAGES.map((s, i) => ({
    etapa: s,
    promedioHoras: cuentaPorEtapa[i] > 0 ? sumaPorEtapa[i] / cuentaPorEtapa[i] : null,
    cantidad: cuentaPorEtapa[i]
  }));

  res.json({ stages: STAGES, promedioPorEtapa, detalle, totalOts: otRows.length, totalSaltos: detalle.reduce((a,d)=>a+d.saltos,0) });
});

// Excel descargable, solo Administrador: unidades atendidas por mes y tipo de trabajo.
// Se arma desde la tabla independiente unidades_entregadas — sigue existiendo aunque la OT
// original ya se haya borrado del tablero.
app.get("/api/reportes/unidades-excel", requireAuth, requireAdminOJefeTaller, async (req, res) => {
  const acc = await currentUserAccess(req);
  const { rows } = acc.veTodasSucursales
    ? await pool.query("SELECT * FROM unidades_entregadas ORDER BY fecha_entrega")
    : await pool.query("SELECT * FROM unidades_entregadas WHERE sucursal = ANY($1::text[]) ORDER BY fecha_entrega", [acc.sucursalesAccesibles]);

  const mesLabel = (fecha) => {
    const d = new Date(fecha);
    return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}`;
  };
  const tipoLabel = (val) => (TIPOS_TRABAJO.find(t => t.value === val) || { label: val }).label;

  // Hoja "Resumen": filas = mes, columnas = tipo de trabajo, valores = cantidad, con totales.
  const meses = [...new Set(rows.map(r => mesLabel(r.fecha_entrega)))].sort();
  const tipos = TIPOS_TRABAJO.map(t => t.value);
  const resumenAoa = [["Mes", ...tipos.map(tipoLabel), "Total"]];
  meses.forEach(mes => {
    const delMes = rows.filter(r => mesLabel(r.fecha_entrega) === mes);
    const fila = [mes];
    let total = 0;
    tipos.forEach(t => {
      const cant = delMes.filter(r => r.tipo === t).length;
      fila.push(cant);
      total += cant;
    });
    fila.push(total);
    resumenAoa.push(fila);
  });
  const filaTotales = ["TOTAL"];
  tipos.forEach(t => filaTotales.push(rows.filter(r => r.tipo === t).length));
  filaTotales.push(rows.length);
  resumenAoa.push(filaTotales);

  // Duración de trabajo: solo se puede calcular si el técnico marcó inicio Y término (ambas horas
  // guardadas). Se muestra en horas con un decimal, para que sea fácil de leer y de promediar.
  const duracionHoras = (r) => {
    if (!r.trabajo_iniciado_at || !r.trabajo_terminado_at) return null;
    const ms = new Date(r.trabajo_terminado_at) - new Date(r.trabajo_iniciado_at);
    return ms > 0 ? Math.round((ms / 3600000) * 10) / 10 : null;
  };

  // Hoja "Detalle": una fila por unidad entregada.
  const detalleAoa = [["Mes", "Sucursal", "Tipo de trabajo", "N° OT", "Patente", "Cliente", "Técnico", "Inicio de trabajo", "Término de trabajo", "Duración (horas)", "Fecha de entrega"]];
  rows.forEach(r => {
    const dur = duracionHoras(r);
    detalleAoa.push([
      mesLabel(r.fecha_entrega), r.sucursal, tipoLabel(r.tipo), r.numero, r.patente, r.cliente, r.tecnico || "",
      r.trabajo_iniciado_at ? new Date(r.trabajo_iniciado_at).toLocaleString("es-CL") : "",
      r.trabajo_terminado_at ? new Date(r.trabajo_terminado_at).toLocaleString("es-CL") : "",
      dur !== null ? dur : "",
      new Date(r.fecha_entrega).toLocaleString("es-CL")
    ]);
  });

  // Hoja "Tiempo por técnico": promedio de horas de trabajo (inicio → término), solo con las
  // unidades donde quedaron registradas ambas horas.
  const porTecnico = new Map();
  rows.forEach(r => {
    const dur = duracionHoras(r);
    if (dur === null || !r.tecnico) return;
    if (!porTecnico.has(r.tecnico)) porTecnico.set(r.tecnico, []);
    porTecnico.get(r.tecnico).push(dur);
  });
  const tiempoTecnicoAoa = [["Técnico", "Unidades con tiempo registrado", "Promedio (horas)", "Mínimo (horas)", "Máximo (horas)"]];
  [...porTecnico.entries()].sort((a,b)=>a[0].localeCompare(b[0])).forEach(([tecnico, duraciones]) => {
    const promedio = Math.round((duraciones.reduce((a,b)=>a+b,0) / duraciones.length) * 10) / 10;
    tiempoTecnicoAoa.push([tecnico, duraciones.length, promedio, Math.min(...duraciones), Math.max(...duraciones)]);
  });

  // Hoja "OT eliminadas": auditoría de quién borró qué y cuándo — sobrevive aunque la OT ya no exista.
  const { rows: eliminadasRows } = acc.veTodasSucursales
    ? await pool.query("SELECT * FROM ots_eliminadas ORDER BY eliminado_en DESC")
    : await pool.query("SELECT * FROM ots_eliminadas WHERE sucursal = ANY($1::text[]) ORDER BY eliminado_en DESC", [acc.sucursalesAccesibles]);
  const eliminadasAoa = [["N° OT", "Patente", "Cliente", "Sucursal", "Tipo de trabajo", "Etapa al momento de borrar", "Eliminado por", "Fecha de eliminación"]];
  eliminadasRows.forEach(r => {
    eliminadasAoa.push([
      r.numero, r.patente, r.cliente, r.sucursal, tipoLabel(r.tipo),
      r.etapa !== null && r.etapa !== undefined ? STAGES[r.etapa] || r.etapa : "",
      r.eliminado_por, new Date(r.eliminado_en).toLocaleString("es-CL")
    ]);
  });

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(resumenAoa), "Resumen por mes y tipo");
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(detalleAoa), "Detalle");
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(tiempoTecnicoAoa), "Tiempo por técnico");
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(eliminadasAoa), "OT eliminadas");
  const buffer = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });

  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="unidades-entregadas-${new Date().toISOString().slice(0,10)}.xlsx"`);
  res.send(buffer);
});

// Excel descargable, solo Administrador: exporta las citas de un rango de fechas (día, semana o
// mes, elegido desde el panel de Citas), con una hoja de resumen de No-Show por mes y sucursal
// y una hoja de detalle con cada cita.
app.get("/api/citas/exportar-excel", requireAuth, requireAdmin, async (req, res) => {
  await marcarNoShowSiHaceFalta();
  const { desde, hasta } = req.query;
  if (!desde || !hasta) return res.status(400).json({ error: "Faltan los parámetros desde/hasta" });
  const { rows } = await pool.query(
    "SELECT * FROM citas WHERE fecha_hora >= $1 AND fecha_hora < $2 ORDER BY sucursal, fecha_hora",
    [desde, hasta]
  );

  // Todo el agrupamiento se hace en hora de Chile (no UTC) — así una cita de las 23:30 no se
  // corre al día siguiente en el resumen solo por la diferencia de huso horario.
  const fmtChile = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Santiago", year: "numeric", month: "2-digit", day: "2-digit" });
  const partesChile = (fecha) => {
    const p = fmtChile.formatToParts(new Date(fecha)).reduce((acc, x) => { acc[x.type] = x.value; return acc; }, {});
    return { year: parseInt(p.year, 10), month: parseInt(p.month, 10), day: parseInt(p.day, 10) };
  };
  const diaLabel = (fecha) => { const p = partesChile(fecha); return `${String(p.day).padStart(2,"0")}-${String(p.month).padStart(2,"0")}-${p.year}`; };
  const mesLabel = (fecha) => { const p = partesChile(fecha); return `${p.year}-${String(p.month).padStart(2,"0")}`; };
  const semanaLabel = (fecha) => {
    const p = partesChile(fecha);
    const d = new Date(Date.UTC(p.year, p.month-1, p.day));
    const dow = d.getUTCDay();
    const diffToMonday = (dow===0 ? -6 : 1-dow);
    const monday = new Date(Date.UTC(p.year, p.month-1, p.day+diffToMonday));
    return `Semana del ${String(monday.getUTCDate()).padStart(2,"0")}-${String(monday.getUTCMonth()+1).padStart(2,"0")}-${monday.getUTCFullYear()}`;
  };
  const tipoLabel = (v) => (TIPOS_TRABAJO.find(t=>t.value===v) || {}).label || v;
  const estadoLabelMap = { pendiente: "Pendiente", convertida: "Convertida", no_show: "No llegó" };

  // Construye una hoja de resumen de No-Show agrupada por el período que se le indique
  // (día, semana o mes) + sucursal, con el total de citas, cuántas fueron "No llegó" y el %.
  function construirResumen(periodoLabelFn, columnaLabel) {
    const mapa = new Map();
    rows.forEach(r => {
      const periodo = periodoLabelFn(r.fecha_hora);
      const clave = `${periodo}|${r.sucursal}`;
      if (!mapa.has(clave)) mapa.set(clave, { periodo, sucursal: r.sucursal, total: 0, noShow: 0 });
      const fila = mapa.get(clave);
      fila.total++;
      if (r.estado === "no_show") fila.noShow++;
    });
    const aoa = [[columnaLabel, "Sucursal", "Total citas", "No llegó", "% No llegó"]];
    [...mapa.values()].sort((a,b) => a.periodo.localeCompare(b.periodo) || a.sucursal.localeCompare(b.sucursal)).forEach(f => {
      aoa.push([f.periodo, f.sucursal, f.total, f.noShow, f.total ? `${Math.round((f.noShow/f.total)*1000)/10}%` : "0%"]);
    });
    return aoa;
  }
  const resumenDiaAoa = construirResumen(diaLabel, "Día");
  const resumenSemanaAoa = construirResumen(semanaLabel, "Semana");
  const resumenMesAoa = construirResumen(mesLabel, "Mes");

  // Hoja "Detalle": una fila por cita.
  const detalleAoa = [["Fecha", "Hora", "Sucursal", "N° Cita", "Patente", "Cliente", "Tipo de trabajo", "Estado", "Cliente espera", "Prueba de ruta", "Campaña"]];
  rows.forEach(r => {
    const f = new Date(r.fecha_hora);
    detalleAoa.push([
      f.toLocaleDateString("es-CL"), f.toLocaleTimeString("es-CL", { hour:"2-digit", minute:"2-digit" }),
      r.sucursal, r.numero_cita || "", r.patente || "", r.cliente || "", tipoLabel(r.tipo),
      estadoLabelMap[r.estado] || r.estado, r.cliente_espera ? "Sí" : "", r.prueba_ruta ? "Sí" : "", r.unidad_campana ? "Sí" : ""
    ]);
  });

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(resumenDiaAoa), "Resumen diario");
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(resumenSemanaAoa), "Resumen semanal");
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(resumenMesAoa), "Resumen mensual");
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(detalleAoa), "Detalle");
  const buffer2 = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });

  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="citas-${desde.slice(0,10)}-a-${hasta.slice(0,10)}.xlsx"`);
  res.send(buffer2);
});

// Excel descargable, solo Administrador: uso de la app por cada persona registrada.
// Se arma juntando 5 fuentes que YA guardan el nombre como texto plano (no como enlace a la
// cuenta), así que la actividad de alguien sigue apareciendo aunque después se borre su usuario
// — para esos casos se usa la "foto" guardada en usuarios_eliminados.
app.get("/api/reportes/uso-usuarios-excel", requireAuth, requireAdminOJefeTaller, async (req, res) => {
  const acc = await currentUserAccess(req);
  const limpiarNombre = (n) => String(n || "").replace(/\s*\(Excel\)\s*$/i, "").trim();
  // Si no es Administrador, cada consulta se acota a su(s) sucursal(es) — etapa_historial no
  // guarda la sucursal directamente, así que para esa se cruza con la tabla ots.
  const suc = acc.veTodasSucursales ? null : acc.sucursalesAccesibles;

  const [cambiosEtapa, otCreadas, entregasTecnico, citasCreadas, otEliminadas, tiemposTrabajo] = await Promise.all([
    suc
      ? pool.query("SELECT h.actor AS nombre, COUNT(*)::int AS n, MAX(h.created_at) AS ultima FROM etapa_historial h JOIN ots o ON o.id=h.ot_id WHERE h.actor <> '' AND o.sucursal = ANY($1::text[]) GROUP BY h.actor", [suc])
      : pool.query("SELECT actor AS nombre, COUNT(*)::int AS n, MAX(created_at) AS ultima FROM etapa_historial WHERE actor <> '' GROUP BY actor"),
    suc
      ? pool.query("SELECT creado_por AS nombre, COUNT(*)::int AS n, MAX(updated_at) AS ultima FROM ots WHERE creado_por <> '' AND sucursal = ANY($1::text[]) GROUP BY creado_por", [suc])
      : pool.query("SELECT creado_por AS nombre, COUNT(*)::int AS n, MAX(updated_at) AS ultima FROM ots WHERE creado_por <> '' GROUP BY creado_por"),
    suc
      ? pool.query("SELECT tecnico AS nombre, COUNT(*)::int AS n, MAX(fecha_entrega) AS ultima FROM unidades_entregadas WHERE tecnico <> '' AND sucursal = ANY($1::text[]) GROUP BY tecnico", [suc])
      : pool.query("SELECT tecnico AS nombre, COUNT(*)::int AS n, MAX(fecha_entrega) AS ultima FROM unidades_entregadas WHERE tecnico <> '' GROUP BY tecnico"),
    suc
      ? pool.query("SELECT creado_por AS nombre, COUNT(*)::int AS n, MAX(created_at) AS ultima FROM citas WHERE creado_por <> '' AND sucursal = ANY($1::text[]) GROUP BY creado_por", [suc])
      : pool.query("SELECT creado_por AS nombre, COUNT(*)::int AS n, MAX(created_at) AS ultima FROM citas WHERE creado_por <> '' GROUP BY creado_por"),
    suc
      ? pool.query("SELECT eliminado_por AS nombre, COUNT(*)::int AS n, MAX(eliminado_en) AS ultima FROM ots_eliminadas WHERE eliminado_por <> '' AND sucursal = ANY($1::text[]) GROUP BY eliminado_por", [suc])
      : pool.query("SELECT eliminado_por AS nombre, COUNT(*)::int AS n, MAX(eliminado_en) AS ultima FROM ots_eliminadas WHERE eliminado_por <> '' GROUP BY eliminado_por"),
    suc
      ? pool.query("SELECT tecnico, trabajo_iniciado_at, trabajo_terminado_at FROM unidades_entregadas WHERE tecnico <> '' AND trabajo_iniciado_at IS NOT NULL AND trabajo_terminado_at IS NOT NULL AND sucursal = ANY($1::text[])", [suc])
      : pool.query("SELECT tecnico, trabajo_iniciado_at, trabajo_terminado_at FROM unidades_entregadas WHERE tecnico <> '' AND trabajo_iniciado_at IS NOT NULL AND trabajo_terminado_at IS NOT NULL"),
  ]);

  // Promedio de horas de trabajo (inicio → término) por técnico, solo con unidades donde
  // quedaron registradas ambas horas.
  const duracionesPorTecnico = new Map();
  tiemposTrabajo.rows.forEach(r => {
    const ms = new Date(r.trabajo_terminado_at) - new Date(r.trabajo_iniciado_at);
    if (ms <= 0) return;
    const horas = ms / 3600000;
    if (!duracionesPorTecnico.has(r.tecnico)) duracionesPorTecnico.set(r.tecnico, []);
    duracionesPorTecnico.get(r.tecnico).push(horas);
  });
  const promedioTiempo = (nombre) => {
    const lista = duracionesPorTecnico.get(nombre);
    if (!lista || lista.length === 0) return "";
    return Math.round((lista.reduce((a,b)=>a+b,0) / lista.length) * 10) / 10;
  };

  // Junta las 5 fuentes en un mapa por nombre (quitando el sufijo "(Excel)" de las citas
  // importadas, para que cuenten junto al resto de la actividad de esa misma persona).
  const mapa = new Map();
  const sumar = (rows, campo) => {
    rows.forEach(r => {
      const nombre = limpiarNombre(r.nombre);
      if (!nombre) return;
      if (!mapa.has(nombre)) mapa.set(nombre, { nombre, cambiosEtapa:0, otCreadas:0, entregasTecnico:0, citasCreadas:0, otEliminadas:0, ultima:null });
      const fila = mapa.get(nombre);
      fila[campo] += r.n;
      if (r.ultima && (!fila.ultima || new Date(r.ultima) > new Date(fila.ultima))) fila.ultima = r.ultima;
    });
  };
  sumar(cambiosEtapa.rows, "cambiosEtapa");
  sumar(otCreadas.rows, "otCreadas");
  sumar(entregasTecnico.rows, "entregasTecnico");
  sumar(citasCreadas.rows, "citasCreadas");
  sumar(otEliminadas.rows, "otEliminadas");

  // Enriquecer con rol/sucursal: primero busca en usuarios activos; si no está, busca la última
  // foto guardada de cuando se eliminó esa cuenta.
  const { rows: usuariosActivos } = await pool.query("SELECT nombre, username, rol, sucursal FROM users");
  const { rows: usuariosBorrados } = await pool.query("SELECT DISTINCT ON (nombre) nombre, username, rol, sucursal, eliminado_en FROM usuarios_eliminados ORDER BY nombre, eliminado_en DESC");
  const mapaActivos = new Map(usuariosActivos.map(u => [u.nombre, u]));
  const mapaBorrados = new Map(usuariosBorrados.map(u => [u.nombre, u]));

  const filas = [...mapa.values()].map(f => {
    const activo = mapaActivos.get(f.nombre);
    const borrado = mapaBorrados.get(f.nombre);
    const info = activo || borrado || {};
    return {
      ...f,
      username: info.username || "",
      rol: info.rol || "",
      sucursal: info.sucursal || "",
      estado: activo ? "Activo" : (borrado ? "Eliminado" : "Sin cuenta registrada"),
    };
  }).sort((a,b) => a.nombre.localeCompare(b.nombre));

  const aoa = [["Nombre","Usuario","Rol","Sucursal","Estado","Cambios de etapa","OT creadas","Unidades entregadas (técnico)","Tiempo promedio de trabajo (horas)","Citas creadas","OT eliminadas","Última actividad"]];
  filas.forEach(f => {
    aoa.push([
      f.nombre, f.username, f.rol, f.sucursal, f.estado,
      f.cambiosEtapa, f.otCreadas, f.entregasTecnico, promedioTiempo(f.nombre), f.citasCreadas, f.otEliminadas,
      f.ultima ? new Date(f.ultima).toLocaleString("es-CL") : ""
    ]);
  });

  const wb2 = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb2, XLSX.utils.aoa_to_sheet(aoa), "Uso por usuario");
  const buffer2 = XLSX.write(wb2, { type: "buffer", bookType: "xlsx" });

  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="uso-por-usuario-${new Date().toISOString().slice(0,10)}.xlsx"`);
  res.send(buffer2);
});

// Excel descargable, solo Administrador: quién salta etapas clave al mover una OT — es decir,
// cambios de etapa que pasan por encima de "Esperando asignación", "En trabajo", "Lavado" o
// "Entrega" sin detenerse ahí. Se calcula sobre etapa_historial, que ya registra cada cambio con
// quién lo hizo — igual que el resto de los reportes de uso.
app.get("/api/reportes/etapas-saltadas-excel", requireAuth, requireAdminOJefeTaller, async (req, res) => {
  const acc = await currentUserAccess(req);
  const ETAPAS_CLAVE = ["Esperando asignación", "En trabajo", "Lavado", "Entrega"]
    .map(nombre => ({ nombre, idx: STAGES.indexOf(nombre) }))
    .filter(e => e.idx !== -1);

  const { rows } = acc.veTodasSucursales
    ? await pool.query(
        `SELECT h.actor, h.etapa_anterior, h.etapa_nueva, h.origen, h.created_at, o.numero
         FROM etapa_historial h JOIN ots o ON o.id = h.ot_id
         WHERE h.etapa_anterior IS NOT NULL AND h.etapa_nueva > h.etapa_anterior + 1
         ORDER BY h.created_at`
      )
    : await pool.query(
        `SELECT h.actor, h.etapa_anterior, h.etapa_nueva, h.origen, h.created_at, o.numero
         FROM etapa_historial h JOIN ots o ON o.id = h.ot_id
         WHERE h.etapa_anterior IS NOT NULL AND h.etapa_nueva > h.etapa_anterior + 1 AND o.sucursal = ANY($1::text[])
         ORDER BY h.created_at`,
        [acc.sucursalesAccesibles]
      );

  // Por cada salto, se determina cuáles de las 4 etapas clave quedaron "saltadas" (el cambio
  // arrancó antes de esa etapa y llegó después de ella, sin pasar por ahí).
  const resumenPorActor = new Map();
  const detalle = [];
  rows.forEach(r => {
    const clavesSaltadas = ETAPAS_CLAVE.filter(e => r.etapa_anterior < e.idx && r.etapa_nueva > e.idx);
    if (clavesSaltadas.length === 0) return; // saltó etapas, pero ninguna de las 4 clave
    const actor = r.actor || "(sin nombre)";
    if (!resumenPorActor.has(actor)) {
      const inicial = { actor, total: 0 };
      ETAPAS_CLAVE.forEach(e => inicial[e.nombre] = 0);
      resumenPorActor.set(actor, inicial);
    }
    const fila = resumenPorActor.get(actor);
    clavesSaltadas.forEach(e => { fila[e.nombre]++; fila.total++; });
    detalle.push({
      fecha: r.created_at, actor, numero: r.numero,
      de: STAGES[r.etapa_anterior] || r.etapa_anterior, a: STAGES[r.etapa_nueva] || r.etapa_nueva,
      saltadas: clavesSaltadas.map(e => e.nombre).join(", "), origen: r.origen || ""
    });
  });

  const resumenAoa = [["Persona", ...ETAPAS_CLAVE.map(e => e.nombre), "Total de saltos"]];
  [...resumenPorActor.values()].sort((a,b) => b.total - a.total).forEach(f => {
    resumenAoa.push([f.actor, ...ETAPAS_CLAVE.map(e => f[e.nombre]), f.total]);
  });

  const detalleAoa = [["Fecha", "Persona", "N° OT", "De etapa", "A etapa", "Etapas que se saltó", "Origen"]];
  detalle.forEach(d => {
    detalleAoa.push([new Date(d.fecha).toLocaleString("es-CL"), d.actor, d.numero, d.de, d.a, d.saltadas, d.origen]);
  });

  const wb3 = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb3, XLSX.utils.aoa_to_sheet(resumenAoa), "Resumen por persona");
  XLSX.utils.book_append_sheet(wb3, XLSX.utils.aoa_to_sheet(detalleAoa), "Detalle");
  const buffer3 = XLSX.write(wb3, { type: "buffer", bookType: "xlsx" });

  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="etapas-saltadas-${new Date().toISOString().slice(0,10)}.xlsx"`);
  res.send(buffer3);
});

// Mapeo de "Grupo de recursos primarios" (el sistema externo, Dynamics) a las sucursales que
// usa la app. Cualquier otro valor (otras marcas/servicios que no pasan por esta app) se ignora.
const GRUPO_RECURSOS_A_SUCURSAL = {
  "st-col": "Summit Colón",
  "st-ra-toy": "Rancagua",
  "st-matta": "Matta",
  "dyp-ra-toy": "Rancagua DyP"
};
// "Grupos de órdenes de trabajo" que no corresponden a atención real de cliente en el taller
// (campañas, garantías, uso interno) — se excluyen de la comparación.
const GRUPOS_OT_EXCLUIR = ["camtoy", "gartoy", "vinterna", "interno"];
// Una OT externa terminada en "-1", "-2", "-3" (ej. "OT-0221056-1") es una sub-orden — se excluye,
// solo se compara la orden principal.
function esSubordenExcluida(numeroOt) {
  const partes = String(numeroOt || "").split("-");
  const ultimo = partes[partes.length - 1];
  return ["1", "2", "3"].includes(ultimo);
}

// Excel descargable, solo Administrador: compara la base de atenciones de otro sistema (ej.
// Dynamics) contra las OT ya registradas en la app, para encontrar unidades atendidas que NUNCA
// se ingresaron acá — el caso de un cliente sin cita previa, que hoy no queda cubierto por nada.
app.post("/api/reportes/comparativa-atenciones-excel", requireAuth, requireAdminOJefeTaller, async (req, res) => {
  const acc = await currentUserAccess(req);
  const { fileBase64, desde, hasta } = req.body || {};
  if (!fileBase64) return res.status(400).json({ error: "Falta el archivo" });
  if (!desde || !hasta) return res.status(400).json({ error: "Faltan las fechas desde/hasta" });
  // El rango se compara como texto simple (YYYY-MM-DD), sin pasar por zona horaria — la fecha
  // del archivo externo ya viene como un día de calendario "plano", sin hora real detrás.

  let wbExterno;
  try {
    const base64Clean = fileBase64.includes(",") ? fileBase64.split(",")[1] : fileBase64;
    wbExterno = XLSX.read(Buffer.from(base64Clean, "base64"), { type: "buffer", cellDates: true });
  } catch (e) {
    return res.status(400).json({ error: "No se pudo leer el archivo — ¿es un Excel válido?" });
  }
  const sheet = wbExterno.Sheets[wbExterno.SheetNames[0]];
  const filas = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: "" });
  if (filas.length < 2) return res.status(400).json({ error: "El archivo no tiene filas de datos" });

  const colMap = mapearColumnas(filas[0], {
    otExterna: ["número de la orden de trabajo", "numero de la orden de trabajo"],
    fecha: ["fecha y hora de creación", "fecha y hora de creacion"],
    grupoRecursos: ["grupo de recursos primarios"],
    patente: ["número de registro", "numero de registro"],
    grupoOt: ["grupo de órdenes de trabajo", "grupo de ordenes de trabajo"],
    asesor: ["persona responsable"]
  });
  const faltantes = ["otExterna","fecha","grupoRecursos","patente","grupoOt","asesor"].filter(c => colMap[c] === undefined);
  if (faltantes.length > 0) {
    return res.status(400).json({ error: `No se encontraron algunas columnas esperadas en el archivo: ${faltantes.join(", ")}` });
  }

  // Aplica las 3 exclusiones (grupo de recursos desconocido, sub-orden, grupo de OT interno) y
  // arma la lista de atenciones reales a comparar.
  const atenciones = [];
  let excluidasPorGrupo = 0, excluidasPorSuborden = 0, excluidasPorGrupoOt = 0, sinPatente = 0;
  for (let i = 1; i < filas.length; i++) {
    const row = filas[i];
    if (!row || row.every(c => c === "" || c === null || c === undefined)) continue;
    const get = (campo) => row[colMap[campo]];

    const sucursal = GRUPO_RECURSOS_A_SUCURSAL[normalizarHeader(get("grupoRecursos"))];
    if (!sucursal) { excluidasPorGrupo++; continue; }
    // Si no es Administrador, se descartan las filas de sucursales que no le corresponden — así
    // un Jefe de taller solo ve la comparativa de su propia sucursal, aunque el archivo traiga
    // el histórico completo de todas.
    if (!acc.veTodasSucursales && !acc.sucursalesAccesibles.includes(sucursal)) { excluidasPorGrupo++; continue; }

    if (esSubordenExcluida(get("otExterna"))) { excluidasPorSuborden++; continue; }

    if (GRUPOS_OT_EXCLUIR.includes(normalizarHeader(get("grupoOt")))) { excluidasPorGrupoOt++; continue; }

    const patente = up(String(get("patente") || "").trim()).replace(/-/g, "");
    if (!patente) { sinPatente++; continue; }

    const fechaRaw = get("fecha");
    const fecha = fechaRaw instanceof Date ? fechaRaw : new Date(String(fechaRaw));
    if (isNaN(fecha.getTime())) continue;
    // Se compara como día de calendario simple (YYYY-MM-DD), no como instante exacto — evita
    // cualquier desfase de zona horaria entre cómo se guardó la fecha en el archivo externo y
    // cómo se armó el rango desde/hasta.
    const fechaStr = fechaRaw instanceof Date
      ? `${fecha.getUTCFullYear()}-${String(fecha.getUTCMonth()+1).padStart(2,"0")}-${String(fecha.getUTCDate()).padStart(2,"0")}`
      : String(fechaRaw).trim().slice(0, 10);
    if (fechaStr < desde || fechaStr > hasta) continue; // fuera del rango de fechas pedido

    atenciones.push({
      otExterna: String(get("otExterna") || "").trim(),
      fecha, sucursal, patente,
      asesor: String(get("asesor") || "").trim()
    });
  }

  // Dos consultas para traer todas las OT que podrían calzar (por patente) — tanto las activas
  // como las que ya se eliminaron (registradas en ots_eliminadas) — en vez de una consulta por
  // atención. Una OT que se ingresó y después se borró NO debe aparecer como "no ingresada".
  const patentesUnicas = [...new Set(atenciones.map(a => a.patente))];
  const [otsPropias, otsElim] = patentesUnicas.length
    ? await Promise.all([
        pool.query("SELECT numero, patente, sucursal, fecha_ingreso, false AS eliminada FROM ots WHERE REPLACE(UPPER(patente),'-','') = ANY($1::text[])", [patentesUnicas]),
        pool.query("SELECT numero, patente, sucursal, fecha_ingreso, true AS eliminada FROM ots_eliminadas WHERE REPLACE(UPPER(patente),'-','') = ANY($1::text[])", [patentesUnicas])
      ])
    : [{ rows: [] }, { rows: [] }];
  const otsPorPatente = new Map();
  [...otsPropias.rows, ...otsElim.rows].forEach(o => {
    const clave = String(o.patente || "").toUpperCase().replace(/-/g, "");
    if (!otsPorPatente.has(clave)) otsPorPatente.set(clave, []);
    otsPorPatente.get(clave).push(o);
  });

  // Se considera "encontrada" si hay una OT propia (activa o eliminada) con la misma patente y
  // sucursal, dentro de un margen de 3 días de la fecha de la atención (para tolerar pequeños
  // desfases entre cuándo se creó en cada sistema). Las OT eliminadas ANTES de este cambio no
  // tienen fecha de ingreso guardada (fecha_ingreso queda null) — para esas, se acepta con solo
  // que calce la patente y la sucursal, ya que de todas formas está confirmado que sí se ingresó.
  const MARGEN_DIAS = 3;
  const noEncontradas = [];
  let encontradas = 0;
  atenciones.forEach(a => {
    const candidatas = otsPorPatente.get(a.patente) || [];
    const hayMatch = candidatas.some(o => {
      if (o.sucursal !== a.sucursal) return false;
      if (!o.fecha_ingreso) return true; // OT eliminada antigua, sin fecha guardada — se acepta igual
      const diffDias = Math.abs(new Date(o.fecha_ingreso) - a.fecha) / 86400000;
      return diffDias <= MARGEN_DIAS;
    });
    if (hayMatch) encontradas++;
    else noEncontradas.push(a);
  });

  // Hoja "Resumen por sucursal".
  const resumenMapa = new Map();
  atenciones.forEach(a => {
    if (!resumenMapa.has(a.sucursal)) resumenMapa.set(a.sucursal, { sucursal: a.sucursal, total: 0, noEncontradas: 0 });
    resumenMapa.get(a.sucursal).total++;
  });
  noEncontradas.forEach(a => { resumenMapa.get(a.sucursal).noEncontradas++; });
  const resumenAoa = [["Sucursal", "Total atenciones", "No ingresadas a la App", "% no ingresadas"]];
  [...resumenMapa.values()].sort((a,b) => a.sucursal.localeCompare(b.sucursal)).forEach(f => {
    resumenAoa.push([f.sucursal, f.total, f.noEncontradas, f.total ? `${Math.round((f.noEncontradas/f.total)*1000)/10}%` : "0%"]);
  });

  // Hoja "No ingresadas a la App": el detalle a revisar.
  const detalleAoa = [["Fecha", "Sucursal", "OT (externa)", "Patente", "Asesor"]];
  noEncontradas.sort((a,b) => a.fecha - b.fecha).forEach(a => {
    detalleAoa.push([a.fecha.toLocaleDateString("es-CL"), a.sucursal, a.otExterna, a.patente, a.asesor]);
  });

  const wb4 = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb4, XLSX.utils.aoa_to_sheet(resumenAoa), "Resumen por sucursal");
  XLSX.utils.book_append_sheet(wb4, XLSX.utils.aoa_to_sheet(detalleAoa), "No ingresadas a la App");
  const buffer4 = XLSX.write(wb4, { type: "buffer", bookType: "xlsx" });

  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="comparativa-atenciones-${desde}-a-${hasta}.xlsx"`);
  res.send(buffer4);
});

// Excel descargable, Administrador o Contact Center: el detalle de citas "No llegó" en un rango
// de fechas, con el mismo esquema de columnas que se usa para CARGAR el Excel de citas a la app
// (Detalle citas) — así se puede reimportar, cruzar o reconciliar fuera de la app sin tener que
// adaptar nada. Rut queda vacío (la app no lo guarda). Descripción se rellena con el tipo de
// trabajo interno (Mantención, FIR, etc.) en vez del texto libre original, que tampoco se guarda
// tal cual venía en el Excel de carga.
app.get("/api/reportes/no-show-excel", requireAuth, requireAdminOContactCenter, async (req, res) => {
  await marcarNoShowSiHaceFalta();
  const acc = await currentUserAccess(req);
  const { desde, hasta } = req.query;
  if (!desde || !hasta) return res.status(400).json({ error: "Faltan los parámetros desde/hasta" });
  const { rows } = acc.veTodasSucursales
    ? await pool.query(
        "SELECT * FROM citas WHERE estado='no_show' AND fecha_hora >= $1 AND fecha_hora < $2::date + interval '1 day' ORDER BY sucursal, fecha_hora",
        [desde, hasta]
      )
    : await pool.query(
        "SELECT * FROM citas WHERE estado='no_show' AND fecha_hora >= $1 AND fecha_hora < $2::date + interval '1 day' AND sucursal = ANY($3::text[]) ORDER BY sucursal, fecha_hora",
        [desde, hasta, acc.sucursalesAccesibles]
      );

  // Ventana de reactivación: 10 días hábiles desde la fecha de cada No-Show. Para acotar la
  // consulta se usa un margen amplio en días corridos (10 hábiles caben siempre en 16 corridos)
  // sobre el rango completo de fechas del reporte.
  const patentesNorm = [...new Set(rows.map(c => up(String(c.patente || "").trim()).replace(/-/g, "")).filter(Boolean))];
  let otsPorPatente = new Map();
  let citasPorPatente = new Map();
  if (patentesNorm.length > 0) {
    const otsQuery = acc.veTodasSucursales
      ? await pool.query(
          `SELECT numero, patente, fecha_ingreso FROM ots
           WHERE patente <> '' AND fecha_ingreso IS NOT NULL
             AND REPLACE(UPPER(patente), '-', '') = ANY($1::text[])
             AND fecha_ingreso >= $2::date AND fecha_ingreso <= $3::date + interval '16 day'`,
          [patentesNorm, desde, hasta]
        )
      : await pool.query(
          `SELECT numero, patente, fecha_ingreso FROM ots
           WHERE patente <> '' AND fecha_ingreso IS NOT NULL
             AND REPLACE(UPPER(patente), '-', '') = ANY($1::text[])
             AND fecha_ingreso >= $2::date AND fecha_ingreso <= $3::date + interval '16 day'
             AND sucursal = ANY($4::text[])`,
          [patentesNorm, desde, hasta, acc.sucursalesAccesibles]
        );
    otsQuery.rows.forEach(o => {
      const pn = up(String(o.patente || "").trim()).replace(/-/g, "");
      if (!otsPorPatente.has(pn)) otsPorPatente.set(pn, []);
      otsPorPatente.get(pn).push(o);
    });

    const citasQuery = await pool.query(
      `SELECT id, patente, fecha_hora, estado, numero_cita, sucursal FROM citas
       WHERE patente <> '' AND REPLACE(UPPER(patente), '-', '') = ANY($1::text[])`,
      [patentesNorm]
    );
    citasQuery.rows.forEach(c => {
      const pn = up(String(c.patente || "").trim()).replace(/-/g, "");
      if (!citasPorPatente.has(pn)) citasPorPatente.set(pn, []);
      citasPorPatente.get(pn).push(c);
    });
  }

  const estadoLabel = (v) => ({ pendiente: "Pendiente", convertida: "Convertida", no_show: "No llegó" }[v] || v || "");

  const si = (v) => v ? "SI" : "NO";
  const tipoLabel = (v) => (TIPOS_TRABAJO.find(t => t.value === v) || {}).label || v || "";
  const aoa = [["Fecha", "Hora", "Sucursal", "N° Cita", "Cliente", "Rut", "Marca/Modelo", "PPU", "Fono", "Descripción", "Lo espera", "FIR", "Ruta", "Campaña", "Recepcionada", "Días hábiles hasta recepción", "N° OT reactivación", "Alerta: otra cita distinta"]];
  rows.forEach(c => {
    const f = new Date(c.fecha_hora);
    const pn = up(String(c.patente || "").trim()).replace(/-/g, "");

    // Reactivación: la OT más antigua con la misma patente, con fecha de ingreso desde el día
    // del No-Show en adelante y dentro de los 10 días hábiles siguientes.
    let recepcionada = "NO", diasHabiles = "", otEncontrada = "";
    if (pn) {
      const limite = sumarDiasHabiles(f, 10);
      const candidatas = (otsPorPatente.get(pn) || [])
        .filter(o => {
          const fi = soloFecha(o.fecha_ingreso);
          return fi >= soloFecha(f) && fi <= limite;
        })
        .sort((a, b) => new Date(a.fecha_ingreso) - new Date(b.fecha_ingreso));
      if (candidatas.length > 0) {
        recepcionada = "SI";
        diasHabiles = diasHabilesEntre(f, candidatas[0].fecha_ingreso);
        otEncontrada = candidatas[0].numero || "";
      }
    }

    // Alerta: existe otra cita (distinta a esta) con la misma patente, de cualquier estado.
    let alerta = "";
    if (pn) {
      const otras = (citasPorPatente.get(pn) || []).filter(o => o.id !== c.id);
      if (otras.length > 0) {
        otras.sort((a, b) => new Date(a.fecha_hora) - new Date(b.fecha_hora));
        alerta = otras.map(o => {
          const of = new Date(o.fecha_hora);
          return `${o.numero_cita ? "N°" + o.numero_cita + " " : ""}${of.toLocaleDateString("es-CL")} (${estadoLabel(o.estado)})`;
        }).join(" / ");
      }
    }

    aoa.push([
      f.toLocaleDateString("es-CL"), f.toLocaleTimeString("es-CL", { hour: "2-digit", minute: "2-digit" }),
      c.sucursal, c.numero_cita || "", c.cliente || "", "", c.modelo || "", c.patente || "", c.telefono || "",
      tipoLabel(c.tipo), si(c.cliente_espera), si(c.tipo === "fir"), si(c.prueba_ruta), si(c.unidad_campana),
      recepcionada, diasHabiles, otEncontrada, alerta
    ]);
  });
  const wb5 = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb5, XLSX.utils.aoa_to_sheet(aoa), "No-Show");
  const buffer5 = XLSX.write(wb5, { type: "buffer", bookType: "xlsx" });

  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="no-show-${desde.slice(0,10)}-a-${hasta.slice(0,10)}.xlsx"`);
  res.send(buffer5);
});

app.use(express.static(path.join(__dirname, "public")));

const PORT = process.env.PORT || 3000;
// Cada cierto tiempo, revisa si hay citas "pendiente" que ya pasaron 2 horas de su hora agendada
// y las marca "no_show" — así el % de No-Show en los reportes refleja la realidad, sin depender
// de que alguien las marque a mano. Coincide con el aviso rojo de la pantalla (2 horas).
// Para cuidar la cuota de la base de datos (Neon, plan gratuito: cada consulta la mantiene
// despierta y consume cómputo), el barrido corre solo cada 4 horas en segundo plano. Además se
// ejecuta "al vuelo" cuando alguien abre Citas o descarga un reporte que depende del estado de
// las citas, con un mínimo de 5 minutos entre ejecuciones — así nadie ve datos desfasados.
const NOSHOW_INTERVALO_MS = 4 * 60 * 60 * 1000;
const NOSHOW_MIN_ENTRE_EJECUCIONES_MS = 5 * 60 * 1000;
let noShowUltimaEjecucion = 0;
async function marcarNoShowSiHaceFalta() {
  if (Date.now() - noShowUltimaEjecucion < NOSHOW_MIN_ENTRE_EJECUCIONES_MS) return;
  await marcarNoShowAutomatico();
}
// Horario de atención por sucursal (minutos desde medianoche, hora de Chile). Sin sábado ni domingo.
// El barrido programado (cada 4 h) solo corre cuando AL MENOS UNA sucursal está abierta, para no
// despertar la base de datos de noche ni el fin de semana; el barrido "a pedido" al abrir
// Citas/reportes sigue funcionando siempre.
const HORARIOS_SUCURSAL = {
  "Summit Colón": { lj: [8*60, 18*60],       v: [8*60, 17*60] },
  "Matta":        { lj: [8*60, 18*60],       v: [8*60, 17*60] },
  "Rancagua":     { lj: [8*60+30, 18*60+30], v: [8*60+30, 17*60+30] },
  "Calama":       { lj: [8*60+30, 18*60+30], v: [8*60+30, 17*60+30] },
  "Antofagasta":  { lj: [8*60+30, 18*60+30], v: [8*60+30, 17*60+30] }
};
function enHorarioTaller() {
  const f = new Intl.DateTimeFormat("en-GB", { timeZone: "America/Santiago", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(new Date());
  const dia = { Sun:0, Mon:1, Tue:2, Wed:3, Thu:4, Fri:5, Sat:6 }[f.find(x=>x.type==="weekday").value];
  const min = (parseInt(f.find(x=>x.type==="hour").value, 10) % 24) * 60 + parseInt(f.find(x=>x.type==="minute").value, 10);
  if (dia < 1 || dia > 5) return false;
  return Object.values(HORARIOS_SUCURSAL).some(h => { const r = dia === 5 ? h.v : h.lj; return min >= r[0] && min < r[1]; });
}
async function marcarNoShowProgramado() { if (enHorarioTaller()) await marcarNoShowAutomatico(); }
async function marcarNoShowAutomatico() {
  noShowUltimaEjecucion = Date.now();
  try {
    const { rowCount } = await pool.query(
      "UPDATE citas SET estado='no_show' WHERE estado='pendiente' AND fecha_hora < now() - interval '2 hours'"
    );
    if (rowCount > 0) cacheLimpiar();
    if (rowCount > 0) console.log(`No-Show automático: ${rowCount} cita(s) marcada(s) tras 2 horas sin llegar.`);
  } catch (e) {
    console.error("Error marcando No-Show automático:", e.message);
  }
}

initDb()
  .then(() => {
    app.listen(PORT, () => console.log(`Seguimiento de OT corriendo en el puerto ${PORT}`));
    marcarNoShowAutomatico();
    setInterval(marcarNoShowProgramado, NOSHOW_INTERVALO_MS); // cada 4 horas
  })
  .catch(err => {
    console.error("No se pudo inicializar la base de datos:", err.message);
    process.exit(1);
  });
