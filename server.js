// Checador QR — Registro electrónico de jornada laboral
// Sin dependencias externas: requiere Node.js >= 22.13 (usa node:sqlite).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { crearPdf } from './pdf.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const TZ = process.env.TZ_EMPRESA || 'America/Mexico_City';
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'datos', 'checador.db');
const VERSION = '1.2.0';
const QR_VENTANA_S = 30;          // el QR del kiosco cambia cada 30 s
const PASE_MIN = 5;               // minutos para completar el registro tras escanear
const DUPLICADO_MIN = 2;          // evita doble registro del mismo tipo en este lapso
const ACLARACION_DIAS = 15;       // plazo para pedir aclaraciones (disposición Sexta, DOF 16-dic-2026)
const ALTERNATIVO_DIAS = 7;       // antigüedad máxima de un registro guardado sin conexión en el celular
const RESPALDOS_MAX = 30;         // respaldos diarios que se conservan

// ---------------------------------------------------------------- Base de datos
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);
const ddlRegistros = (tabla) => `CREATE TABLE IF NOT EXISTS ${tabla} (
  id INTEGER PRIMARY KEY,
  empleado_id INTEGER NOT NULL REFERENCES empleados(id),
  tipo TEXT NOT NULL CHECK (tipo IN ('ENTRADA','SALIDA','INICIO_DESCANSO','FIN_DESCANSO','ANULACION')),
  fecha_hora TEXT NOT NULL,            -- UTC ISO-8601; hora del servidor salvo en CORRECCION y ALTERNATIVO
  origen TEXT NOT NULL CHECK (origen IN ('QR','CORRECCION','ALTERNATIVO','TELETRABAJO')),
  registrado_por TEXT NOT NULL,        -- 'empleado:<num>' o 'admin:<usuario>'
  kiosco_id INTEGER REFERENCES kioscos(id),
  dispositivo_id INTEGER REFERENCES dispositivos(id),
  ref_id INTEGER REFERENCES registros(id),   -- registro anulado (ANULACION)
  motivo TEXT, ip TEXT, user_agent TEXT, lat REAL, lon REAL, precision_m REAL,
  capturado_en TEXT NOT NULL,          -- momento real de captura (UTC)
  hash_prev TEXT, hash TEXT,
  hash_v INTEGER NOT NULL DEFAULT 1)`; // versión del sello: la 2 también protege celular, IP y ubicación
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS config (clave TEXT PRIMARY KEY, valor TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS admins (
  id INTEGER PRIMARY KEY, usuario TEXT UNIQUE NOT NULL, nombre TEXT NOT NULL,
  pass_hash TEXT NOT NULL, creado_en TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS empleados (
  id INTEGER PRIMARY KEY, numero TEXT UNIQUE NOT NULL, nombre TEXT NOT NULL,
  rfc TEXT, curp TEXT, puesto TEXT, pin_hash TEXT NOT NULL,
  activo INTEGER NOT NULL DEFAULT 1, creado_en TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS dispositivos (
  id INTEGER PRIMARY KEY, empleado_id INTEGER NOT NULL REFERENCES empleados(id),
  token_hash TEXT UNIQUE NOT NULL, user_agent TEXT, creado_en TEXT NOT NULL,
  revocado_en TEXT);
CREATE TABLE IF NOT EXISTS kioscos (
  id INTEGER PRIMARY KEY, nombre TEXT NOT NULL, clave TEXT UNIQUE NOT NULL,
  secreto TEXT NOT NULL, activo INTEGER NOT NULL DEFAULT 1, creado_en TEXT NOT NULL);
${ddlRegistros('registros')};
CREATE INDEX IF NOT EXISTS ix_reg_emp_fecha ON registros(empleado_id, fecha_hora);
CREATE TABLE IF NOT EXISTS bitacora (
  id INTEGER PRIMARY KEY, fecha TEXT NOT NULL, actor TEXT NOT NULL,
  accion TEXT NOT NULL, detalle TEXT);
-- Los registros son inalterables: no se pueden modificar ni borrar.
CREATE TRIGGER IF NOT EXISTS reg_no_update BEFORE UPDATE ON registros
  WHEN OLD.hash IS NOT NULL BEGIN SELECT RAISE(ABORT, 'Registro inalterable'); END;
CREATE TRIGGER IF NOT EXISTS reg_no_delete BEFORE DELETE ON registros
  BEGIN SELECT RAISE(ABORT, 'Registro inalterable'); END;
CREATE TRIGGER IF NOT EXISTS bit_no_update BEFORE UPDATE ON bitacora
  BEGIN SELECT RAISE(ABORT, 'Bitácora inalterable'); END;
CREATE TRIGGER IF NOT EXISTS bit_no_delete BEFORE DELETE ON bitacora
  BEGIN SELECT RAISE(ABORT, 'Bitácora inalterable'); END;
-- Incidencias y sus resoluciones: solo se agregan, con sellos encadenados
CREATE TABLE IF NOT EXISTS incidencias (
  id INTEGER PRIMARY KEY, empleado_id INTEGER NOT NULL REFERENCES empleados(id),
  tipo TEXT NOT NULL, desde TEXT NOT NULL, hasta TEXT NOT NULL,
  comentario TEXT NOT NULL, actor TEXT NOT NULL, fecha TEXT NOT NULL,
  hash_prev TEXT NOT NULL, hash TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS resoluciones (
  id INTEGER PRIMARY KEY, incidencia_id INTEGER NOT NULL UNIQUE REFERENCES incidencias(id),
  aprobada INTEGER NOT NULL, respuesta TEXT NOT NULL, actor TEXT NOT NULL, fecha TEXT NOT NULL,
  hash_prev TEXT NOT NULL, hash TEXT NOT NULL);
-- Documentos electrónicos emitidos: su huella permite comprobar que no se modificaron
CREATE TABLE IF NOT EXISTS documentos (
  id INTEGER PRIMARY KEY, folio TEXT UNIQUE NOT NULL, formato TEXT NOT NULL, desde TEXT NOT NULL, hasta TEXT NOT NULL,
  empleado_id INTEGER, actor TEXT NOT NULL, fecha TEXT NOT NULL, sha256 TEXT NOT NULL);
${['incidencias', 'resoluciones', 'documentos'].map((t) => `
CREATE TRIGGER IF NOT EXISTS ${t}_no_update BEFORE UPDATE ON ${t} BEGIN SELECT RAISE(ABORT, 'Inalterable'); END;
CREATE TRIGGER IF NOT EXISTS ${t}_no_delete BEFORE DELETE ON ${t} BEGIN SELECT RAISE(ABORT, 'Inalterable'); END;`).join('')}
-- Conformidad del trabajador con sus registros de una semana (firma electrónica simple)
CREATE TABLE IF NOT EXISTS conformidades (
  id INTEGER PRIMARY KEY, empleado_id INTEGER NOT NULL REFERENCES empleados(id),
  desde TEXT NOT NULL, hasta TEXT NOT NULL,       -- fechas locales YYYY-MM-DD
  acuerdo INTEGER NOT NULL,                       -- 1 = de acuerdo, 0 = con observación
  comentario TEXT, resumen TEXT NOT NULL, resumen_hash TEXT NOT NULL,
  dispositivo_id INTEGER REFERENCES dispositivos(id), ip TEXT, user_agent TEXT,
  fecha TEXT NOT NULL, hash TEXT NOT NULL);
CREATE TRIGGER IF NOT EXISTS conf_no_update BEFORE UPDATE ON conformidades
  BEGIN SELECT RAISE(ABORT, 'Conformidad inalterable'); END;
CREATE TRIGGER IF NOT EXISTS conf_no_delete BEFORE DELETE ON conformidades
  BEGIN SELECT RAISE(ABORT, 'Conformidad inalterable'); END;
`);
// Migraciones de versiones anteriores
for (const [col, def] of [
  ['horas_semana', 'REAL'],                          // jornada semanal pactada (vacío = máximo legal)
  ['teletrabajo', 'INTEGER NOT NULL DEFAULT 0'],     // puede registrar sin QR (jornada híbrida)
  ['pin_temporal', 'INTEGER NOT NULL DEFAULT 1'],    // NIP asignado por un administrador: hay que cambiarlo
  ['fecha_baja', 'TEXT'],
]) if (!db.prepare('PRAGMA table_info(empleados)').all().some((c) => c.name === col)) db.exec(`ALTER TABLE empleados ADD COLUMN ${col} ${def}`);
if (!db.prepare('PRAGMA table_info(registros)').all().some((c) => c.name === 'hash_v')) {
  // Se reconstruye la tabla con los tipos y orígenes nuevos, copiando cada registro tal cual (mismos sellos).
  const cols = db.prepare('PRAGMA table_info(registros)').all().map((c) => c.name).join(', ');
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec(`BEGIN; DROP TRIGGER reg_no_update; DROP TRIGGER reg_no_delete; ${ddlRegistros('registros_v2')};
    INSERT INTO registros_v2 (${cols}) SELECT ${cols} FROM registros; DROP TABLE registros; ALTER TABLE registros_v2 RENAME TO registros;
    CREATE INDEX IF NOT EXISTS ix_reg_emp_fecha ON registros(empleado_id, fecha_hora);
    CREATE TRIGGER reg_no_update BEFORE UPDATE ON registros WHEN OLD.hash IS NOT NULL BEGIN SELECT RAISE(ABORT, 'Registro inalterable'); END;
    CREATE TRIGGER reg_no_delete BEFORE DELETE ON registros BEGIN SELECT RAISE(ABORT, 'Registro inalterable'); END;
    COMMIT;`);
  db.exec('PRAGMA foreign_keys = ON');
  console.log('Base de datos migrada a la versión 1.2.');
}

// ---------- Jornada legal y horas extra (configurables por si cambia la regulación)
// Calendario de la reforma publicada el 1-may-2026: 48 h (2026), 46 (2027), 44 (2028), 42 (2029), 40 (2030 en adelante).
const CALENDARIO_JORNADA = { 2026: 48, 2027: 46, 2028: 44, 2029: 42 };
const jornadaLegal = (anio) => Number(process.env.JORNADA_SEMANAL) || (anio < 2026 ? 48 : CALENDARIO_JORNADA[anio] ?? 40);
// Horas extra que se pagan al doble por semana; el excedente se paga al triple (art. 68 LFT).
const HORAS_EXTRA_DOBLES = Number(process.env.HORAS_EXTRA_DOBLES || 9);
const TIPOS_MARCA = ['ENTRADA', 'SALIDA', 'INICIO_DESCANSO', 'FIN_DESCANSO'];
const NOMBRE_TIPO = { ENTRADA: 'Entrada', SALIDA: 'Salida', INICIO_DESCANSO: 'Inicio de descanso', FIN_DESCANSO: 'Fin de descanso', ANULACION: 'Anulación' };

const NOMBRE_ORIGEN = { QR: 'QR', CORRECCION: 'Corrección', ALTERNATIVO: 'Registro alternativo', TELETRABAJO: 'Teletrabajo' };
const TIPOS_INCIDENCIA = { VACACIONES: 'Vacaciones', INCAPACIDAD: 'Incapacidad', PERMISO: 'Permiso', COMISION: 'Comisión de trabajo',
  FALTA_JUSTIFICADA: 'Inasistencia justificada', FALTA: 'Inasistencia', OMISION: 'Omisión de registro', FALLA_TECNICA: 'Falla técnica',
  ACLARACION: 'Aclaración o corrección', OTRA: 'Otra' };

const ahora = () => new Date().toISOString();
const cfg = (k) => db.prepare('SELECT valor FROM config WHERE clave=?').get(k)?.valor;
const setCfg = (k, v) => db.prepare('INSERT OR REPLACE INTO config VALUES (?,?)').run(k, v);
if (!cfg('secreto')) setCfg('secreto', crypto.randomBytes(32).toString('hex'));
const SECRETO = cfg('secreto');
// Datos de la persona empleadora: se capturan en el panel; las variables de entorno son el valor inicial.
const empresa = () => ({
  razon_social: cfg('razon_social') || process.env.EMPRESA || 'Mi Empresa S.A. de C.V.',
  rfc: cfg('empresa_rfc') || process.env.EMPRESA_RFC || '',
  registro_patronal: cfg('registro_patronal') || process.env.REGISTRO_PATRONAL || '',
});

// ---------------------------------------------------------------- Utilidades
function hashPass(p) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(String(p), salt, 32).toString('hex');
}
function checkPass(p, stored) {
  const [salt, h] = String(stored).split(':');
  const calc = crypto.scryptSync(String(p), salt, 32);
  return crypto.timingSafeEqual(calc, Buffer.from(h, 'hex'));
}
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const hmac = (key, s) => crypto.createHmac('sha256', key).update(s).digest('base64url');
const randTok = (n = 32) => crypto.randomBytes(n).toString('base64url');

function bitacora(actor, accion, detalle) {
  db.prepare('INSERT INTO bitacora (fecha, actor, accion, detalle) VALUES (?,?,?,?)')
    .run(ahora(), actor, accion, detalle ? JSON.stringify(detalle) : null);
}

// Administrador inicial
if (!db.prepare('SELECT 1 FROM admins LIMIT 1').get()) {
  const u = process.env.ADMIN_USER || 'admin';
  const p = process.env.ADMIN_PASSWORD || crypto.randomBytes(9).toString('base64url');
  db.prepare('INSERT INTO admins (usuario, nombre, pass_hash, creado_en) VALUES (?,?,?,?)')
    .run(u, 'Administrador', hashPass(p), ahora());
  console.log(`\n  Administrador inicial creado → usuario: ${u}  contraseña: ${process.env.ADMIN_PASSWORD ? '(la de ADMIN_PASSWORD)' : p}`);
  console.log('  ¡Cámbiela al entrar por primera vez!\n');
}

// ---------- Zona horaria
function tzOffsetMs(date, tz = TZ) {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const p = Object.fromEntries(f.formatToParts(date).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}
// 'YYYY-MM-DDTHH:mm' en hora local de la empresa → Date (UTC)
function localAUtc(str) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?$/.exec(String(str || ''));
  if (!m) return null;
  const guess = Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0));
  let t = guess - tzOffsetMs(new Date(guess));
  t = guess - tzOffsetMs(new Date(t));
  return new Date(t);
}
const fmtFecha = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
const fmtHora = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const fechaLocal = (iso) => fmtFecha.format(new Date(iso));
const horaLocal = (iso) => fmtHora.format(new Date(iso));
const hoyLocal = () => fechaLocal(ahora());
function rangoUtc(desde, hasta) {
  const d = localAUtc(desde || hoyLocal());
  const h = localAUtc(hasta || desde || hoyLocal());
  if (!d || !h) return null;
  return [d.toISOString(), new Date(h.getTime() + 86400000).toISOString()];
}

// ---------- Registros con cadena de integridad (hash encadenado)
function camposHash(r) {
  const base = [r.id, r.empleado_id, r.tipo, r.fecha_hora, r.origen, r.registrado_por,
    r.kiosco_id ?? '', r.ref_id ?? '', r.motivo ?? '', r.capturado_en];
  if (r.hash_v >= 2) base.push(r.hash_v, r.dispositivo_id ?? '', r.ip ?? '', r.user_agent ?? '', r.lat ?? '', r.lon ?? '', r.precision_m ?? '');
  return base.join('|');
}
function insertarRegistro(r) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const prev = db.prepare('SELECT hash FROM registros ORDER BY id DESC LIMIT 1').get()?.hash || 'GENESIS';
    const capturado = ahora();
    const info = db.prepare(`INSERT INTO registros
      (empleado_id, tipo, fecha_hora, origen, registrado_por, kiosco_id, dispositivo_id, ref_id,
       motivo, ip, user_agent, lat, lon, precision_m, capturado_en, hash_prev, hash_v)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,2)`).run(
      r.empleado_id, r.tipo, r.fecha_hora || capturado, r.origen, r.registrado_por,
      r.kiosco_id ?? null, r.dispositivo_id ?? null, r.ref_id ?? null, r.motivo ?? null,
      r.ip ?? null, r.user_agent ?? null, r.lat ?? null, r.lon ?? null, r.precision_m ?? null,
      capturado, prev);
    const id = Number(info.lastInsertRowid);
    const row = db.prepare('SELECT * FROM registros WHERE id=?').get(id);
    const h = sha256(prev + '|' + camposHash(row));
    db.prepare('UPDATE registros SET hash=? WHERE id=?').run(h, id);
    db.exec('COMMIT');
    return { ...row, hash: h };
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}
function verificarCadena() {
  let prev = 'GENESIS', n = 0;
  for (const r of db.prepare('SELECT * FROM registros ORDER BY id').iterate()) {
    n++;
    if (r.hash_prev !== prev || r.hash !== sha256(prev + '|' + camposHash(r)))
      return { ok: false, total: n, fallo_en: r.id };
    prev = r.hash;
  }
  const ultimo = prev;
  // También se revisan las cadenas de incidencias y resoluciones
  for (const tabla of Object.keys(CAMPOS_CADENA)) {
    prev = 'GENESIS';
    for (const r of db.prepare(`SELECT * FROM ${tabla} ORDER BY id`).iterate()) {
      if (r.hash_prev !== prev || r.hash !== selloFila(tabla, r)) return { ok: false, total: n, tabla, fallo_en: r.id };
      prev = r.hash;
    }
  }
  return { ok: true, total: n, ultimo_hash: ultimo };
}
const CAMPOS_CADENA = {
  incidencias: ['empleado_id', 'tipo', 'desde', 'hasta', 'comentario', 'actor', 'fecha'],
  resoluciones: ['incidencia_id', 'aprobada', 'respuesta', 'actor', 'fecha'],
};
const selloFila = (tabla, r) => sha256(JSON.stringify([r.hash_prev, ...CAMPOS_CADENA[tabla].map((c) => r[c])]));
function insertarEnCadena(tabla, fila) {   // DatabaseSync es síncrono: nadie más puede insertar entre ambas consultas
  const r = { ...fila, fecha: ahora(), hash_prev: db.prepare(`SELECT hash FROM ${tabla} ORDER BY id DESC LIMIT 1`).get()?.hash || 'GENESIS' };
  const cols = [...CAMPOS_CADENA[tabla], 'hash_prev', 'hash'];
  r.hash = selloFila(tabla, r);
  return Number(db.prepare(`INSERT INTO ${tabla} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map((c) => r[c])).lastInsertRowid);
}
const FECHA = /^\d{4}-\d{2}-\d{2}$/;
function crearIncidencia(empleadoId, b, actor) {
  exigir(TIPOS_INCIDENCIA[b.tipo], 400, 'Selecciona el tipo de incidencia');
  const desde = String(b.desde || ''), hasta = String(b.hasta || b.desde || '');
  exigir(FECHA.test(desde) && FECHA.test(hasta) && localAUtc(desde) && desde <= hasta, 400, 'Revisa las fechas de la incidencia');
  const comentario = String(b.comentario || '').trim().slice(0, 1000);
  exigir(comentario.length >= 5, 400, 'Describe la incidencia (mín. 5 caracteres)');
  return insertarEnCadena('incidencias', { empleado_id: empleadoId, tipo: b.tipo, desde, hasta, comentario, actor });
}
function resolverIncidencia(id, aprobada, respuesta, actor) {
  exigir(db.prepare('SELECT 1 FROM incidencias WHERE id=?').get(id), 404, 'Incidencia no encontrada');
  exigir(!db.prepare('SELECT 1 FROM resoluciones WHERE incidencia_id=?').get(id), 409, 'Esa incidencia ya fue resuelta');
  insertarEnCadena('resoluciones', { incidencia_id: id, aprobada: aprobada ? 1 : 0, respuesta, actor });
}
function listarIncidencias({ desde, hasta, empleadoId, pendientes }) {
  let sql = `SELECT i.*, e.numero, e.nombre, r.aprobada, r.respuesta, r.actor AS resolvio, r.fecha AS resuelta_en
    FROM incidencias i JOIN empleados e ON e.id=i.empleado_id LEFT JOIN resoluciones r ON r.incidencia_id=i.id WHERE 1=1`;
  const p = [];
  if (pendientes) sql += ' AND r.id IS NULL';
  if (desde) { sql += ' AND i.hasta >= ?'; p.push(desde); }
  if (hasta) { sql += ' AND i.desde <= ?'; p.push(hasta); }
  if (empleadoId) { sql += ' AND i.empleado_id = ?'; p.push(Number(empleadoId)); }
  const local = (f) => f ? `${fechaLocal(f)} ${horaLocal(f)}` : null;
  return db.prepare(sql + ' ORDER BY i.id DESC').all(...p).map((i) => ({ id: i.id, empleado_id: i.empleado_id, numero: i.numero, nombre: i.nombre,
    tipo: i.tipo, nombre_tipo: TIPOS_INCIDENCIA[i.tipo] || i.tipo, desde: i.desde, hasta: i.hasta, comentario: i.comentario, actor: i.actor, fecha: local(i.fecha),
    estado: i.aprobada === null ? 'Pendiente' : i.aprobada ? 'Aprobada' : 'Rechazada', respuesta: i.respuesta, resolvio: i.resolvio, resuelta_en: local(i.resuelta_en) }));
}

