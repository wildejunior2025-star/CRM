alter table public.categorias add column if not exists sem_feriado boolean not null default false;
comment on column public.categorias.sem_feriado is 'Categoria com horario (ex.: Happy Hour) que NAO vende em feriado nacional.';
update public.categorias set sem_feriado = true where empresa_id = '0571a446-84a3-4bb4-af42-5333fe7efdc9' and nome = 'Happy Hour';
