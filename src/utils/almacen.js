// Archivos (imágenes y PDF) en Cloudflare R2. La base guarda solo la ruta (r2_key);
// el bucket es privado y el servidor entrega los archivos.
const { randomUUID } = require("crypto");
const { pipeline } = require("stream/promises");
const { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } = require("@aws-sdk/client-s3");
const { pool } = require("../../db");

const EXTENSION = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif", "application/pdf": "pdf" };
const TABLA = { "imagenes/": "imagen", "pdf/": "archivo_pdf" };

let cliente = null;
function r2() {
  if (cliente) return cliente;
  const faltan = ["R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET"].filter((k) => !process.env[k]);
  if (faltan.length) throw new Error(`Falta configurar Cloudflare R2 en el entorno: ${faltan.join(", ")}`);
  cliente = new S3Client({
    region: "auto",
    endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: process.env.R2_ACCESS_KEY_ID, secretAccessKey: process.env.R2_SECRET_ACCESS_KEY },
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
  return cliente;
}

// ---------- Operaciones con R2 ----------
/** Sube el archivo y devuelve su ruta. Con `client`, si la transacción falla el archivo se borra. */
async function subir(bytes, mime, client) {
  const extension = EXTENSION[mime];
  if (!extension) throw new Error(`Tipo de archivo no admitido: ${mime}`);
  const key = `${mime === "application/pdf" ? "pdf" : "imagenes"}/${randomUUID()}.${extension}`;
  if (client) (client.r2Nuevos ??= []).push(key);
  await r2().send(new PutObjectCommand({ Bucket: process.env.R2_BUCKET, Key: key, Body: bytes, ContentType: mime, ContentLength: bytes.length }));
  return key;
}

async function borrar(key) {
  await r2().send(new DeleteObjectCommand({ Bucket: process.env.R2_BUCKET, Key: key }));
  olvidar(key);
}

async function abrir(key) {
  const r = await r2().send(new GetObjectCommand({ Bucket: process.env.R2_BUCKET, Key: key }));
  return { flujo: r.Body, tamano: r.ContentLength };
}

// Las imágenes más pedidas se conservan en memoria: menos lecturas a R2 y respuesta inmediata.
const MAX_MEMORIA = 48 * 1024 * 1024;
const memoria = new Map();
let enMemoria = 0;
function olvidar(key) {
  const b = memoria.get(key);
  if (b) { memoria.delete(key); enMemoria -= b.length; }
}
function recordar(key, bytes) {
  if (bytes.length > 2 * 1024 * 1024) return;
  olvidar(key);
  memoria.set(key, bytes);
  enMemoria += bytes.length;
  while (enMemoria > MAX_MEMORIA) olvidar(memoria.keys().next().value);
}
const enCurso = new Map();
async function leer(key) {
  const guardado = memoria.get(key);
  if (guardado) { memoria.delete(key); memoria.set(key, guardado); return guardado; }
  if (!enCurso.has(key)) {
    enCurso.set(key, (async () => {
      const { flujo } = await abrir(key);
      const bytes = Buffer.from(await flujo.transformToByteArray());
      recordar(key, bytes);
      return bytes;
    })().finally(() => enCurso.delete(key)));
  }
  return enCurso.get(key);
}

// Registros anteriores a R2: el contenido todavía está en la columna BYTEA.
async function leerBytea(tabla, id) {
  const r = await pool.query(`SELECT archivo FROM ${tabla} WHERE id_${tabla}=$1`, [id]);
  return r.rows[0]?.archivo ?? null;
}

// Mientras exista la copia BYTEA, un fallo de R2 (o un servidor sin las variables R2_) no deja las imágenes sin mostrar.
let avisado = false;
function avisar(error) {
  if (avisado) return;
  avisado = true;
  console.warn("Cloudflare R2 no respondió; se usa la copia guardada en la base:", error.message);
}

/** Bytes de una imagen a partir de { id_imagen, r2_key }. */
async function bytesImagen(fila) {
  if (!fila.r2_key) return leerBytea("imagen", fila.id_imagen);
  try { return await leer(fila.r2_key); }
  catch (error) {
    const copia = await leerBytea("imagen", fila.id_imagen);
    if (!copia) throw error;
    avisar(error);
    return copia;
  }
}

/** Completa { archivo, mime } para los controladores públicos; null si no existe. */
async function conBytes(fila) {
  if (!fila) return null;
  const archivo = await bytesImagen(fila);
  return archivo ? { archivo, mime: fila.mime } : null;
}

/** Envía un PDF { id_archivo_pdf, r2_key, nombre_archivo } sin cargarlo entero en memoria. */
async function enviarPdf(res, fila, modo) {
  const seguro = fila.nombre_archivo.replace(/[/\\\x00-\x1f\x7f"]/g, "_");
  const ascii = seguro.replace(/[^\x20-\x7e]/g, "_");
  let origen = null;
  if (fila.r2_key) {
    try { origen = await abrir(fila.r2_key); }
    catch (error) { avisar(error); }
  }
  const bytes = origen ? null : await leerBytea("archivo_pdf", fila.id_archivo_pdf);
  if (!origen && !bytes) return res.status(404).json({ success: false, message: "PDF no disponible." });
  res.set("Content-Type", "application/pdf");
  res.set("Content-Disposition", `${modo}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(seguro)}`);
  res.set("Content-Length", String(origen ? origen.tamano : bytes.length));
  res.set("Cache-Control", "public, max-age=3600");
  res.set("X-Content-Type-Options", "nosniff");
  if (bytes) return res.end(bytes);
  if (res.req.method === "HEAD") { origen.flujo.destroy(); return res.end(); }
  try { await pipeline(origen.flujo, res); }
  catch (error) { if (error.code !== "ERR_STREAM_PREMATURE_CLOSE") console.error("No se pudo enviar el PDF:", error.message); }
  return undefined;
}

// ---------- Altas ----------
async function insertarImagen(client, { archivo, mime, nombre_archivo = null, credito = null }) {
  const key = await subir(archivo, mime, client);
  const r = await client.query(
    "INSERT INTO imagen (r2_key, tamano_bytes, nombre_archivo, mime, credito) VALUES ($1,$2,$3,$4,$5) RETURNING id_imagen::text AS id",
    [key, archivo.length, nombre_archivo, mime, credito]
  );
  return r.rows[0].id;
}

async function insertarPdf(client, { archivo, nombre_archivo }) {
  const key = await subir(archivo, "application/pdf", client);
  const r = await client.query(
    "INSERT INTO archivo_pdf (r2_key, tamano_bytes, nombre_archivo) VALUES ($1,$2,$3) RETURNING id_archivo_pdf::text AS id",
    [key, archivo.length, nombre_archivo]
  );
  return r.rows[0].id;
}

// ---------- Bajas ----------
/** Anota imágenes que esta operación podría dejar sin uso; se revisan al confirmar. */
function soltarImagen(client, ...ids) {
  (client.imgSueltas ??= []).push(...ids.filter(Boolean).map(String));
}
async function soltarImagenesDeContenido(client, idContenido) {
  const r = await client.query(`
    SELECT b.id_imagen::text AS id FROM bloque_editorial b WHERE b.id_contenido=$1 AND b.id_imagen IS NOT NULL
    UNION SELECT ci.id_imagen::text FROM carrusel_imagen ci JOIN bloque_editorial b ON b.id_bloque=ci.id_bloque WHERE b.id_contenido=$1`, [idContenido]);
  soltarImagen(client, ...r.rows.map((x) => x.id));
}

const SIN_USO_IMAGEN = `
  NOT EXISTS (SELECT 1 FROM bloque_editorial x WHERE x.id_imagen = i.id_imagen)
  AND NOT EXISTS (SELECT 1 FROM carrusel_imagen x WHERE x.id_imagen = i.id_imagen)
  AND NOT EXISTS (SELECT 1 FROM nosotros x WHERE x.id_imagen = i.id_imagen)
  AND NOT EXISTS (SELECT 1 FROM recurso x WHERE x.id_imagen = i.id_imagen)
  AND NOT EXISTS (SELECT 1 FROM souvenir x WHERE x.id_imagen = i.id_imagen)
  AND NOT EXISTS (SELECT 1 FROM souvenir_promocion x WHERE x.id_imagen = i.id_imagen)`;
const SIN_USO_PDF = `
  NOT EXISTS (SELECT 1 FROM bloque_editorial x WHERE x.id_archivo_pdf = a.id_archivo_pdf)
  AND NOT EXISTS (SELECT 1 FROM recurso_pdf x WHERE x.id_archivo_pdf = a.id_archivo_pdf)`;

function borrarAlConfirmar(client, filas) {
  (client.r2Borrar ??= []).push(...filas.map((f) => f.r2_key).filter(Boolean));
}

/** Borra los PDF sin uso. Los recién subidos tienen un día de plazo: pueden ser de un formulario abierto. */
async function limpiarPdfHuerfanos(client, ids = []) {
  const r = await client.query(`
    DELETE FROM archivo_pdf a WHERE ${SIN_USO_PDF}
      AND (a.id_archivo_pdf = ANY($1::bigint[]) OR a.created_at < TIMEZONE('America/La_Paz', NOW()) - INTERVAL '1 day')
    RETURNING a.r2_key`, [ids]);
  borrarAlConfirmar(client, r.rows);
}

function reiniciar(client) { client.r2Nuevos = []; client.r2Borrar = []; client.imgSueltas = []; }

/** COMMIT y, solo después, borrado en R2 de lo que ya nadie usa. */
async function confirmar(client) {
  if (client.imgSueltas?.length) {
    const r = await client.query(`DELETE FROM imagen i WHERE i.id_imagen = ANY($1::bigint[]) AND ${SIN_USO_IMAGEN} RETURNING i.r2_key`, [client.imgSueltas]);
    borrarAlConfirmar(client, r.rows);
  }
  await client.query("COMMIT");
  const keys = client.r2Borrar ?? [];
  reiniciar(client);
  for (const key of keys) await borrar(key).catch((e) => console.error(`No se pudo borrar ${key} de R2:`, e.message));
}

/** ROLLBACK y borrado de los archivos que esta operación alcanzó a subir. */
async function deshacer(client) {
  const keys = client.r2Nuevos ?? [];
  reiniciar(client);
  await client.query("ROLLBACK").catch((e) => console.error("ROLLBACK:", e.message));
  for (const key of keys) {
    try {
      // Si la conexión se cortó durante el COMMIT, el registro pudo guardarse: en ese caso se conserva.
      const tabla = Object.entries(TABLA).find(([p]) => key.startsWith(p))[1];
      if (!(await pool.query(`SELECT 1 FROM ${tabla} WHERE r2_key=$1`, [key])).rowCount) await borrar(key);
    } catch (e) { console.error(`No se pudo descartar ${key} de R2:`, e.message); }
  }
}

module.exports = { subir, leer, abrir, borrar, bytesImagen, conBytes, enviarPdf, insertarImagen, insertarPdf, soltarImagen, soltarImagenesDeContenido, limpiarPdfHuerfanos, confirmar, deshacer };
