-- Caché de traducciones de DeepL.
-- Ejecutar una vez en Supabase -> SQL Editor.
-- Sólo la Edge Function "translate" (con la service role key) puede leer/escribir:
-- RLS está activado y no hay políticas, así que el público no tiene acceso directo.

create table if not exists public.traducciones (
    hash       text        not null,           -- SHA-256 del texto original
    idioma     text        not null,           -- idioma destino, ej. 'EN-US'
    original   text        not null,
    traducido  text        not null,
    created_at timestamptz not null default now(),
    primary key (hash, idioma)
);

alter table public.traducciones enable row level security;

-- Para corregir una traducción a mano:
--   update public.traducciones set traducido = '...' where original = '...' and idioma = 'EN-US';
-- Para borrar toda la caché:
--   truncate public.traducciones;
