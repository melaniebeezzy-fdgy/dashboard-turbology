// GET /api/batching — Agrupamiento de órdenes a un mismo RT, por POSESIÓN REAL del repartidor.
// Un pedido está "agrupado" si el mismo RT (misma cocina, mismo día) lo toma mientras aún
// lleva otro: la toma del siguiente ocurre ANTES de que el anterior llegue a destino
// (solape de ventanas domiciliary_did_take → domiciliary_at_destination). Esto descarta los
// viajes secuenciales (tomó el 2º después de entregar el 1º), que NO son agrupamiento.
// Dentro del grupo, cada orden se clasifica por el gap (en segundos) entre tomas del RT:
//   BUNDLE   = ≤ 60 s  (el RT recoge las dos casi juntas)
//   BATCHING = > 60 s  (apila la 2ª más de 1 min después, pero antes de entregar la 1ª)
// Solo órdenes con RT identificado (domiciliary no nulo) — es un piso (~53% de cobertura del RT).
// Params: country=CO|MX|PE  from=YYYY-MM-DD  to=YYYY-MM-DD  (rango inclusivo por order_day; máx 45 días)
// Shape: { country, from, to, bundleSec, rows:[[kitchen, total, b2,b3,b4, t2,t3,t4], ...] }
//   total = órdenes con RT; b* = órdenes en BUNDLE por tamaño de viaje (2/3/4+); t* = órdenes en BATCHING por tamaño.
import { guard, parseCountry, parseDate, getClient, setCache, sendJson, httpError, serverError } from './_db.js';

const MAX_SPAN_DAYS = 45;
const BUNDLE_SEC = 60;   // ≤ 60 s entre tomas = bundle; por encima (con solape) = batching

export default async function handler(req, res) {
  if (!guard(req, res)) return;
  const q = req.query || {};
  const country = parseCountry(q);
  if (!country) return httpError(res, 400, 'Parámetro country inválido (usa CO, MX o PE).');
  const from = parseDate(q.from), to = parseDate(q.to);
  if (!from || !to) return httpError(res, 400, 'Parámetros from/to obligatorios en formato YYYY-MM-DD.');
  if (from > to) return httpError(res, 400, 'from no puede ser mayor que to.');
  if ((new Date(to) - new Date(from)) / 86400000 > MAX_SPAN_DAYS) return httpError(res, 400, `Rango máximo ${MAX_SPAN_DAYS} días.`);

  const sql = `
    WITH rt AS (
      SELECT o.kitchen, o.kitchen_id, o.domiciliary, o.order_day, o.provider_order_id AS oid,
             o.domiciliary_did_take AS take_t, o.domiciliary_at_destination AS dest_t
      FROM fdgy_views.orders_consolidado o
      WHERE o.company_id='fdgy' AND o.country=$1 AND o.provider_new_name='Rappi' AND o.brand ILIKE '%Turbo%'
        AND o.order_state='Finalized' AND o.domiciliary IS NOT NULL
        AND o.order_day BETWEEN $2 AND $3
    ),
    tot AS (SELECT kitchen, COUNT(*)::int AS total FROM rt GROUP BY kitchen),
    trk AS (   -- solo con tiempos de RT, para agrupar por posesión
      SELECT kitchen, kitchen_id, domiciliary, order_day, oid, take_t, dest_t,
        LAG(dest_t)  OVER (PARTITION BY kitchen_id,domiciliary,order_day ORDER BY take_t, oid) AS prev_dest,
        LAG(take_t)  OVER (PARTITION BY kitchen_id,domiciliary,order_day ORDER BY take_t, oid) AS prev_take,
        LEAD(take_t) OVER (PARTITION BY kitchen_id,domiciliary,order_day ORDER BY take_t, oid) AS next_take
      FROM rt WHERE take_t IS NOT NULL AND dest_t IS NOT NULL
    ),
    marked AS (
      SELECT kitchen, kitchen_id, domiciliary, order_day, oid, take_t,
        CASE WHEN prev_dest IS NULL OR take_t >= prev_dest THEN 1 ELSE 0 END AS newg,
        CASE WHEN prev_dest IS NOT NULL AND take_t < prev_dest THEN DATEDIFF(second, prev_take, take_t) END AS gp,
        CASE WHEN next_take IS NOT NULL AND next_take < dest_t THEN DATEDIFF(second, take_t, next_take) END AS gn
      FROM trk
    ),
    numbered AS (
      SELECT *, SUM(newg) OVER (PARTITION BY kitchen_id,domiciliary,order_day ORDER BY take_t, oid
                                ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS gnum
      FROM marked
    ),
    sized AS (
      SELECT kitchen, LEAST(COALESCE(gp,1000000), COALESCE(gn,1000000)) AS join_gap,
             COUNT(*) OVER (PARTITION BY kitchen_id,domiciliary,order_day,gnum) AS sz
      FROM numbered
    ),
    agg AS (
      SELECT kitchen,
        SUM(CASE WHEN sz=2  AND join_gap<=${BUNDLE_SEC} THEN 1 ELSE 0 END)::int AS b2,
        SUM(CASE WHEN sz=3  AND join_gap<=${BUNDLE_SEC} THEN 1 ELSE 0 END)::int AS b3,
        SUM(CASE WHEN sz>=4 AND join_gap<=${BUNDLE_SEC} THEN 1 ELSE 0 END)::int AS b4,
        SUM(CASE WHEN sz=2  AND join_gap>${BUNDLE_SEC} AND join_gap<1000000 THEN 1 ELSE 0 END)::int AS t2,
        SUM(CASE WHEN sz=3  AND join_gap>${BUNDLE_SEC} AND join_gap<1000000 THEN 1 ELSE 0 END)::int AS t3,
        SUM(CASE WHEN sz>=4 AND join_gap>${BUNDLE_SEC} AND join_gap<1000000 THEN 1 ELSE 0 END)::int AS t4
      FROM sized GROUP BY kitchen
    )
    SELECT t.kitchen, t.total,
      COALESCE(a.b2,0) AS b2, COALESCE(a.b3,0) AS b3, COALESCE(a.b4,0) AS b4,
      COALESCE(a.t2,0) AS t2, COALESCE(a.t3,0) AS t3, COALESCE(a.t4,0) AS t4
    FROM tot t LEFT JOIN agg a ON a.kitchen=t.kitchen
    ORDER BY t.total DESC`;

  let client;
  try {
    client = await getClient();
    const rows = (await client.query(sql, [country, from, to])).rows
      .map(x => [x.kitchen == null ? '—' : String(x.kitchen), x.total | 0, x.b2 | 0, x.b3 | 0, x.b4 | 0, x.t2 | 0, x.t3 | 0, x.t4 | 0]);
    setCache(res, 3600);
    sendJson(res, { country, from, to, bundleSec: BUNDLE_SEC, rows });
  } catch (e) {
    return serverError(res, e, 'batching');
  } finally { try { if (client) await client.end(); } catch (e) {} }
}
