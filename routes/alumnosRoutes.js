const express = require('express');
const router = express.Router();
const pool = require('../db');
const { bucket } = require('../config/firebase-config');
const multer = require('multer');
// Adjuntos: solo imágenes y PDF, hasta 10 MB.
const TIPOS_ADJUNTO = {
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'application/pdf': '.pdf',
};
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    const ok = !!TIPOS_ADJUNTO[file.mimetype];
    cb(ok ? null : new Error('Solo se aceptan imágenes (JPG, PNG, WEBP) o PDF'), ok);
  },
});
// Los links para ver un adjunto vencen a la hora.
const DURACION_LINK_MS = 60 * 60 * 1000;
const { v4: uuidv4 } = require('uuid');
const path = require('path');



// === ALUMNOS ===

// Obtener todos los alumnos con último mes pagado
router.get('/', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        a.*,
        (
          SELECT MAX(mes_pagado)
          FROM pagos
          WHERE alumno_id = a.id
        ) AS ultimo_mes_pagado
      FROM alumnos a
      ORDER BY numero_alumno ASC
    `);
    res.json(result.rows);
  } catch (err) {
    console.error('Error al obtener alumnos con pagos:', err);
    res.status(500).send('Error al obtener alumnos');
  }
});

// Guardar nuevo alumno
router.post('/', async (req, res) => {
  const {
    numero_alumno, nombre, apellido, fecha_nacimiento, edad,
    telefono, contacto_nombre, contacto_telefono,
    fecha_inicio, tipo_clase, sede, estado_pago, activo
  } = req.body;

  try {
    // Mismo control que al editar: el número no se puede repetir en la sede
    // (el login de la app usa número + apellido).
    const existente = await pool.query(
      'SELECT id FROM alumnos WHERE numero_alumno = $1 AND sede = $2',
      [numero_alumno, sede]
    );
    if (existente.rows.length > 0) {
      return res.status(400).send('El número de alumno ya está en uso por otro alumno.');
    }

    await pool.query(
      `INSERT INTO alumnos (
        numero_alumno, nombre, apellido, fecha_nacimiento, edad,
        telefono, contacto_nombre, contacto_telefono,
        fecha_inicio, tipo_clase, sede, estado_pago, activo
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [
        numero_alumno, nombre, apellido, fecha_nacimiento, edad,
        telefono, contacto_nombre, contacto_telefono,
        fecha_inicio, tipo_clase, sede, estado_pago, activo
      ]
    );

    res.status(200).send('Alumno guardado correctamente');
  } catch (err) {
    console.error('Error al guardar alumno:', err);
    res.status(500).send('Error al guardar el alumno');
  }
});

// Eliminar alumno por ID (con borrado de dependencias y adjuntos en Firebase)
router.delete('/:id', async (req, res) => {
  const { id } = req.params;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // 1) Adjuntos: borrar archivos en Firebase (no rompe si no existen)
    const { rows: adjuntos } = await client.query(
      'SELECT nombre_archivo FROM adjuntos WHERE alumno_id = $1',
      [id]
    );
    for (const a of adjuntos) {
      try {
        await bucket.file(a.nombre_archivo).delete();
      } catch (e) {
        if (e.code !== 404) console.warn('No se pudo borrar en Firebase:', a.nombre_archivo, e.message);
      }
    }

    // 2) Borrar dependencias (ajustá si tenés más tablas hijas)
// ⚠️ NO borrar de pagos: la FK SET NULL preserva el histórico
await client.query('DELETE FROM clases        WHERE alumno_id = $1', [id]);
await client.query('DELETE FROM observaciones WHERE alumno_id = $1', [id]);
await client.query('DELETE FROM adjuntos      WHERE alumno_id = $1', [id]);
// await client.query('DELETE FROM pagos      WHERE alumno_id = $1', [id]);  // ← quitado
await client.query('DELETE FROM becados       WHERE alumno_id = $1', [id]);


    // 3) Borrar el alumno
    await client.query('DELETE FROM alumnos WHERE id = $1', [id]);

    await client.query('COMMIT');
    res.sendStatus(204);
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('DELETE /alumnos error:', err.code, err.detail || err.message);
    res.status(500).json({ error: 'No se pudo eliminar el alumno' });
  } finally {
    client.release();
  }
});