// ---------- Cálculo de jornadas (ENTRADA → [descansos] → SALIDA)
function calcularJornadas(desdeIso, hastaIso, empleadoId) {
  // Se amplía el rango 1 día hacia atrás para captar entradas de turnos nocturnos.
  const desdeExt = new Date(new Date(desdeIso).getTime() - 86400000).toISOString();
  // y 1 día hacia adelante para captar la salida de los turnos que cruzan la medianoche.
  const hastaExt = new Date(new Date(hastaIso).getTime() + 86400000).toISOString();
  const params = [desdeExt, hastaExt];
  let sql = `SELECT r.*, e.numero, e.nombre FROM registros r JOIN empleados e ON e.id=r.empleado_id
    WHERE r.tipo IN ('ENTRADA','SALIDA','INICIO_DESCANSO','FIN_DESCANSO') AND r.fecha_hora >= ? AND r.fecha_hora < ?
    AND r.id NOT IN (SELECT ref_id FROM registros WHERE tipo='ANULACION' AND ref_id IS NOT NULL)`;
  if (empleadoId) { sql += ' AND r.empleado_id=?'; params.push(Number(empleadoId)); }
  sql += ' ORDER BY r.empleado_id, r.fecha_hora, r.id';
  const filas = db.prepare(sql).all(...params);
  const out = [];
  const ms = (a, b) => new Date(b.fecha_hora) - new Date(a.fecha_hora);
  const cerrar = (j) => {
    const ref = j.entrada || j.salida;
    if (ref.fecha_hora < desdeIso || ref.fecha_hora >= hastaIso) return;   // pertenece a un día fuera del rango
    const obs = [...j.obs];
    if (j.descansoAbierto) {
      if (j.salida) { j.descansos.push([j.descansoAbierto, j.salida]); obs.push('Descanso sin registro de fin'); }
      else obs.push('Descanso sin registro de fin');
    }
    const total = j.entrada && j.salida ? ms(j.entrada, j.salida) / 3600000 : null;
    const descanso = j.descansos.reduce((s, [a, b]) => s + ms(a, b), 0) / 3600000;
    if (!j.salida) obs.push('Sin registro de salida');
    if (!j.entrada) obs.push('Salida sin entrada');
    if ([j.entrada, j.salida, ...j.descansos.flat()].some((x) => x && x.origen === 'CORRECCION')) obs.push('Incluye corrección');
    if ([j.entrada, j.salida, ...j.descansos.flat()].some((x) => x && x.origen === 'ALTERNATIVO')) obs.push('Incluye registro alternativo');
    if ([j.entrada, j.salida].some((x) => x && x.origen === 'TELETRABAJO')) obs.push('Teletrabajo');
    if (total !== null && total > 16) obs.push('Jornada mayor a 16 h, revisar');
    const r2 = (x) => Math.round(x * 100) / 100;
    out.push({
      empleado_id: ref.empleado_id, numero: ref.numero, nombre: ref.nombre,
      fecha: fechaLocal(ref.fecha_hora),
      entrada: j.entrada ? horaLocal(j.entrada.fecha_hora) : null,
      salida: j.salida ? horaLocal(j.salida.fecha_hora) : null,
      salida_fecha: j.salida ? fechaLocal(j.salida.fecha_hora) : null,
      entrada_id: j.entrada?.id ?? null, salida_id: j.salida?.id ?? null,
      descansos: j.descansos.map(([a, b]) => `${horaLocal(a.fecha_hora).slice(0, 5)}–${horaLocal(b.fecha_hora).slice(0, 5)}`).join(', '),
      horas_presencia: total === null ? null : r2(total),
      horas_descanso: r2(descanso),
      horas: total === null ? null : r2(total - descanso),     // horas efectivas trabajadas
      observaciones: [...new Set(obs)].join('; '),
    });
  };
  let abierta = null, empActual = null;
  const nueva = (entrada) => ({ entrada, salida: null, descansos: [], descansoAbierto: null, obs: [] });
  for (const f of filas) {
    if (f.empleado_id !== empActual) { if (abierta) cerrar(abierta); abierta = null; empActual = f.empleado_id; }
    if (f.tipo === 'ENTRADA') {
      if (abierta) cerrar(abierta);
      abierta = nueva(f);
    } else if (f.tipo === 'SALIDA') {
      if (abierta) { abierta.salida = f; cerrar(abierta); abierta = null; }
      else { const j = nueva(null); j.salida = f; cerrar(j); }
    } else if (f.tipo === 'INICIO_DESCANSO') {
      if (abierta && !abierta.descansoAbierto) abierta.descansoAbierto = f;
      else if (abierta) abierta.obs.push('Inicio de descanso duplicado');
    } else if (f.tipo === 'FIN_DESCANSO') {
      if (abierta?.descansoAbierto) { abierta.descansos.push([abierta.descansoAbierto, f]); abierta.descansoAbierto = null; }
      else if (abierta) abierta.obs.push('Fin de descanso sin inicio');
    }
  }
  if (abierta) cerrar(abierta);
  return out;
}

