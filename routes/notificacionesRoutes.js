// routes/notificacionesRoutes.js
const express = require("express");
const jwt = require("jsonwebtoken");
const pool = require("../db"); // ✅ conexión a PostgreSQL
const verificarToken = require("../middleware/verificarToken");
const { DESTINOS, parsearSedes, enviarPush } = require("../utils/notificar");
const { yaPasoEsteMes, ahoraAR } = require("../scripts/notificacionesProgramadas");

const router = express.Router();

/** Valida destino/sedes del body. Devuelve { destino, sedes } o { error }. */
function leerDestino(body) {
  const destino = (body.destino || "todos").toString();
  if (!DESTINOS.includes(destino)) {
    return { error: 'Destino inválido (use "todos", "sede" o "mora").' };
  }
  const sedes = destino === "sede" ? parsearSedes(body.sedes) : null;
  if (destino === "sede" && (!sedes || sedes.length === 0)) {
    return { error: "Elegí al menos una sede." };
  }
  return { destino, sedes };
}

/** ¿El pedido trae un token válido del panel? */
function esAdmin(req) {
  try {
    const auth = req.headers.authorization || "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : null;
    if (!token) return false;
    jwt.verify(token, process.env.JWT_ADMIN_SECRET);
    return true;
  } catch (_) {
    return false;
  }
}

// =======================================================
// 🔹 POST /notificaciones/enviar   (solo panel)
// Body: { titulo, mensaje, destino: 'todos'|'sede'|'mora', sedes?: [] }
// Guarda la notificación y la envía por push a quien corresponda.
// =======================================================
router.post("/enviar", verificarToken, async (req, res) => {
  const { titulo, mensaje } = req.body;
  if (!titulo || !mensaje) {
    return res.status(400).json({ error: "El título y el mensaje son obligatorios." });
  }
  const d = leerDestino(req.body);
  if (d.error) return res.status(400).json({ error: d.error });

  try {
    const result = await pool.query(
      `INSERT INTO notificaciones (titulo, mensaje, destino, sedes)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [titulo.trim(), mensaje.trim(), d.destino, d.sedes]
    );

    const envio = await enviarPush({
      titulo: titulo.trim(),
      cuerpo: mensaje.trim(),
      destino: d.destino,
      sedes: d.sedes || [],
      data: { tipo: "notificacion" },
    });

    res.json({
      ok: true,
      mensaje: "Notificación guardada y enviada correctamente.",
      envio,
      data: result.rows[0],
    });
  } catch (error) {
    console.error("❌ Error general al procesar la notificación:", error);
    res.status(500).json({ error: "Error al enviar la notificación." });
  }
});

// =======================================================
// 🔹 GET /notificaciones
// Con token del panel: todas. Sin token (versiones viejas de la app):
// solo las que son para todas, así nadie ve avisos que no son para ella.
// =======================================================
router.get("/", async (req, res) => {
  try {
    const soloTodos = !esAdmin(req);
    const result = await pool.query(
      `SELECT * FROM notificaciones
       ${soloTodos ? "WHERE COALESCE(destino, 'todos') = 'todos'" : ""}
       ORDER BY fecha DESC`
    );
    res.json(result.rows);
  } catch (error) {
    console.error("❌ Error al obtener notificaciones:", error);
    res.status(500).json({ error: "Error al obtener notificaciones." });
  }
});

// =======================================================
// 🔹 NOTIFICACIONES PROGRAMADAS   (solo panel)
// =======================================================

// GET /notificaciones/programadas
router.get("/programadas", verificarToken, async (_req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, titulo, mensaje, destino, sedes, tipo, dia_mes,
              to_char(hora, 'HH24:MI') AS hora,
              to_char(fecha_hora AT TIME ZONE 'America/Argentina/Buenos_Aires',
                      'YYYY-MM-DD"T"HH24:MI') AS fecha_hora,
              activa, ultimo_mes, enviada_en, creada_en
         FROM notificaciones_programadas
        ORDER BY activa DESC, creada_en DESC`
    );
    res.json(rows);
  } catch (error) {
    console.error("❌ GET /notificaciones/programadas:", error);
    res.status(500).json({ error: "Error al obtener las programadas." });
  }
});

