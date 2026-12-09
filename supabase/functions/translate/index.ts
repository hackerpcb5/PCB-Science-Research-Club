// Supabase Edge Function: proxy seguro hacia DeepL API Free con caché en la base de datos.
//
// Secretos necesarios (supabase secrets set ...):
//   DEEPL_API_KEY    -> tu clave de DeepL (termina en ":fx" en el plan gratuito)
//   ALLOWED_ORIGINS  -> (opcional) dominios permitidos separados por coma,
//                       ej: "https://tu-sitio.vercel.app,https://usuario.github.io"
// SUPABASE_URL y SUPABASE_SERVICE_ROLE_KEY los inyecta Supabase automáticamente.

import { createClient } from "jsr:@supabase/supabase-js@2";

const DEEPL_API_KEY = Deno.env.get("3c140719-c2c2-44ec-96e3-e375ec7e749e:fx") ?? "";
const DEEPL_URL = DEEPL_API_KEY.endsWith(":fx")
  ? "https://api-free.deepl.com/v2/translate"
  : "https://api.deepl.com/v2/translate";

const ALLOWED_ORIGINS = (Deno.env.get("ALLOWED_ORIGINS") ?? "")
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);

// Idiomas de destino aceptados (el original de la web es español).
const ALLOWED_TARGETS = new Set(["EN-US", "EN-GB", "ES", "FR", "PT-BR", "DE", "IT"]);

// Límites para proteger la cuota gratuita (500.000 caracteres/mes).
const MAX_TEXTS = 100;
const MAX_TEXT_LENGTH = 5000;
const MAX_TOTAL_LENGTH = 30000;

const supabase = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);

function corsHeaders(origin: string | null): Record<string, string> {
  let allow = "*";
  if (ALLOWED_ORIGINS.length) {
    allow = origin && ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  }
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}

function json(body: unknown, status: number, headers: Record<string, string>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...headers, "Content-Type": "application/json" },
  });
}

async function sha256(text: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

Deno.serve(async (req) => {
  const origin = req.headers.get("Origin");
  const cors = corsHeaders(origin);

  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Método no permitido" }, 405, cors);

  if (ALLOWED_ORIGINS.length && origin && !ALLOWED_ORIGINS.includes(origin)) {
    return json({ error: "Origen no permitido" }, 403, cors);
  }
  if (!DEEPL_API_KEY) return json({ error: "Falta DEEPL_API_KEY en los secretos" }, 500, cors);

  let payload: { text?: unknown; target_lang?: unknown };
  try {
    payload = await req.json();
  } catch {
    return json({ error: "JSON inválido" }, 400, cors);
  }

  const texts = Array.isArray(payload.text) ? payload.text : [payload.text];
  const target = String(payload.target_lang ?? "EN-US").toUpperCase();

  if (!ALLOWED_TARGETS.has(target)) return json({ error: "Idioma no soportado" }, 400, cors);
  if (!texts.length || texts.length > MAX_TEXTS || texts.some((t) => typeof t !== "string")) {
    return json({ error: `Envía entre 1 y ${MAX_TEXTS} textos` }, 400, cors);
  }
  const strings = texts as string[];
  if (strings.some((t) => t.length > MAX_TEXT_LENGTH) ||
      strings.reduce((n, t) => n + t.length, 0) > MAX_TOTAL_LENGTH) {
    return json({ error: "Texto demasiado largo" }, 400, cors);
  }

  // 1) Buscar en caché
  const hashes = await Promise.all(strings.map(sha256));
  const results: (string | null)[] = new Array(strings.length).fill(null);

  const { data: cached, error: cacheError } = await supabase
    .from("traducciones")
    .select("hash, traducido")
    .eq("idioma", target)
    .in("hash", [...new Set(hashes)]);

  if (cacheError) console.error("Error leyendo caché:", cacheError.message);

  const cacheMap = new Map((cached ?? []).map((r) => [r.hash, r.traducido as string]));
  hashes.forEach((h, i) => {
    if (cacheMap.has(h)) results[i] = cacheMap.get(h)!;
  });

  // 2) Traducir con DeepL sólo lo que falta (sin duplicados)
  const missing = new Map<string, string>(); // hash -> texto
  hashes.forEach((h, i) => {
    if (results[i] === null) missing.set(h, strings[i]);
  });

  if (missing.size) {
    const missingHashes = [...missing.keys()];
    const missingTexts = [...missing.values()];

    const r = await fetch(DEEPL_URL, {
      method: "POST",
      headers: {
        "Authorization": `DeepL-Auth-Key ${DEEPL_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text: missingTexts, source_lang: "ES", target_lang: target }),
    });

    if (!r.ok) {
      const detail = await r.text();
      console.error("DeepL error", r.status, detail);
      const msg = r.status === 456 ? "Cuota mensual de DeepL agotada" : "Error de DeepL";
      return json({ error: msg }, r.status === 456 ? 429 : 502, cors);
    }

    const data = await r.json() as { translations: { text: string }[] };
    const rows = data.translations.map((t, i) => ({
      hash: missingHashes[i],
      idioma: target,
      original: missingTexts[i],
      traducido: t.text,
    }));

    const fresh = new Map(rows.map((row) => [row.hash, row.traducido]));
    hashes.forEach((h, i) => {
      if (results[i] === null) results[i] = fresh.get(h) ?? strings[i];
    });

    const { error: upsertError } = await supabase
      .from("traducciones")
      .upsert(rows, { onConflict: "hash,idioma" });
    if (upsertError) console.error("Error guardando caché:", upsertError.message);
  }

  return json({ translations: results }, 200, cors);
});