// Actualizar alumno por ID
router.put('/:id', async (req, res) => {
  const { id } = req.params;
  const {
    numero_alumno, nombre, apellido, fecha_nacimiento, edad,
    telefono, contacto_nombre, contacto_telefono,
    fecha_inicio, tipo_clase, sede, estado_pago, activo
  } = req.body;

  try {
    const existente = await pool.query(
      'SELECT id FROM alumnos WHERE numero_alumno = $1 AND sede = $2 AND id != $3',
      [numero_alumno, sede, id]
    );

    if (existente.rows.length > 0) {
      return res.status(400).send('El número de alumno ya está en uso por otro alumno.');
    }

    await pool.query(
      `UPDATE alumnos SET
        numero_alumno = $1,
        nombre = $2,
        apellido = $3,
        fecha_nacimiento = $4,
        edad = $5,
        telefono = $6,
        contacto_nombre = $7,
        contacto_telefono = $8,
        fecha_inicio = $9,
        tipo_clase = $10,
        sede = $11,
        estado_pago = $12,
        activo = $13
      WHERE id = $14`,
      [
        numero_alumno, nombre, apellido, fecha_nacimiento, edad,
        telefono, contacto_nombre, contacto_telefono,
        fecha_inicio, tipo_clase, sede, estado_pago, activo, id
      ]
    );

    res.sendStatus(200);
  } catch (err) {
    console.error('Error al actualizar alumno:', err);
    res.status(500).send('Error al actualizar alumno');
  }
});

// Cambiar solo el estado activo
router.put('/:id/activo', async (req, res) => {
  const { id } = req.params;
  const { activo } = req.body;
  try {
    await pool.query('UPDATE alumnos SET activo = $1 WHERE id = $2', [activo, id]);
    res.sendStatus(200);
  } catch (err) {
    console.error('Error al actualizar estado activo:', err);
    res.status(500).send('Error al actualizar estado activo');
  }
});

// Reiniciar la aceptación de las Pautas (T&C): borra la fecha de
// aceptación para que la app se las vuelva a mostrar a la socia la
// próxima vez que la abra. Es independiente del vencimiento anual.
router.put('/:id/terminos/reiniciar', async (req, res) => {
  const { id } = req.params;
  try {
    await pool.query('UPDATE alumnos SET terminos_aceptados_en = NULL WHERE id = $1', [id]);
    res.sendStatus(200);
  } catch (err) {
    console.error('Error al reiniciar términos:', err);
    res.status(500).send('Error al reiniciar términos');
  }
});


// === OBSERVACIONES ===

// Obtener observaciones de un alumno
router.get('/:id/observaciones', async (req, res) => {
  const { id } = req.params;
  try {
    const result = await pool.query(
      'SELECT * FROM observaciones WHERE alumno_id = $1 ORDER BY fecha DESC',
      [id]
    );
    res.json(result.rows);
  } catch (err) {
    console.error('Error al obtener observaciones:', err);
    res.status(500).send('Error al obtener observaciones');
  }
});

// Agregar nueva observación
router.post('/:id/observaciones', async (req, res) => {
  const { id } = req.params;
  const { texto } = req.body;
  try {
    await pool.query(
      'INSERT INTO observaciones (alumno_id, texto, fecha) VALUES ($1, $2, NOW())',
      [id, texto]
    );
    res.sendStatus(200);
  } catch (err) {
    console.error('Error al guardar observación:', err);
    res.status(500).send('Error al guardar observación');
  }
});