// ---------- Horas extra por semana (lunes a domingo)
const sumarDias = (fecha, n) => { const d = new Date(fecha + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const lunesDe = (fecha) => { const d = new Date(fecha + 'T12:00:00Z'); return sumarDias(fecha, -((d.getUTCDay() + 6) % 7)); };
function calcularSemanas(desde, hasta, empleadoId) {
  const ini = lunesDe(desde || hoyLocal()), fin = sumarDias(lunesDe(hasta || desde || hoyLocal()), 6);
  const [d, h] = rangoUtc(ini, fin);
  const jornadas = calcularJornadas(d, h, empleadoId);
  const emps = Object.fromEntries(db.prepare('SELECT id, numero, nombre, rfc, curp, puesto, horas_semana FROM empleados').all().map((e) => [e.id, e]));
  const semanas = {};
  for (const j of jornadas) {
    const lunes = lunesDe(j.fecha), clave = `${j.empleado_id}|${lunes}`;
    const s = semanas[clave] ??= { empleado_id: j.empleado_id, numero: j.numero, nombre: j.nombre, desde: lunes, hasta: sumarDias(lunes, 6),
      dias: new Set(), horas: 0, descanso: 0, incidencias: 0, jornadas: [] };
    s.dias.add(j.fecha); s.horas += j.horas || 0; s.descanso += j.horas_descanso || 0; if (j.observaciones) s.incidencias++;
    s.jornadas.push(j);
  }
  return Object.values(semanas).map((s) => {
    const limite = Math.min(emps[s.empleado_id]?.horas_semana || Infinity, jornadaLegal(Number(s.desde.slice(0, 4))));
    const extra = Math.max(0, s.horas - limite);
    const r2 = (x) => Math.round(x * 100) / 100;
    // Reparto por día: las horas son ordinarias hasta agotar la jornada semanal; lo que sigue es extraordinario.
    let quedan = limite;
    for (const j of s.jornadas) {
      j.horas_ordinarias = j.horas === null ? null : r2(Math.min(j.horas, quedan));
      j.horas_extra = j.horas === null ? null : r2(j.horas - j.horas_ordinarias);
      quedan = Math.max(0, quedan - (j.horas || 0));
    }
    const conf = db.prepare('SELECT * FROM conformidades WHERE empleado_id=? AND desde=? AND hasta=? ORDER BY id DESC LIMIT 1')
      .get(s.empleado_id, s.desde, s.hasta);
    const resumenHash = sha256(resumenSemana(s.jornadas));
    return { ...s, dias: s.dias.size, horas: r2(s.horas), descanso: r2(s.descanso), jornada_semanal: limite, horas_ordinarias: r2(s.horas - extra),
      horas_extra: r2(extra), extra_dobles: r2(Math.min(extra, HORAS_EXTRA_DOBLES)), extra_triples: r2(Math.max(0, extra - HORAS_EXTRA_DOBLES)),
      resumen_hash: resumenHash,
      conformidad: conf ? { acuerdo: !!conf.acuerdo, comentario: conf.comentario, fecha: `${fechaLocal(conf.fecha)} ${horaLocal(conf.fecha)}`,
        vigente: conf.resumen_hash === resumenHash, sello: conf.hash.slice(0, 16) } : null };
  }).sort((a, b) => a.desde.localeCompare(b.desde) || a.nombre.localeCompare(b.nombre));
}
// Jornadas de un periodo con sus horas ordinarias y extraordinarias (se calculan con la semana completa)
const jornadasPeriodo = (desde, hasta, empleadoId) => calcularSemanas(desde, hasta, empleadoId).flatMap((s) => s.jornadas)
  .filter((j) => j.fecha >= desde && j.fecha <= hasta).sort((a, b) => a.nombre.localeCompare(b.nombre) || a.empleado_id - b.empleado_id || a.fecha.localeCompare(b.fecha));
// Resumen canónico de una semana: lo que el trabajador confirma con su conformidad.
const resumenSemana = (jornadas) => JSON.stringify(jornadas.map((j) =>
  [j.fecha, j.entrada, j.salida_fecha, j.salida, j.descansos, j.horas]));

// ---------- Tokens de kiosco (QR rotativo) y pases de registro
const ventanaActual = () => Math.floor(Date.now() / 1000 / QR_VENTANA_S);
function tokenKiosco(k, win = ventanaActual()) {
  return `${k.id}.${win}.${hmac(k.secreto, `${k.id}.${win}`).slice(0, 22)}`;
}
function validarTokenKiosco(t) {
  const [id, win, sig] = String(t || '').split('.');
  if (!id || !win || !sig) return null;
  const k = db.prepare('SELECT * FROM kioscos WHERE id=? AND activo=1').get(Number(id));
  if (!k) return null;
  const w = Number(win), cur = ventanaActual();
  if (!(w === cur || w === cur - 1)) return null;          // vigencia: 30–60 s
  const esperado = tokenKiosco(k, w).split('.')[2];
  if (esperado.length !== sig.length || !crypto.timingSafeEqual(Buffer.from(esperado), Buffer.from(sig))) return null;
  return k;
}
const pases = new Map();   // pase -> { kiosco_id, expira }
setInterval(() => { const n = Date.now(); for (const [k, v] of pases) if (v.expira < n) pases.delete(k); }, 60000).unref();

// ---------- Cookies y sesiones
function cookies(req) {
  return Object.fromEntries((req.headers.cookie || '').split(';').map((c) => c.trim().split('='))
    .filter((x) => x[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
}
function esHttps(req) { return req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https'; }
function setCookie(res, req, nombre, valor, maxAgeS) {
  const partes = [`${nombre}=${encodeURIComponent(valor)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeS}`];
  if (esHttps(req)) partes.push('Secure');
  const prev = res.getHeader('Set-Cookie') || [];
  res.setHeader('Set-Cookie', [...prev, partes.join('; ')]);
}
function sesionAdmin(req) {
  const c = cookies(req).adm;
  if (!c) return null;
  const [id, exp, sig] = c.split('.');
  if (!sig || hmac(SECRETO, `adm.${id}.${exp}`) !== sig || Number(exp) < Date.now()) return null;
  return db.prepare('SELECT id, usuario, nombre FROM admins WHERE id=?').get(Number(id)) || null;
}
function dispositivoActual(req) {
  const t = cookies(req).disp;
  if (!t) return null;
  return db.prepare(`SELECT d.id AS dispositivo_id, e.* FROM dispositivos d JOIN empleados e ON e.id=d.empleado_id
    WHERE d.token_hash=? AND d.revocado_en IS NULL AND e.activo=1`).get(sha256(t)) || null;
}
function ip(req) { return (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress; }

// Límite de intentos de PIN / contraseña
const intentos = new Map();
function bloqueado(clave) { const x = intentos.get(clave); return x && x.hasta > Date.now(); }
function fallo(clave) {
  const x = intentos.get(clave) || { n: 0, hasta: 0 };
  x.n++; if (x.n >= 5) { x.hasta = Date.now() + 15 * 60000; x.n = 0; }
  intentos.set(clave, x);
}

// ---------------------------------------------------------------- HTTP
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
function enviarJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function enviarArchivo(res, archivo) {
  const p = path.join(__dirname, 'public', archivo);
  if (!p.startsWith(path.join(__dirname, 'public')) || !fs.existsSync(p)) return enviarJson(res, 404, { error: 'No encontrado' });
  res.writeHead(200, { 'Content-Type': MIME[path.extname(p)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  fs.createReadStream(p).pipe(res);
}
function textoCsv(encabezados, filas) {
  const esc = (v) => { let s = v === null || v === undefined ? '' : String(v); if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = "'" + s; return /[",\n\r;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return '\ufeff' + [encabezados.map((h) => esc(h[1])).join(','),
    ...filas.map((f) => encabezados.map((h) => esc(f[h[0]])).join(','))].join('\r\n');
}
function enviarCsv(res, nombre, encabezados, filas) {
  res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${nombre}"` });
  res.end(textoCsv(encabezados, filas));
}
async function leerJson(req) {
  let body = '';
  for await (const chunk of req) { body += chunk; if (body.length > 100000) throw new Error('Cuerpo demasiado grande'); }
  return body ? JSON.parse(body) : {};
}
class ErrorHttp extends Error { constructor(code, msg) { super(msg); this.code = code; } }
const exigir = (cond, code, msg) => { if (!cond) throw new ErrorHttp(code, msg); };

function ultimoRegistro(empleadoId) {
  return db.prepare(`SELECT tipo, fecha_hora FROM registros WHERE empleado_id=? AND tipo <> 'ANULACION'
    AND id NOT IN (SELECT ref_id FROM registros WHERE tipo='ANULACION' AND ref_id IS NOT NULL)
    ORDER BY fecha_hora DESC, id DESC LIMIT 1`).get(empleadoId);
}
// Acciones posibles según el último registro; la primera es la sugerida.
function opciones(ult) {
  if (!ult || ult.tipo === 'SALIDA' || Date.now() - new Date(ult.fecha_hora) > 18 * 3600000) return ['ENTRADA', 'SALIDA'];
  if (ult.tipo === 'INICIO_DESCANSO') return ['FIN_DESCANSO', 'SALIDA'];
  return ['SALIDA', 'INICIO_DESCANSO'];   // ENTRADA o FIN_DESCANSO
}
function estado(ult) {
  if (!ult) return 'SIN REGISTRO HOY';
  const vigente = Date.now() - new Date(ult.fecha_hora) < 18 * 3600000;
  if (vigente && ult.tipo === 'INICIO_DESCANSO') return 'EN DESCANSO';
  if (vigente && ult.tipo !== 'SALIDA') return 'DENTRO';
  return fechaLocal(ult.fecha_hora) === hoyLocal() ? 'SALIÓ' : 'SIN REGISTRO HOY';
}
const fmtUlt = (u) => u ? { tipo: u.tipo, nombre_tipo: NOMBRE_TIPO[u.tipo], fecha: fechaLocal(u.fecha_hora), hora: horaLocal(u.fecha_hora) } : null;

const rutas = {
  // ---------- Kiosco
  'GET /api/kiosco/token': (req, res, q) => {
    const k = db.prepare('SELECT * FROM kioscos WHERE clave=? AND activo=1').get(q.get('k') || '');
    exigir(k, 403, 'Clave de kiosco inválida');
    const restante = QR_VENTANA_S - Math.floor(Date.now() / 1000) % QR_VENTANA_S;
    enviarJson(res, 200, { token: tokenKiosco(k), kiosco: k.nombre, empresa: empresa().razon_social, renovar_en_s: restante,
      hora: horaLocal(ahora()), fecha: hoyLocal() });
  },

  // ---------- Celular del trabajador
  'POST /api/escaneo': async (req, res) => {
    const { t } = await leerJson(req);
    const k = validarTokenKiosco(t);
    exigir(k, 400, 'El código QR expiró o no es válido. Vuelve a escanear el código de la pantalla.');
    const pase = randTok(18);
    pases.set(pase, { kiosco_id: k.id, expira: Date.now() + PASE_MIN * 60000 });
    enviarJson(res, 200, { pase, kiosco: k.nombre, empresa: empresa().razon_social });
  },
  'GET /api/yo': (req, res) => {
    const e = dispositivoActual(req);
    if (!e) return enviarJson(res, 200, { vinculado: false, empresa: empresa().razon_social });
    const ult = ultimoRegistro(e.id);
    enviarJson(res, 200, { vinculado: true, empresa: empresa().razon_social, empleado: { numero: e.numero, nombre: e.nombre, puesto: e.puesto },
      teletrabajo: !!e.teletrabajo, cambiar_pin: !!e.pin_temporal, tipos_incidencia: TIPOS_INCIDENCIA, hoy: hoyLocal(), aclaracion_desde: sumarDias(hoyLocal(), -ACLARACION_DIAS),
      ultimo: fmtUlt(ult), opciones: opciones(ult), nombres: NOMBRE_TIPO });
  },
  'POST /api/vincular': async (req, res) => {
    const { numero, pin } = await leerJson(req);
    const clave = 'pin:' + String(numero || '').trim();
    exigir(!bloqueado(clave), 429, 'Demasiados intentos. Espera 15 minutos.');
    const e = db.prepare('SELECT * FROM empleados WHERE numero=? AND activo=1').get(String(numero || '').trim());
    if (!e || !checkPass(String(pin || ''), e.pin_hash)) { fallo(clave); throw new ErrorHttp(401, 'Número de empleado o NIP incorrecto'); }
    intentos.delete(clave);
    const tok = randTok();
    db.exec('BEGIN');
    // Un solo celular activo por persona: vincular uno nuevo revoca los anteriores.
    db.prepare('UPDATE dispositivos SET revocado_en=? WHERE empleado_id=? AND revocado_en IS NULL').run(ahora(), e.id);
    db.prepare('INSERT INTO dispositivos (empleado_id, token_hash, user_agent, creado_en) VALUES (?,?,?,?)')
      .run(e.id, sha256(tok), req.headers['user-agent'] || '', ahora());
    db.exec('COMMIT');
    bitacora(`empleado:${e.numero}`, 'vincular_dispositivo', { ip: ip(req), ua: req.headers['user-agent'] });
    setCookie(res, req, 'disp', tok, 400 * 86400);
    enviarJson(res, 200, { ok: true });
  },
  // El NIP definitivo solo lo conoce la persona trabajadora: así sus registros le son atribuibles (no repudio).
  'POST /api/cambiar-pin': async (req, res) => {
    const b = await leerJson(req);
    const e = dispositivoActual(req);
    exigir(e, 401, 'Celular no vinculado');
    const clave = 'pin:' + e.numero;
    exigir(!bloqueado(clave), 429, 'Demasiados intentos. Espera 15 minutos.');
    if (!checkPass(String(b.actual || ''), e.pin_hash)) { fallo(clave); throw new ErrorHttp(400, 'Tu NIP actual no es correcto'); }
    exigir(/^\d{4,8}$/.test(String(b.nuevo || '')), 400, 'El NIP nuevo debe ser de 4 a 8 dígitos');
    exigir(String(b.nuevo) !== String(b.actual), 400, 'El NIP nuevo debe ser distinto del actual');
    db.prepare('UPDATE empleados SET pin_hash=?, pin_temporal=0 WHERE id=?').run(hashPass(b.nuevo), e.id);
    bitacora(`empleado:${e.numero}`, 'cambiar_nip', { ip: ip(req) });
    enviarJson(res, 200, { ok: true });
  },
  // Registro alternativo: marcas guardadas en el celular mientras no había conexión.
  'POST /api/registro-alternativo': async (req, res) => {
    const b = await leerJson(req);
    const e = dispositivoActual(req);
    exigir(e, 401, 'Celular no vinculado');
    exigir(String(e.numero) === String(b.numero), 409, 'Este registro pertenece a otra persona');
    exigir(TIPOS_MARCA.includes(b.tipo), 400, 'Tipo de registro inválido');
    exigir(Number.isFinite(b.hora) && Number.isFinite(b.enviado), 400, 'Hora inválida');
    // Si el reloj del celular está desfasado, se corrige con la hora del servidor al momento del envío.
    const desfase = Date.now() - b.enviado, real = b.hora + desfase;
    exigir(real <= Date.now() + 1000 && real > Date.now() - ALTERNATIVO_DIAS * 86400000, 400, `Solo se aceptan registros de los últimos ${ALTERNATIVO_DIAS} días. Pide una aclaración.`);
    exigir(/^[\w-]{8,40}$/.test(b.uid || ''), 400, 'Identificador inválido');
    const marca = `[${b.uid}]`;
    const previo = db.prepare("SELECT id FROM registros WHERE empleado_id=? AND origen='ALTERNATIVO' AND motivo LIKE ?").get(e.id, '%' + marca);
    if (previo) return enviarJson(res, 200, { ok: true, folio: previo.id });   // reintento de un envío que sí llegó
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    const r = insertarRegistro({ empleado_id: e.id, tipo: b.tipo, fecha_hora: new Date(Math.min(real, Date.now())).toISOString(), origen: 'ALTERNATIVO',
      registrado_por: `empleado:${e.numero}`, dispositivo_id: e.dispositivo_id, ip: ip(req), user_agent: req.headers['user-agent'] || '',
      lat: num(b.lat), lon: num(b.lon), precision_m: num(b.precision),
      motivo: `Guardado sin conexión en el celular; hora del celular ${new Date(b.hora).toISOString()}, ajuste ${Math.round(desfase / 1000)} s ${marca}` });
    enviarJson(res, 200, { ok: true, folio: r.id });
  },
  'GET /api/mis-incidencias': (req, res) => {
    const e = dispositivoActual(req);
    exigir(e, 401, 'Celular no vinculado');
    enviarJson(res, 200, listarIncidencias({ empleadoId: e.id }).slice(0, 50));
  },
  'POST /api/incidencia': async (req, res) => {
    const b = await leerJson(req);
    const e = dispositivoActual(req);
    exigir(e, 401, 'Celular no vinculado');
    if (b.tipo === 'ACLARACION') {
      b.hasta = b.desde;
      exigir(b.desde <= hoyLocal() && b.desde >= sumarDias(hoyLocal(), -ACLARACION_DIAS), 400, `Las aclaraciones se piden dentro de los ${ACLARACION_DIAS} días siguientes al registro`);
    }
    enviarJson(res, 200, { ok: true, folio: crearIncidencia(e.id, b, `empleado:${e.numero}`) });
  },
  'POST /api/desvincular': (req, res) => {
    const e = dispositivoActual(req);
    if (e) {
      db.prepare('UPDATE dispositivos SET revocado_en=? WHERE id=?').run(ahora(), e.dispositivo_id);
      bitacora(`empleado:${e.numero}`, 'desvincular_dispositivo', null);
    }
    setCookie(res, req, 'disp', '', 0);
    enviarJson(res, 200, { ok: true });
  },
  'POST /api/registrar': async (req, res) => {
    const b = await leerJson(req);
    const e = dispositivoActual(req);
    exigir(e, 401, 'Este celular no está vinculado. Ingresa tu número y NIP.');
    exigir(!e.pin_temporal, 403, 'Primero cambia tu NIP por uno que solo tú conozcas.');
    const remoto = b.teletrabajo === true;
    exigir(!remoto || e.teletrabajo, 403, 'No tienes habilitado el registro de teletrabajo');
    const p = remoto ? { kiosco_id: null } : pases.get(b.pase);
    exigir(remoto || (p && p.expira > Date.now()), 400, 'El tiempo para registrar expiró. Vuelve a escanear el código QR.');
    exigir(TIPOS_MARCA.includes(b.tipo), 400, 'Tipo de registro inválido');
    const ult = ultimoRegistro(e.id);
    exigir(!(ult && ult.tipo === b.tipo && Date.now() - new Date(ult.fecha_hora) < DUPLICADO_MIN * 60000), 409,
      `Ya registraste "${NOMBRE_TIPO[b.tipo].toLowerCase()}" hace un momento.`);
    exigir(opciones(ult).includes(b.tipo), 409, `No puedes registrar "${NOMBRE_TIPO[b.tipo].toLowerCase()}" ahora. Vuelve a escanear el código.`);
    pases.delete(b.pase);
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    const r = insertarRegistro({
      empleado_id: e.id, tipo: b.tipo, origen: remoto ? 'TELETRABAJO' : 'QR', registrado_por: `empleado:${e.numero}`,
      kiosco_id: p.kiosco_id, dispositivo_id: e.dispositivo_id, ip: ip(req), user_agent: req.headers['user-agent'] || '',
      lat: num(b.lat), lon: num(b.lon), precision_m: num(b.precision),
    });
    enviarJson(res, 200, { ok: true, folio: r.id, tipo: r.tipo, nombre_tipo: NOMBRE_TIPO[r.tipo], fecha: fechaLocal(r.fecha_hora),
      hora: horaLocal(r.fecha_hora), sello: r.hash.slice(0, 12), nombre: e.nombre });
  },
  'GET /api/mis-registros': (req, res, q) => {
    const e = dispositivoActual(req);
    exigir(e, 401, 'Celular no vinculado');
    const hasta = hoyLocal();
    const desde = sumarDias(hasta, -7 * Math.min(160, Math.max(5, Number(q.get('semanas')) || 5)) + 1);
    const semanas = calcularSemanas(desde, hasta, e.id).reverse().map(({ jornadas, ...s }) => ({
      ...s, cerrada: s.hasta < hasta, jornadas: jornadas.slice().reverse() }));
    enviarJson(res, 200, { nombre: e.nombre, semanas });
  },
  // El trabajador confirma (o hace observaciones a) sus registros de una semana ya terminada.
  'POST /api/conformidad': async (req, res) => {
    const b = await leerJson(req);
    const e = dispositivoActual(req);
    exigir(e, 401, 'Celular no vinculado');
    exigir(/^\d{4}-\d{2}-\d{2}$/.test(b.desde || '') && lunesDe(b.desde) === b.desde, 400, 'Semana inválida');
    const hasta = sumarDias(b.desde, 6);
    exigir(hasta < hoyLocal(), 400, 'Solo puedes confirmar semanas que ya terminaron');
    exigir(b.acuerdo || String(b.comentario || '').trim().length >= 5, 400, 'Escribe tu observación (mín. 5 caracteres)');
    const s = calcularSemanas(b.desde, b.desde, e.id)[0];
    exigir(s, 404, 'No hay registros en esa semana');
    exigir(!(s.conformidad && s.conformidad.vigente), 409, 'Ya respondiste por esta semana');
    const resumen = resumenSemana(s.jornadas), fecha = ahora();
    const hash = sha256([e.id, s.desde, hasta, b.acuerdo ? 1 : 0, b.comentario || '', sha256(resumen), fecha].join('|'));
    db.prepare(`INSERT INTO conformidades (empleado_id, desde, hasta, acuerdo, comentario, resumen, resumen_hash, dispositivo_id, ip, user_agent, fecha, hash)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(e.id, s.desde, hasta, b.acuerdo ? 1 : 0, b.acuerdo ? null : String(b.comentario).trim(),
      resumen, sha256(resumen), e.dispositivo_id, ip(req), req.headers['user-agent'] || '', fecha, hash);
    bitacora(`empleado:${e.numero}`, b.acuerdo ? 'conformidad' : 'observacion', { semana: s.desde });
    enviarJson(res, 200, { ok: true, sello: hash.slice(0, 16) });
  },

  // ---------- Administración
  'POST /api/admin/login': async (req, res) => {
    const { usuario, password } = await leerJson(req);
    const clave = 'adm:' + usuario;
    exigir(!bloqueado(clave), 429, 'Demasiados intentos. Espera 15 minutos.');
    const a = db.prepare('SELECT * FROM admins WHERE usuario=?').get(String(usuario || ''));
    if (!a || !checkPass(String(password || ''), a.pass_hash)) { fallo(clave); throw new ErrorHttp(401, 'Usuario o contraseña incorrectos'); }
    const exp = Date.now() + 12 * 3600000;
    setCookie(res, req, 'adm', `${a.id}.${exp}.${hmac(SECRETO, `adm.${a.id}.${exp}`)}`, 12 * 3600);
    bitacora(`admin:${a.usuario}`, 'login', { ip: ip(req) });
    enviarJson(res, 200, { ok: true });
  },
  'POST /api/admin/logout': (req, res) => { setCookie(res, req, 'adm', '', 0); enviarJson(res, 200, { ok: true }); },
};

const rutasAdmin = {
  'GET /api/admin/yo': (req, res, q, a) => enviarJson(res, 200, { usuario: a.usuario, nombre: a.nombre, empresa: empresa().razon_social, tz: TZ, hoy: hoyLocal(), datos_empresa: empresa(), tipos_incidencia: TIPOS_INCIDENCIA, origenes: NOMBRE_ORIGEN,
    pendientes: db.prepare('SELECT COUNT(*) n FROM incidencias i LEFT JOIN resoluciones r ON r.incidencia_id=i.id WHERE r.id IS NULL').get().n,
    jornada_legal: jornadaLegal(Number(hoyLocal().slice(0, 4))), horas_extra_dobles: HORAS_EXTRA_DOBLES, nombres: NOMBRE_TIPO }),
  'POST /api/admin/password': async (req, res, q, a) => {
    const { actual, nueva } = await leerJson(req);
    const fila = db.prepare('SELECT pass_hash FROM admins WHERE id=?').get(a.id);
    exigir(checkPass(String(actual || ''), fila.pass_hash), 400, 'La contraseña actual no es correcta');
    exigir(String(nueva || '').length >= 8, 400, 'La nueva contraseña debe tener al menos 8 caracteres');
    db.prepare('UPDATE admins SET pass_hash=? WHERE id=?').run(hashPass(nueva), a.id);
    bitacora(`admin:${a.usuario}`, 'cambiar_password', null);
    enviarJson(res, 200, { ok: true });
  },
  'GET /api/admin/admins': (req, res) => enviarJson(res, 200, db.prepare('SELECT id, usuario, nombre, creado_en FROM admins').all()),
  'POST /api/admin/admins': async (req, res, q, a) => {
    const b = await leerJson(req);
    exigir(b.usuario && b.nombre && String(b.password || '').length >= 8, 400, 'Usuario, nombre y contraseña (mín. 8) son obligatorios');
    try {
      db.prepare('INSERT INTO admins (usuario, nombre, pass_hash, creado_en) VALUES (?,?,?,?)').run(b.usuario.trim(), b.nombre.trim(), hashPass(b.password), ahora());
    } catch { throw new ErrorHttp(409, 'Ese usuario ya existe'); }
    bitacora(`admin:${a.usuario}`, 'crear_admin', { usuario: b.usuario });
    enviarJson(res, 200, { ok: true });
  },

  'GET /api/admin/empleados': (req, res) => {
    enviarJson(res, 200, db.prepare(`SELECT e.id, e.numero, e.nombre, e.rfc, e.curp, e.puesto, e.horas_semana, e.teletrabajo, e.pin_temporal, e.fecha_baja, e.activo, e.creado_en,
      (SELECT COUNT(*) FROM dispositivos d WHERE d.empleado_id=e.id AND d.revocado_en IS NULL) AS celular
      FROM empleados e ORDER BY e.activo DESC, e.nombre`).all());
  },
  'POST /api/admin/empleados': async (req, res, q, a) => {
    const b = await leerJson(req);
    exigir(b.numero && b.nombre, 400, 'Número y nombre son obligatorios');
    exigir(String(b.puesto || '').trim(), 400, 'El puesto o categoría es obligatorio');
    exigir(/^[A-Z]{4}\d{6}[HMX][A-Z]{5}[A-Z0-9]\d$/.test(String(b.curp || '').toUpperCase().trim()), 400, 'La CURP es obligatoria y debe tener 18 caracteres válidos');
    exigir(/^\d{4,8}$/.test(String(b.pin || '')), 400, 'El NIP debe ser de 4 a 8 dígitos');
    try {
      db.prepare('INSERT INTO empleados (numero, nombre, rfc, curp, puesto, horas_semana, teletrabajo, pin_hash, creado_en) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(String(b.numero).trim(), String(b.nombre).trim(), (b.rfc || '').toUpperCase().trim() || null,
          (b.curp || '').toUpperCase().trim() || null, (b.puesto || '').trim() || null, Number(b.horas_semana) || null, b.teletrabajo ? 1 : 0, hashPass(b.pin), ahora());
    } catch { throw new ErrorHttp(409, 'Ya existe un empleado con ese número'); }
    bitacora(`admin:${a.usuario}`, 'alta_empleado', { numero: b.numero, nombre: b.nombre });
    enviarJson(res, 200, { ok: true });
  },
  'POST /api/admin/empleados/editar': async (req, res, q, a) => {
    const b = await leerJson(req);
    const e = db.prepare('SELECT * FROM empleados WHERE id=?').get(Number(b.id));
    exigir(e, 404, 'Empleado no encontrado');
    if (b.curp) exigir(/^[A-Z]{4}\d{6}[HMX][A-Z]{5}[A-Z0-9]\d$/.test(String(b.curp).toUpperCase().trim()), 400, 'La CURP debe tener 18 caracteres válidos');
    if (b.pin !== undefined && b.pin !== '') {
      exigir(/^\d{4,8}$/.test(String(b.pin)), 400, 'El NIP debe ser de 4 a 8 dígitos');
      db.prepare('UPDATE empleados SET pin_hash=?, pin_temporal=1 WHERE id=?').run(hashPass(b.pin), e.id);
    }
    db.prepare('UPDATE empleados SET nombre=?, rfc=?, curp=?, puesto=?, horas_semana=?, activo=? WHERE id=?').run(
      (b.nombre ?? e.nombre).trim(), (b.rfc ?? e.rfc ?? '').toUpperCase().trim() || null,
      (b.curp ?? e.curp ?? '').toUpperCase().trim() || null, (b.puesto ?? e.puesto ?? '').trim() || null, b.horas_semana === undefined ? e.horas_semana : (Number(b.horas_semana) || null),
      b.activo === undefined ? e.activo : (b.activo ? 1 : 0), e.id);
    if (b.teletrabajo !== undefined) db.prepare('UPDATE empleados SET teletrabajo=? WHERE id=?').run(b.teletrabajo ? 1 : 0, e.id);
    if (b.activo !== undefined && !!b.activo !== !!e.activo) db.prepare('UPDATE empleados SET fecha_baja=? WHERE id=?').run(b.activo ? null : hoyLocal(), e.id);
    if (b.revocar_celular || b.activo === false)
      db.prepare('UPDATE dispositivos SET revocado_en=? WHERE empleado_id=? AND revocado_en IS NULL').run(ahora(), e.id);
    bitacora(`admin:${a.usuario}`, 'editar_empleado', { id: e.id, numero: e.numero,
      cambios: Object.keys(b).filter((k) => k !== 'id' && k !== 'pin').concat(b.pin ? ['pin'] : []) });
    enviarJson(res, 200, { ok: true });
  },

  'GET /api/admin/kioscos': (req, res) => enviarJson(res, 200, db.prepare('SELECT id, nombre, clave, activo, creado_en FROM kioscos').all()),
  'POST /api/admin/kioscos': async (req, res, q, a) => {
    const b = await leerJson(req);
    exigir(b.nombre, 400, 'Indica el nombre del kiosco (ej. "Entrada principal")');
    db.prepare('INSERT INTO kioscos (nombre, clave, secreto, creado_en) VALUES (?,?,?,?)').run(b.nombre.trim(), randTok(12), randTok(32), ahora());
    bitacora(`admin:${a.usuario}`, 'alta_kiosco', { nombre: b.nombre });
    enviarJson(res, 200, { ok: true });
  },
  'POST /api/admin/kioscos/estado': async (req, res, q, a) => {
    const b = await leerJson(req);
    db.prepare('UPDATE kioscos SET activo=? WHERE id=?').run(b.activo ? 1 : 0, Number(b.id));
    bitacora(`admin:${a.usuario}`, b.activo ? 'activar_kiosco' : 'desactivar_kiosco', { id: b.id });
    enviarJson(res, 200, { ok: true });
  },

  'GET /api/admin/presentes': (req, res) => {
    const emps = db.prepare('SELECT id, numero, nombre, puesto FROM empleados WHERE activo=1 ORDER BY nombre').all();
    enviarJson(res, 200, emps.map((e) => {
      const u = ultimoRegistro(e.id);
      return { ...e, estado: estado(u), ultimo: fmtUlt(u) };
    }));
  },
  'GET /api/admin/registros': (req, res, q) => enviarJson(res, 200, consultarRegistros(q)),
  'GET /api/admin/jornadas': (req, res, q) => {
    const [desde, hasta] = periodo(q);
    enviarJson(res, 200, jornadasPeriodo(desde, hasta, q.get('empleado_id')));
  },
  'POST /api/admin/correccion': async (req, res, q, a) => {
    const b = await leerJson(req);
    exigir(String(b.motivo || '').trim().length >= 5, 400, 'Describe el motivo de la corrección (mín. 5 caracteres)');
    let r;
    if (b.anular_id) {
      const orig = db.prepare('SELECT * FROM registros WHERE id=?').get(Number(b.anular_id));
      exigir(orig && orig.tipo !== 'ANULACION', 404, 'Registro no encontrado');
      exigir(!db.prepare("SELECT 1 FROM registros WHERE tipo='ANULACION' AND ref_id=?").get(orig.id), 409, 'Ese registro ya fue anulado');
      r = insertarRegistro({ empleado_id: orig.empleado_id, tipo: 'ANULACION', origen: 'CORRECCION', ref_id: orig.id,
        registrado_por: `admin:${a.usuario}`, motivo: b.motivo.trim(), ip: ip(req), user_agent: req.headers['user-agent'] || '' });
    } else {
      exigir(TIPOS_MARCA.includes(b.tipo), 400, 'Tipo inválido');
      const e = db.prepare('SELECT * FROM empleados WHERE id=?').get(Number(b.empleado_id));
      exigir(e, 404, 'Empleado no encontrado');
      const f = localAUtc(b.fecha_hora);
      exigir(f && f.getTime() <= Date.now(), 400, 'Fecha y hora inválidas (no pueden ser futuras)');
      r = insertarRegistro({ empleado_id: e.id, tipo: b.tipo, fecha_hora: f.toISOString(), origen: b.alternativo ? 'ALTERNATIVO' : 'CORRECCION',
        registrado_por: `admin:${a.usuario}`, motivo: b.motivo.trim(), ip: ip(req), user_agent: req.headers['user-agent'] || '' });
    }
    enviarJson(res, 200, { ok: true, folio: r.id });
  },
  // ---------- Empresa, incidencias, documentos y respaldos
  'POST /api/admin/empresa': async (req, res, q, a) => {
    const b = await leerJson(req);
    const limpio = (v) => String(v || '').trim().slice(0, 200);
    const rfc = limpio(b.rfc).toUpperCase(), patronal = limpio(b.registro_patronal).toUpperCase();
    exigir(limpio(b.razon_social), 400, 'Captura el nombre o razón social');
    exigir(rfc || patronal, 400, 'Captura el RFC o el registro patronal');
    exigir(!rfc || /^[A-ZÑ&]{3,4}\d{6}[A-Z0-9]{3}$/.test(rfc), 400, 'El RFC no es válido');
    setCfg('razon_social', limpio(b.razon_social)); setCfg('empresa_rfc', rfc); setCfg('registro_patronal', patronal);
    bitacora(`admin:${a.usuario}`, 'datos_empresa', empresa());
    enviarJson(res, 200, { ok: true });
  },
  'GET /api/admin/incidencias': (req, res, q) => enviarJson(res, 200, listarIncidencias({ desde: q.get('desde'), hasta: q.get('hasta'),
    empleadoId: q.get('empleado_id'), pendientes: q.get('pendientes') === '1' })),
  'POST /api/admin/incidencias': async (req, res, q, a) => {
    const b = await leerJson(req);
    exigir(db.prepare('SELECT 1 FROM empleados WHERE id=?').get(Number(b.empleado_id)), 404, 'Empleado no encontrado');
    const id = crearIncidencia(Number(b.empleado_id), b, `admin:${a.usuario}`);
    resolverIncidencia(id, true, 'Capturada por la administración', `admin:${a.usuario}`);
    enviarJson(res, 200, { ok: true, folio: id });
  },
  'POST /api/admin/incidencias/resolver': async (req, res, q, a) => {
    const b = await leerJson(req);
    const respuesta = String(b.respuesta || '').trim().slice(0, 1000);
    exigir(respuesta.length >= 5, 400, 'Escribe la respuesta para la persona trabajadora (mín. 5 caracteres)');
    resolverIncidencia(Number(b.id), !!b.aprobada, respuesta, `admin:${a.usuario}`);
    enviarJson(res, 200, { ok: true });
  },
  // Documento electrónico para la autoridad (disposiciones Cuarta, Séptima fr. V y Novena)
  'GET /api/admin/documento': (req, res, q, a) => emitirDocumento(req, res, q, a),
  'GET /api/admin/documentos': (req, res) => enviarJson(res, 200, db.prepare('SELECT folio, formato, desde, hasta, actor, fecha, sha256 FROM documentos ORDER BY id DESC LIMIT 100').all()
    .map((d) => ({ ...d, fecha: `${fechaLocal(d.fecha)} ${horaLocal(d.fecha)}` }))),
  'GET /api/admin/documentos/verificar': (req, res, q) => {
    const d = db.prepare('SELECT folio, formato, desde, hasta, actor, fecha FROM documentos WHERE sha256=?').get(String(q.get('sha256') || '').toLowerCase());
    enviarJson(res, 200, d ? { autentico: true, ...d, fecha: `${fechaLocal(d.fecha)} ${horaLocal(d.fecha)}` } : { autentico: false });
  },
  'GET /api/admin/respaldos': (req, res) => enviarJson(res, 200, listarRespaldos()),
  'POST /api/admin/respaldos': (req, res, q, a) => {
    const nombre = respaldar();
    bitacora(`admin:${a.usuario}`, 'respaldo', { nombre });
    enviarJson(res, 200, { ok: true, nombre });
  },
  'GET /api/admin/respaldos/descargar': (req, res, q, a) => {
    const r = listarRespaldos().find((x) => x.nombre === q.get('nombre'));
    exigir(r, 404, 'Respaldo no encontrado');
    bitacora(`admin:${a.usuario}`, 'descargar_respaldo', { nombre: r.nombre });
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="${r.nombre}"`, 'Cache-Control': 'no-store' });
    fs.createReadStream(path.join(DIR_RESPALDOS, r.nombre)).pipe(res);
  },
  'GET /api/admin/integridad': (req, res) => enviarJson(res, 200, verificarCadena()),
  'GET /api/admin/bitacora': (req, res) => enviarJson(res, 200, db.prepare('SELECT * FROM bitacora ORDER BY id DESC LIMIT 300').all()
    .map((b) => ({ ...b, fecha_local: `${fechaLocal(b.fecha)} ${horaLocal(b.fecha)}` }))),

  'GET /api/admin/export/jornadas.csv': (req, res, q) => {
    const [desde, hasta] = periodo(q);
    const filas = jornadasPeriodo(desde, hasta, q.get('empleado_id'));
    const emp = Object.fromEntries(db.prepare('SELECT id, rfc, curp, puesto FROM empleados').all().map((e) => [e.id, e]));
    enviarCsv(res, `jornadas_${q.get('desde')}_${q.get('hasta')}.csv`,
      [['numero', 'No. empleado'], ['nombre', 'Nombre'], ['rfc', 'RFC'], ['curp', 'CURP'], ['puesto', 'Puesto'], ['fecha', 'Fecha'], ['entrada', 'Hora entrada'],
        ['salida_fecha', 'Fecha salida'], ['salida', 'Hora salida'], ['descansos', 'Descansos'], ['horas_presencia', 'Horas en centro de trabajo'], ['horas_descanso', 'Horas de descanso'], ['horas', 'Horas efectivas'], ['horas_ordinarias', 'Horas ordinarias'], ['horas_extra', 'Horas extraordinarias'], ['observaciones', 'Observaciones']],
      filas.map((f) => ({ ...f, rfc: emp[f.empleado_id]?.rfc, curp: emp[f.empleado_id]?.curp, puesto: emp[f.empleado_id]?.puesto })));
  },
  'GET /api/admin/semanas': (req, res, q) =>
    enviarJson(res, 200, calcularSemanas(q.get('desde'), q.get('hasta'), q.get('empleado_id')).map(({ jornadas, ...s }) => s)),
  'GET /api/admin/export/semanas.csv': (req, res, q) => {
    const filas = calcularSemanas(q.get('desde'), q.get('hasta'), q.get('empleado_id')).map((s) => ({ ...s,
      conf: !s.conformidad ? 'Pendiente' : !s.conformidad.vigente ? 'Registros cambiaron después de confirmar'
        : s.conformidad.acuerdo ? `De acuerdo (${s.conformidad.fecha})` : `Observación: ${s.conformidad.comentario}` }));
    enviarCsv(res, `horas_extra_${q.get('desde')}_${q.get('hasta')}.csv`,
      [['numero', 'No. empleado'], ['nombre', 'Nombre'], ['desde', 'Semana del'], ['hasta', 'al'], ['dias', 'Días'],
        ['horas', 'Horas efectivas'], ['descanso', 'Horas de descanso'], ['jornada_semanal', 'Jornada semanal'], ['horas_ordinarias', 'Horas ordinarias'], ['horas_extra', 'Horas extra'],
        ['extra_dobles', 'Extra al doble'], ['extra_triples', 'Extra al triple'], ['incidencias', 'Incidencias'], ['conf', 'Conformidad del trabajador']],
      filas);
  },
  // Reporte imprimible (Imprimir → Guardar como PDF) con espacio para firmas
  'GET /api/admin/reporte': (req, res, q, a) => {
    const e = db.prepare('SELECT * FROM empleados WHERE id=?').get(Number(q.get('empleado_id')));
    exigir(e, 404, 'Selecciona un empleado');
    const semanas = calcularSemanas(q.get('desde'), q.get('hasta'), e.id);
    const h = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const tot = semanas.reduce((t, s) => ({ horas: t.horas + s.horas, extra: t.extra + s.horas_extra, d: t.d + s.extra_dobles, t: t.t + s.extra_triples }),
      { horas: 0, extra: 0, d: 0, t: 0 });
    const generado = ahora();
    const sello = sha256(JSON.stringify([e.id, semanas.map((s) => [s.desde, s.resumen_hash]), generado]));
    const confTxt = (c) => !c ? 'Pendiente de confirmar por el trabajador' : !c.vigente ? 'Los registros cambiaron después de su confirmación'
      : c.acuerdo ? `Confirmada de conformidad por el trabajador el ${c.fecha} (sello ${c.sello})` : `Con observación del trabajador (${c.fecha}): “${h(c.comentario)}”`;
    const html = `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Registro de jornada · ${h(e.nombre)}</title>
<style>body{font:12px/1.4 system-ui,sans-serif;color:#111;margin:24px}h1{font-size:18px;margin:0}h2{font-size:13px;margin:18px 0 6px}
table{width:100%;border-collapse:collapse;margin-top:4px}th,td{border:1px solid #bbb;padding:4px 6px;text-align:left}th{background:#f0f0f0}
td.n,th.n{text-align:right}.datos td{border:none;padding:2px 8px 2px 0}.conf{font-size:11px;margin:4px 0 0;color:#333}
.firmas{display:flex;gap:60px;margin-top:60px}.firmas div{flex:1;border-top:1px solid #000;text-align:center;padding-top:4px}
.pie{margin-top:24px;font-size:10px;color:#555}.noimp{margin-bottom:16px}@media print{.noimp{display:none}body{margin:0}}</style></head><body>
<div class="noimp"><button onclick="print()">Imprimir / Guardar como PDF</button></div>
<h1>Registro electrónico de jornada laboral</h1><div>${h(empresa().razon_social)} · RFC ${h(empresa().rfc || '—')} · Registro patronal ${h(empresa().registro_patronal || '—')}</div><div>Art. 132, fr. XXXIV, Ley Federal del Trabajo</div>
<table class="datos" style="width:auto;margin-top:10px"><tr><td><b>Persona trabajadora:</b> ${h(e.nombre)}</td><td><b>No.:</b> ${h(e.numero)}</td></tr>
<tr><td><b>RFC:</b> ${h(e.rfc || '—')}</td><td><b>CURP:</b> ${h(e.curp || '—')}</td></tr><tr><td><b>Puesto:</b> ${h(e.puesto || '—')}</td>
<td><b>Periodo:</b> ${h(semanas[0]?.desde || q.get('desde'))} al ${h(semanas.at(-1)?.hasta || q.get('hasta'))}</td></tr></table>
${semanas.map((s) => `<h2>Semana del ${s.desde} al ${s.hasta}</h2>
<table><tr><th>Fecha</th><th>Entrada</th><th>Salida</th><th>Descansos</th><th class="n">Horas efectivas</th><th>Observaciones</th></tr>
${s.jornadas.map((j) => `<tr><td>${j.fecha}</td><td>${j.entrada || '—'}</td><td>${j.salida ? j.salida + (j.salida_fecha !== j.fecha ? ` (${j.salida_fecha})` : '') : '—'}</td>
<td>${h(j.descansos || '—')}</td><td class="n">${j.horas ?? '—'}</td><td>${h(j.observaciones)}</td></tr>`).join('')}
<tr><th colspan="4">Total semana · jornada semanal ${s.jornada_semanal} h · extra ${s.horas_extra} h (doble ${s.extra_dobles}, triple ${s.extra_triples})</th><th class="n">${s.horas}</th><th></th></tr></table>
<p class="conf">${confTxt(s.conformidad)}</p>`).join('') || '<p>Sin registros en el periodo.</p>'}
<h2>Resumen del periodo</h2><table style="width:auto"><tr><th>Horas efectivas</th><th>Horas extra</th><th>Al doble</th><th>Al triple</th></tr>
<tr><td class="n">${tot.horas.toFixed(2)}</td><td class="n">${tot.extra.toFixed(2)}</td><td class="n">${tot.d.toFixed(2)}</td><td class="n">${tot.t.toFixed(2)}</td></tr></table>
<div class="firmas"><div>${h(e.nombre)}<br>Persona trabajadora</div><div>Nombre y firma<br>Representante del patrón</div></div>
<p class="pie">Generado el ${fechaLocal(generado)} ${horaLocal(generado)} (${h(TZ)}) por ${h(a.usuario)}. Sello del reporte: ${sello}.<br>
Horas extra calculadas sobre la jornada semanal (${HORAS_EXTRA_DOBLES} h por semana al doble y el excedente al triple, art. 68 LFT). El cálculo es informativo; verifique contra el contrato y la normativa vigente.</p>
</body></html>`;
    bitacora(`admin:${a.usuario}`, 'reporte', { empleado: e.numero, desde: q.get('desde'), hasta: q.get('hasta'), sello });
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(html);
  },
  'GET /api/admin/export/registros.csv': (req, res, q) => {
    enviarCsv(res, `registros_${q.get('desde')}_${q.get('hasta')}.csv`,
      [['id', 'Folio'], ['numero', 'No. empleado'], ['nombre', 'Nombre'], ['tipo', 'Tipo'], ['fecha', 'Fecha'], ['hora', 'Hora'],
        ['origen', 'Origen'], ['registrado_por', 'Registrado por'], ['kiosco', 'Kiosco'], ['ref_id', 'Anula folio'],
        ['motivo', 'Motivo'], ['ip', 'IP'], ['lat', 'Latitud'], ['lon', 'Longitud'], ['capturado', 'Capturado en'], ['hash', 'Sello (SHA-256)']],
      consultarRegistros(q));
  },
};

// ---------- Respaldos automáticos (uno al día, copia consistente de toda la base)
const DIR_RESPALDOS = path.join(path.dirname(DB_PATH), 'respaldos');
function listarRespaldos() {
  if (!fs.existsSync(DIR_RESPALDOS)) return [];
  return fs.readdirSync(DIR_RESPALDOS).filter((n) => /^checador_[\d_-]+\.db$/.test(n)).sort().reverse()
    .map((nombre) => ({ nombre, kb: Math.ceil(fs.statSync(path.join(DIR_RESPALDOS, nombre)).size / 1024) }));
}
function respaldar() {
  fs.mkdirSync(DIR_RESPALDOS, { recursive: true });
  const t = ahora(), nombre = `checador_${fechaLocal(t)}_${horaLocal(t).replace(/:/g, '')}.db`, destino = path.join(DIR_RESPALDOS, nombre);
  if (!fs.existsSync(destino)) db.prepare('VACUUM INTO ?').run(destino);
  for (const viejo of listarRespaldos().slice(RESPALDOS_MAX)) fs.unlinkSync(path.join(DIR_RESPALDOS, viejo.nombre));
  return nombre;
}
function respaldoDiario() {
  try { if (!listarRespaldos().some((r) => r.nombre.startsWith(`checador_${hoyLocal()}`))) respaldar(); }
  catch (e) { console.error('No se pudo crear el respaldo:', e.message); }
}

// ---------- Documento electrónico
function periodo(q) {
  const desde = q.get('desde') || hoyLocal(), hasta = q.get('hasta') || desde;
  exigir(FECHA.test(desde) && FECHA.test(hasta) && desde <= hasta, 400, 'Rango de fechas inválido');
  return [desde, hasta];
}
function emitirDocumento(req, res, q, a) {
  const formato = q.get('formato'), [desde, hasta] = periodo(q), empleadoId = Number(q.get('empleado_id')) || null;
  exigir(['json', 'csv', 'pdf'].includes(formato), 400, 'Formato inválido');
  const emp = empresa();
  exigir(emp.rfc || emp.registro_patronal, 400, 'Primero captura el RFC o el registro patronal en la pestaña Empresa');
  const jornadas = Object.groupBy(jornadasPeriodo(desde, hasta, empleadoId), (j) => j.empleado_id);
  const incidencias = Object.groupBy(listarIncidencias({ desde, hasta, empleadoId }).reverse(), (i) => i.empleado_id);
  const personas = db.prepare('SELECT * FROM empleados ORDER BY nombre').all()
    .filter((e) => (!empleadoId || e.id === empleadoId) && (jornadas[e.id] || incidencias[e.id]));
  exigir(personas.length, 404, 'No hay registros ni incidencias en ese periodo');
  const t = ahora(), cadena = verificarCadena();
  const folio = `REJ-${fechaLocal(t).replace(/-/g, '')}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
  const doc = {
    documento: 'Registro electrónico de la jornada laboral', fundamento: 'LFT art. 132 fr. XXXIV; Disposiciones STPS, DOF 16-dic-2026',
    folio, generado: `${fechaLocal(t)} ${horaLocal(t)}`, zona_horaria: TZ, emitido_por: `${a.nombre} (${a.usuario})`, sistema: `Checador QR ${VERSION}`,
    persona_empleadora: emp, periodo: { desde, hasta },
    integridad: { verificada: cadena.ok, registros: cadena.total, ultimo_sello: cadena.ultimo_hash || null },
    personas: personas.map((e) => ({
      numero: e.numero, nombre: e.nombre, curp: e.curp || 'SIN CAPTURAR', rfc: e.rfc, puesto: e.puesto || 'SIN CAPTURAR', fecha_baja: e.fecha_baja,
      jornadas: (jornadas[e.id] || []).map((j) => ({ fecha: j.fecha, inicio: j.entrada, fecha_fin: j.salida_fecha, fin: j.salida, descansos: j.descansos,
        horas_descanso: j.horas_descanso, horas_ordinarias: j.horas_ordinarias, horas_extraordinarias: j.horas_extra, observaciones: j.observaciones,
        folio_inicio: j.entrada_id, folio_fin: j.salida_id })),
      incidencias: (incidencias[e.id] || []).map((i) => ({ folio: i.id, tipo: i.nombre_tipo, desde: i.desde, hasta: i.hasta, descripcion: i.comentario,
        registrada_por: i.actor, fecha_registro: i.fecha, estado: i.estado, respuesta: i.respuesta, resuelta_por: i.resolvio })),
    })),
  };
  let cuerpo, tipo;
  if (formato === 'json') { cuerpo = JSON.stringify(doc, null, 2); tipo = 'application/json; charset=utf-8'; }
  else if (formato === 'csv') {
    const filas = doc.personas.flatMap((p) => {
      const base = { folio, razon: emp.razon_social, erfc: emp.rfc, patronal: emp.registro_patronal, numero: p.numero, nombre: p.nombre, curp: p.curp, puesto: p.puesto };
      return [...p.jornadas.map((j) => ({ ...base, clase: 'JORNADA', ...j })),
        ...p.incidencias.map((i) => ({ ...base, clase: 'INCIDENCIA', fecha: i.desde, fecha_fin: i.hasta, incidencia: i.tipo, estado: i.estado,
          observaciones: i.descripcion + (i.respuesta ? ` | Respuesta: ${i.respuesta}` : ''), folio_inicio: i.folio }))];
    });
    cuerpo = textoCsv([['folio', 'Folio del documento'], ['razon', 'Persona empleadora'], ['erfc', 'RFC empleador'], ['patronal', 'Registro patronal'],
      ['numero', 'No. empleado'], ['nombre', 'Nombre'], ['curp', 'CURP'], ['puesto', 'Puesto'], ['clase', 'Clase'], ['fecha', 'Fecha inicio'], ['inicio', 'Hora inicio'],
      ['fecha_fin', 'Fecha fin'], ['fin', 'Hora fin'], ['descansos', 'Descansos'], ['horas_descanso', 'Horas descanso'], ['horas_ordinarias', 'Horas ordinarias'],
      ['horas_extraordinarias', 'Horas extraordinarias'], ['incidencia', 'Incidencia'], ['estado', 'Estado'], ['observaciones', 'Observaciones'],
      ['folio_inicio', 'Folio inicio o incidencia'], ['folio_fin', 'Folio fin']], filas);
    tipo = 'text/csv; charset=utf-8';
  } else {
    const suma = (js, k) => js.reduce((x, j) => x + (j[k] || 0), 0).toFixed(2);
    const bloques = [];
    doc.personas.forEach((p, n) => {
      if (n) bloques.push({ salto: true });
      bloques.push({ h1: doc.documento }, { p: `${emp.razon_social}   RFC: ${emp.rfc || '-'}   Registro patronal: ${emp.registro_patronal || '-'}` },
        { p: `Persona trabajadora: ${p.nombre}   No.: ${p.numero}   CURP: ${p.curp}   Puesto: ${p.puesto}` },
        { p: `Periodo: ${desde} al ${hasta}   Folio: ${folio}   Generado: ${doc.generado} por ${doc.emitido_por}` }, { h2: 'Jornadas' });
      if (p.jornadas.length) bloques.push({ cols: [{ t: 'Fecha', k: 'fecha', w: 55 }, { t: 'Inicio', k: 'inicio', w: 45 }, { t: 'Fecha fin', k: 'fecha_fin', w: 55 }, { t: 'Fin', k: 'fin', w: 45 },
        { t: 'Descansos', k: 'descansos', w: 80 }, { t: 'Horas ordinarias', k: 'horas_ordinarias', w: 50 }, { t: 'Horas extra', k: 'horas_extraordinarias', w: 45 },
        { t: 'Folios', k: 'folios', w: 50 }, { t: 'Observaciones', k: 'observaciones', w: 190 }],
        filas: p.jornadas.map((j) => ({ ...j, folios: [j.folio_inicio, j.folio_fin].map((x) => x ?? '-').join(' / ') })) },
        { p: `Total: ${suma(p.jornadas, 'horas_ordinarias')} h ordinarias, ${suma(p.jornadas, 'horas_extraordinarias')} h extraordinarias.` });
      else bloques.push({ p: 'Sin jornadas en el periodo.' });
      bloques.push({ h2: 'Incidencias' });
      if (p.incidencias.length) bloques.push({ cols: [{ t: 'Folio', k: 'folio', w: 35 }, { t: 'Tipo', k: 'tipo', w: 90 }, { t: 'Desde', k: 'desde', w: 55 }, { t: 'Hasta', k: 'hasta', w: 55 },
        { t: 'Descripción', k: 'descripcion', w: 180 }, { t: 'Estado', k: 'estado', w: 50 }, { t: 'Respuesta', k: 'respuesta', w: 150 }], filas: p.incidencias });
      else bloques.push({ p: 'Sin incidencias en el periodo.' });
    });
    bloques.push({ p: `Integridad de la base: ${cadena.ok ? 'verificada' : 'CON ALTERACIONES'}. Último sello: ${cadena.ultimo_hash || '-'}` });
    cuerpo = crearPdf({ titulo: `Registro de jornada ${folio}`, pie: `${folio}  |  ${emp.razon_social}` }, bloques);
    tipo = 'application/pdf';
  }
  const bytes = Buffer.from(cuerpo);
  db.prepare('INSERT INTO documentos (folio, formato, desde, hasta, empleado_id, actor, fecha, sha256) VALUES (?,?,?,?,?,?,?,?)')
    .run(folio, formato, desde, hasta, empleadoId, `admin:${a.usuario}`, t, sha256(bytes));
  bitacora(`admin:${a.usuario}`, 'emitir_documento', { folio, formato, desde, hasta });
  res.writeHead(200, { 'Content-Type': tipo, 'Content-Disposition': `attachment; filename="${folio}.${formato}"`, 'Cache-Control': 'no-store' });
  res.end(bytes);
}

function consultarRegistros(q) {
  const r = rangoUtc(q.get('desde'), q.get('hasta'));
  exigir(r, 400, 'Rango de fechas inválido');
  const params = [r[0], r[1]];
  let sql = `SELECT r.*, e.numero, e.nombre, k.nombre AS kiosco,
    (SELECT a.id FROM registros a WHERE a.tipo='ANULACION' AND a.ref_id=r.id) AS anulado_por
    FROM registros r JOIN empleados e ON e.id=r.empleado_id LEFT JOIN kioscos k ON k.id=r.kiosco_id
    WHERE r.fecha_hora >= ? AND r.fecha_hora < ?`;
  if (q.get('empleado_id')) { sql += ' AND r.empleado_id=?'; params.push(Number(q.get('empleado_id'))); }
  sql += ' ORDER BY r.fecha_hora DESC, r.id DESC';
  return db.prepare(sql).all(...params).map((x) => ({ ...x, fecha: fechaLocal(x.fecha_hora), hora: horaLocal(x.fecha_hora),
    capturado: `${fechaLocal(x.capturado_en)} ${horaLocal(x.capturado_en)}` }));
}

const paginas = { '/': 'admin.html', '/admin': 'admin.html', '/kiosco': 'kiosco.html', '/r': 'registro.html' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  try {
    if (req.method === 'GET' && paginas[url.pathname]) return enviarArchivo(res, paginas[url.pathname]);
    if (req.method === 'GET' && url.pathname === '/sw.js') return enviarArchivo(res, 'sw.js');   // en la raíz para cubrir /r
    if (req.method === 'GET' && url.pathname.startsWith('/static/')) return enviarArchivo(res, url.pathname.slice(8));
    const clave = `${req.method} ${url.pathname}`;
    if (rutas[clave]) return await rutas[clave](req, res, url.searchParams);
    if (rutasAdmin[clave]) {
      const a = sesionAdmin(req);
      exigir(a, 401, 'Sesión de administrador requerida');
      if (req.method === 'POST') {   // protección CSRF básica
        const origen = req.headers.origin;
        exigir(!origen || new URL(origen).host === req.headers.host, 403, 'Origen no permitido');
      }
      return await rutasAdmin[clave](req, res, url.searchParams, a);
    }
    enviarJson(res, 404, { error: 'No encontrado' });
  } catch (e) {
    if (e instanceof ErrorHttp) return enviarJson(res, e.code, { error: e.message });
    if (e instanceof SyntaxError) return enviarJson(res, 400, { error: 'JSON inválido' });
    console.error(e);
    enviarJson(res, 500, { error: 'Error interno' });
  }
});

respaldoDiario();
setInterval(respaldoDiario, 3600000).unref();

server.listen(PORT, () => {
  console.log(`Checador QR escuchando en http://localhost:${PORT}  (zona horaria: ${TZ})`);
  console.log(`Panel de administración: http://localhost:${PORT}/admin`);
});