// POST /notificaciones/programadas
// Body: { titulo, mensaje, destino, sedes?, tipo: 'unica'|'mensual',
//         fecha_hora?: 'YYYY-MM-DDTHH:MM' (unica, hora Argentina),
//         dia_mes?: 1..31, hora?: 'HH:MM' (mensual) }
router.post("/programadas", verificarToken, async (req, res) => {
  const { titulo, mensaje, tipo } = req.body;
  if (!titulo || !mensaje) {
    return res.status(400).json({ error: "El título y el mensaje son obligatorios." });
  }
  const d = leerDestino(req.body);
  if (d.error) return res.status(400).json({ error: d.error });

  try {
    if (tipo === "unica") {
      const fh = (req.body.fecha_hora || "").toString();
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(fh)) {
        return res.status(400).json({ error: "Elegí el día y la hora." });
      }
      const { rows } = await pool.query(
        `INSERT INTO notificaciones_programadas
           (titulo, mensaje, destino, sedes, tipo, fecha_hora)
         VALUES ($1, $2, $3, $4, 'unica',
                 ($5::timestamp AT TIME ZONE 'America/Argentina/Buenos_Aires'))
         RETURNING id, (fecha_hora <= NOW()) AS en_el_pasado`,
        [titulo.trim(), mensaje.trim(), d.destino, d.sedes, fh.slice(0, 16)]
      );
      return res.json({
        ok: true,
        id: rows[0].id,
        aviso: rows[0].en_el_pasado
          ? "La fecha ya pasó: se va a enviar en los próximos minutos."
          : null,
      });
    }

    if (tipo === "mensual") {
      const dia = parseInt(req.body.dia_mes, 10);
      const hora = (req.body.hora || "").toString().slice(0, 5);
      if (!(dia >= 1 && dia <= 31)) {
        return res.status(400).json({ error: "El día del mes tiene que ser entre 1 y 31." });
      }
      if (!/^\d{2}:\d{2}$/.test(hora)) {
        return res.status(400).json({ error: "Elegí la hora." });
      }
      // Si este mes ya pasó ese día/hora, arranca el mes que viene (no
      // queremos que salga en el momento de crearla).
      const now = ahoraAR();
      const ultimoMes = yaPasoEsteMes(dia, hora, now) ? now.mes : null;

      const { rows } = await pool.query(
        `INSERT INTO notificaciones_programadas
           (titulo, mensaje, destino, sedes, tipo, dia_mes, hora, ultimo_mes)
         VALUES ($1, $2, $3, $4, 'mensual', $5, $6, $7)
         RETURNING id`,
        [titulo.trim(), mensaje.trim(), d.destino, d.sedes, dia, hora, ultimoMes]
      );
      return res.json({
        ok: true,
        id: rows[0].id,
        aviso: ultimoMes ? "Este mes ya pasó ese día: la primera sale el mes que viene." : null,
      });
    }

    res.status(400).json({ error: 'Tipo inválido (use "unica" o "mensual").' });
  } catch (error) {
    console.error("❌ POST /notificaciones/programadas:", error);
    res.status(500).json({ error: "Error al programar la notificación." });
  }
});

// PATCH /notificaciones/programadas/:id   { activa: true|false }
router.patch("/programadas/:id", verificarToken, async (req, res) => {
  try {
    const activa = req.body.activa === true || req.body.activa === "true";
    const { rowCount } = await pool.query(
      `UPDATE notificaciones_programadas SET activa = $1 WHERE id = $2`,
      [activa, req.params.id]
    );
    if (!rowCount) return res.status(404).json({ error: "No encontrada." });
    res.json({ ok: true });
  } catch (error) {
    console.error("❌ PATCH /notificaciones/programadas:", error);
    res.status(500).json({ error: "Error al actualizar." });
  }
});

// DELETE /notificaciones/programadas/:id
router.delete("/programadas/:id", verificarToken, async (req, res) => {
  try {
    const { rowCount } = await pool.query(
      `DELETE FROM notificaciones_programadas WHERE id = $1`,
      [req.params.id]
    );
    if (!rowCount) return res.status(404).json({ error: "No encontrada." });
    res.json({ ok: true });
  } catch (error) {
    console.error("❌ DELETE /notificaciones/programadas:", error);
    res.status(500).json({ error: "Error al eliminar." });
  }
});

// =======================================================
// 🔹 DELETE /notificaciones/:id   (solo panel)
// =======================================================
router.delete("/:id", verificarToken, async (req, res) => {
  const { id } = req.params;
  try {
    const result = await pool.query("DELETE FROM notificaciones WHERE id = $1", [id]);
    if (result.rowCount === 0) {
      return res.status(404).json({ error: "Notificación no encontrada." });
    }
    console.log(`🗑️ Notificación eliminada (ID: ${id})`);
    res.json({ ok: true, mensaje: "Notificación eliminada correctamente." });
  } catch (error) {
    console.error("❌ Error al eliminar notificación:", error);
    res.status(500).json({ error: "Error al eliminar la notificación." });
  }
});

module.exports = router;
