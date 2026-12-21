BEGIN;
CREATE TABLE IF NOT EXISTS public.archive_meta (id integer PRIMARY KEY CHECK(id=1), data jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS public.archive_books (code text PRIMARY KEY CHECK(code ~ '^[0-9]{4,8}$'), data jsonb NOT NULL);
ALTER TABLE public.archive_meta ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.archive_books ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.archive_meta, public.archive_books FROM PUBLIC, anon, authenticated;
INSERT INTO public.archive_meta(id,data) VALUES (1,'{"books":{},"sessions":{}}'::jsonb) ON CONFLICT(id) DO NOTHING;
COMMIT;
