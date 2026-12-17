-- Supply tracker: consumable materials (album boxes, shopping bags …) that are
-- bought from a supplier, held at the printer/packer and used up as products
-- are packed. Stock is never typed in day to day: it is calculated as
--   last count + purchases + adjustments − usage
-- where usage = products sent to print (sup_output) × usage rules (sup_recipe).
-- Additive only: no existing table is changed.

create table if not exists public.sup_material (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  category text not null default 'Packaging',
  unit text not null default 'pcs',
  supplier text,
  held_at text,                                   -- where the stock physically sits
  reorder_level numeric,                          -- flag when calculated stock is at/below this
  zoho_item_ids text[] not null default '{}',     -- Zoho Books items that feed purchases
  notes text,
  sort integer not null default 0,
  archived boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Ledger. purchase: qty received (+), unit_cost excl. VAT.
-- count: qty physically on hand at end of that day (re-bases the calculation).
-- adjust: signed correction (damaged, samples, returns …).
create table if not exists public.sup_movement (
  id uuid primary key default gen_random_uuid(),
  material_id uuid not null references public.sup_material(id) on delete cascade,
  kind text not null check (kind in ('purchase','count','adjust')),
  date date not null,
  qty numeric not null,
  unit_cost numeric,
  currency text not null default 'AED',
  supplier text,
  bill_no text,
  source text not null default 'manual',          -- manual | zoho
  source_ref text unique,                         -- zoho:<bill_id>:<item_id>
  needs_review boolean not null default false,
  note text,
  created_by text,
  created_at timestamptz not null default now()
);
create index if not exists sup_movement_material_date on public.sup_movement (material_id, date);

-- What was sent to print/pack. period='month' rows are monthly totals dated the
-- 1st of the month (imported from monday); period='day' rows are single entries.
create table if not exists public.sup_output (
  id uuid primary key default gen_random_uuid(),
  date date not null,
  period text not null default 'day' check (period in ('day','month')),
  product text not null,
  qty numeric not null default 1,
  source text not null default 'manual',          -- manual | monday
  source_ref text unique,                         -- monday:<board>:<yyyy-mm>:<product>
  note text,
  created_by text,
  created_at timestamptz not null default now()
);
create index if not exists sup_output_date on public.sup_output (date);

-- Usage rules: one unit of <product> uses qty_per_unit of <material>.
-- A row with material_id null means "this product uses nothing we track".
create table if not exists public.sup_recipe (
  id uuid primary key default gen_random_uuid(),
  product text not null,
  material_id uuid references public.sup_material(id) on delete cascade,
  qty_per_unit numeric not null default 1 check (qty_per_unit > 0),
  created_at timestamptz not null default now(),
  unique (product, material_id)
);

alter table public.sup_material enable row level security;
alter table public.sup_movement enable row level security;
alter table public.sup_output   enable row level security;
alter table public.sup_recipe   enable row level security;

do $$
declare t text;
begin
  foreach t in array array['sup_material','sup_movement','sup_output','sup_recipe'] loop
    if not exists (select 1 from pg_policies where schemaname='public' and tablename=t and policyname=t||'_auth') then
      execute format('create policy %I on public.%I for all to authenticated using (true) with check (true)', t||'_auth', t);
    end if;
  end loop;
end $$;