// Eliminar observación
router.delete('/:id/observaciones/:idObservacion', async (req, res) => {
  const { id, idObservacion } = req.params;
  try {
    await pool.query(
      'DELETE FROM observaciones WHERE id = $1 AND alumno_id = $2',
      [idObservacion, id]
    );
    res.sendStatus(200);
  } catch (err) {
    console.error('Error al eliminar observación:', err);
    res.status(500).send('Error al eliminar observación');
  }
});


// === ADJUNTOS ===

// Obtener archivos adjuntos de un alumno.
// Los archivos son PRIVADOS en Firebase Storage: cada vez que el panel
// lista los adjuntos se genera un link temporal (1 hora) para verlos.
router.get('/:id/adjuntos', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!id) return res.status(400).send('id inválido');
  try {
    const result = await pool.query(
      'SELECT id, alumno_id, nombre_archivo, nombre_original, fecha FROM adjuntos WHERE alumno_id = $1 ORDER BY fecha DESC',
      [id]
    );
    const filas = await Promise.all(result.rows.map(async (a) => {
      let url = null;
      try {
        [url] = await bucket.file(a.nombre_archivo).getSignedUrl({
          action: 'read',
          expires: Date.now() + DURACION_LINK_MS,
        });
      } catch (e) {
        console.warn('No se pudo generar el link del adjunto', a.id, e.message);
      }
      return { ...a, url };
    }));
    res.json(filas);
  } catch (err) {
    console.error('Error al obtener adjuntos:', err);
    res.status(500).send('Error al obtener adjuntos');
  }
});

// Subir archivo adjunto a Firebase (privado)
router.post('/:id/adjuntos', (req, res, next) => {
  upload.single('archivo')(req, res, (err) => {
    if (err) {
      const msg = err.code === 'LIMIT_FILE_SIZE' ? 'El archivo supera los 10 MB' : err.message;
      return res.status(400).send(msg);
    }
    next();
  });
}, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const archivo = req.file;
  if (!id) return res.status(400).send('id inválido');
  if (!archivo) return res.status(400).send('Archivo no recibido');

  try {
    const { rowCount } = await pool.query('SELECT 1 FROM alumnos WHERE id = $1', [id]);
    if (!rowCount) return res.status(404).send('Alumno no encontrado');

    // Nombre generado (sin el nombre original, que puede tener datos
    // personales) y dentro de la carpeta de la alumna.
    const ext = TIPOS_ADJUNTO[archivo.mimetype];
    const nombreUnico = `adjuntos/${id}/${Date.now()}-${uuidv4()}${ext}`;
    // multer entrega el nombre en latin1: se pasa a UTF-8 para que los
    // acentos se vean bien en el panel.
    const nombreOriginal = Buffer.from(String(archivo.originalname || 'archivo'), 'latin1').toString('utf8')
      .replace(/[<>"'`\\/]/g, '').slice(0, 120);

    await bucket.file(nombreUnico).save(archivo.buffer, {
      resumable: false,
      contentType: archivo.mimetype,
      metadata: { contentDisposition: 'inline' },
    });

    await pool.query(
      `INSERT INTO adjuntos (alumno_id, nombre_archivo, nombre_original, url, fecha)
       VALUES ($1, $2, $3, '', NOW())`,
      [id, nombreUnico, nombreOriginal]
    );
    res.sendStatus(200);
  } catch (err) {
    console.error('Error al subir archivo:', err);
    if (!res.headersSent) res.status(500).send('Error al subir archivo');
  }
});

// Eliminar archivo adjunto: primero se verifica en la base que el archivo
// sea de esa alumna; recién ahí se borra de Storage.
router.delete('/:id/archivos/:nombreArchivo', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const { nombreArchivo } = req.params;
  if (!id) return res.status(400).send('id inválido');

  try {
    const { rowCount } = await pool.query(
      'SELECT 1 FROM adjuntos WHERE alumno_id = $1 AND nombre_archivo = $2',
      [id, nombreArchivo]
    );
    if (!rowCount) return res.status(404).send('Adjunto no encontrado');

    try {
      await bucket.file(nombreArchivo).delete();
    } catch (error) {
      if (error.code !== 404) throw error;
      console.warn(`Archivo no encontrado en Firebase: ${nombreArchivo}`);
    }

    await pool.query(
      'DELETE FROM adjuntos WHERE alumno_id = $1 AND nombre_archivo = $2',
      [id, nombreArchivo]
    );
    res.sendStatus(200);
  } catch (err) {
    console.error('Error al eliminar archivo adjunto:', err);
    res.status(500).send('Error al eliminar archivo');
  }
});

router.get('/buscar', async (req, res) => {
  // Se escapan los comodines de LIKE (% y _) para que la búsqueda sea
  // literal, y se limita el largo.
  const q = String(req.query.q || '').slice(0, 60).replace(/[\\%_]/g, (c) => '\\' + c);
  try {
    const resultado = await pool.query(`
      SELECT id, numero_alumno, nombre, apellido
      FROM alumnos
      WHERE CAST(numero_alumno AS TEXT) ILIKE $1 ESCAPE '\\'
         OR nombre ILIKE $1 ESCAPE '\\'
         OR apellido ILIKE $1 ESCAPE '\\'
      ORDER BY apellido, nombre
      LIMIT 20
    `, [`%${q}%`]);

    res.json(resultado.rows);
  } catch (err) {
    console.error('Error al buscar alumnos:', err);
    res.status(500).send('Error al buscar alumnos');
  }
});

const ExcelJS = require('exceljs');

router.get('/exportar-xls', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM alumnos ORDER BY numero_alumno ASC');
    const workbook = new ExcelJS.Workbook();
    const worksheet = workbook.addWorksheet('Alumnos');

    worksheet.columns = [
      { header: 'N°', key: 'numero_alumno', width: 10 },
      { header: 'Nombre', key: 'nombre', width: 20 },
      { header: 'Apellido', key: 'apellido', width: 20 },
      { header: 'Teléfono', key: 'telefono', width: 15 },
      { header: 'Contacto', key: 'contacto_nombre', width: 20 },
      { header: 'Tel. contacto', key: 'contacto_telefono', width: 15 },
      { header: 'Fecha nacimiento', key: 'fecha_nacimiento', width: 15 },
      { header: 'Edad', key: 'edad', width: 8 },
      { header: 'Fecha ingreso', key: 'fecha_inicio', width: 15 },
      { header: 'Tipo clase', key: 'tipo_clase', width: 20 },
      { header: 'Sede', key: 'sede', width: 10 },
      { header: 'Activo', key: 'activo', width: 8 },
    ];

    result.rows.forEach(alumno => {
      worksheet.addRow(alumno);
    });

    res.setHeader('Content-Type', 'application/vnd.ms-excel');
    res.setHeader('Content-Disposition', 'attachment; filename="alumnos.xls"');

    await workbook.xlsx.write(res);
    res.end();
  } catch (err) {
    console.error('Error al exportar alumnos:', err);
    res.status(500).send('Error al exportar');
  }
});



/** Pasa a privados los adjuntos que se subieron como públicos. Devuelve cuántos. */
async function privatizarAdjuntosExistentes() {
  const { rows } = await pool.query('SELECT nombre_archivo FROM adjuntos');
  let n = 0;
  for (const r of rows) {
    try {
      await bucket.file(r.nombre_archivo).makePrivate();
      n++;
    } catch (e) {
      if (e.code !== 404) console.warn('No se pudo pasar a privado', r.nombre_archivo, e.message);
    }
  }
  console.log(`🔒 Adjuntos pasados a privados: ${n}/${rows.length}`);
  return n;
}

module.exports = router;
module.exports.privatizarAdjuntosExistentes = privatizarAdjuntosExistentes;
