import { mkdirSync } from "node:fs";

/** Minimalny wspólny interfejs dla PostgreSQL (serwer) i PGlite (lokalnie, bez instalacji). */
export interface Db {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  close(): Promise<void>;
}

const SCHEMA = [
  `create table if not exists stations (
    id text primary key,
    name text not null,
    password_hash text,
    vendor text, model text, firmware text, serial text,
    booted_at timestamptz,
    last_seen_at timestamptz,
    created_at timestamptz not null default now()
  )`,
  `create table if not exists connectors (
    station_id text not null references stations(id) on delete cascade,
    connector_id integer not null,
    status text not null,
    error_code text,
    info text,
    updated_at timestamptz not null default now(),
    primary key (station_id, connector_id)
  )`,
  `create table if not exists cards (
    id_tag text primary key,
    label text not null,
    blocked boolean not null default false,
    created_at timestamptz not null default now()
  )`,
  // Karty, które ktoś przyłożył, a których nie ma na liście. Operator może je dodać jednym kliknięciem.
  `create table if not exists unknown_cards (
    id_tag text primary key,
    station_id text not null references stations(id) on delete cascade,
    seen_at timestamptz not null default now()
  )`,
  // Jednorazowe identyfikatory wydawane przy autoryzacji ładowania z portalu.
  `create table if not exists portal_tags (
    id_tag text primary key,
    station_id text not null references stations(id) on delete cascade,
    connector_id integer not null,
    created_at timestamptz not null default now()
  )`,
  `create table if not exists transactions (
    id serial primary key,
    station_id text not null references stations(id),
    connector_id integer not null,
    id_tag text not null,
    source text not null,
    auth_status text not null,
    started_at timestamptz not null,
    meter_start integer not null,
    stopped_at timestamptz,
    meter_stop integer,
    stop_reason text,
    meter_last integer,
    power_w double precision,
    current_a double precision,
    voltage_v double precision,
    meter_at timestamptz,
    unique (station_id, connector_id, id_tag, started_at, meter_start)
  )`,
  `create index if not exists transactions_open on transactions (station_id, connector_id) where stopped_at is null`,
  `create table if not exists messages (
    id serial primary key,
    station_id text not null references stations(id) on delete cascade,
    at timestamptz not null default now(),
    direction text not null,
    kind text not null,
    action text,
    payload text not null
  )`,
  // Po usunięciu karty historia i raporty nadal pokazują, kto ładował.
  `alter table transactions add column if not exists deleted_card_label text`,

  // Organizacje. Brak org_id oznacza stację, kartę lub sesję spoza organizacji, widoczną tylko dla administratora.
  `create table if not exists organizations (
    id serial primary key,
    name text not null unique,
    created_at timestamptz not null default now()
  )`,
  `create table if not exists users (
    id serial primary key,
    login text not null unique,
    password_hash text not null,
    org_id integer not null references organizations(id) on delete cascade,
    created_at timestamptz not null default now()
  )`,
  `alter table stations add column if not exists org_id integer references organizations(id)`,
  // Sesja zapamiętuje organizację z chwili startu, więc przeniesienie stacji nie przenosi historii.
  `alter table transactions add column if not exists org_id integer references organizations(id)`,
  // Ta sama karta może należeć do kilku organizacji, dlatego numer karty nie jest już kluczem.
  `alter table cards add column if not exists id serial`,
  `alter table cards add column if not exists org_id integer references organizations(id)`,
  `alter table cards drop constraint if exists cards_pkey`,
  `create unique index if not exists cards_id on cards (id)`,
  `create unique index if not exists cards_org_tag on cards (coalesce(org_id, 0), id_tag)`,
  `alter table unknown_cards drop constraint if exists unknown_cards_pkey`,
  // Limit prądu z portalu. installer_max_a to wartość ustawiona przez instalatora, której portal nie przekracza.
  `alter table stations add column if not exists installer_max_a integer`,
  `alter table stations add column if not exists limit_a integer`,
  // pending: czeka na wysłanie, applied: stacja przyjęła, rejected: stacja odrzuciła.
  `alter table stations add column if not exists limit_state text`,
  `alter table stations add column if not exists limit_at timestamptz`,
  // Osobny limit złącza w stacji z kilkoma złączami. Znaczenie pól takie samo jak przy stacji.
  `alter table connectors add column if not exists limit_a integer`,
  `alter table connectors add column if not exists limit_state text`,
  `alter table connectors add column if not exists limit_at timestamptz`,
  // Gniazdo lub kabel wybrane ręcznie. Puste pole oznacza rozpoznanie po modelu.
  `alter table stations add column if not exists outlet text`,
  // Stała blokada kabla. Puste pole oznacza, że portal nie rusza ustawienia stacji.
  `alter table stations add column if not exists cable_lock boolean`,
  // pending: czeka na wysłanie, applied: działa, reboot: zadziała po restarcie, rejected: stacja odrzuciła lub nie zna ustawienia.
  `alter table stations add column if not exists cable_lock_state text`,
  `create unique index if not exists unknown_cards_station_tag on unknown_cards (station_id, id_tag)`,
  `create index if not exists messages_station on messages (station_id, id)`,
  // password_hash i password_confirmed zostały po dawnych hasłach stacji. Portal już ich nie używa.
  `alter table stations add column if not exists password_confirmed boolean not null default true`,
  // Kto i co zmienił w portalu. Bez treści żądań, bo bywają w nich hasła.
  `create table if not exists audit (
    id serial primary key,
    at timestamptz not null default now(),
    login text not null,
    ip text,
    method text not null,
    path text not null
  )`,
  // Czytelny opis zmiany, na przykład nazwa karty albo okres pobranego raportu.
  `alter table audit add column if not exists detail text`,
  `alter table stations add column if not exists address text`,
  // Od kiedy stacja należy do organizacji. Wcześniejsze logi mogą zawierać karty poprzedniej organizacji, więc jej nie pokazujemy.
  `alter table stations add column if not exists org_at timestamptz`,
  `update stations set org_at = now() where org_id is not null and org_at is null`,
  // Role: owner (właściciel), user (użytkownik), service (serwis).
  `alter table users add column if not exists role text not null default 'owner'`,
  // Posiadacz karty i jego konto w portalu. Sesja zapamiętuje konto z chwili startu.
  `alter table cards add column if not exists holder text`,
  `alter table cards add column if not exists user_id integer references users(id) on delete set null`,
  `alter table portal_tags add column if not exists user_id integer references users(id) on delete set null`,
  `alter table transactions add column if not exists user_id integer references users(id) on delete set null`,
  // Para do deleted_card_label. Obie kolumny zapamiętują też dane karty sprzed zmiany posiadacza.
  `alter table transactions add column if not exists deleted_card_holder text`,
  // Historia zostaje po usunięciu karty, dlatego nie ma tu kluczy obcych.
  `create table if not exists card_history (
    id serial primary key,
    card_id integer not null,
    org_id integer,
    at timestamptz not null default now(),
    login text not null,
    change text not null
  )`,
  `create index if not exists card_history_card on card_history (card_id, id)`,
  // Dane do faktury i okres subskrypcji.
  `alter table organizations add column if not exists invoice_name text`,
  `alter table organizations add column if not exists nip text`,
  `alter table organizations add column if not exists invoice_address text`,
  `alter table organizations add column if not exists invoice_email text`,
  `alter table organizations add column if not exists sub_from date`,
  `alter table organizations add column if not exists sub_to date`,
  `alter table organizations add column if not exists renewal_requested_at timestamptz`,
  // Zmiana ID stacji przenosi za nią złącza, sesje i logi. Starsze bazy mają klucze obce bez tej reguły.
  `do $$ declare k record; begin
    for k in select conrelid::regclass as tab, conname, pg_get_constraintdef(oid) as def from pg_constraint
      where contype = 'f' and confrelid = 'stations'::regclass and confupdtype <> 'c' loop
      execute format('alter table %s drop constraint %I, add constraint %I %s on update cascade', k.tab, k.conname, k.conname, k.def);
    end loop;
  end $$`,
];

/** Bez adresu bazy dane trafiają do katalogu `dataDir`, a bez katalogu tylko do pamięci (testy). */
export async function openDb(url: string | undefined, dataDir?: string): Promise<Db> {
  let db: Db;
  if (url) {
    const { default: pg } = await import("pg");
    const pool = new pg.Pool({ connectionString: url, max: 5 });
    pool.on("error", (err) => console.error("Błąd połączenia z bazą:", err.message));
    db = {
      query: async (sql, params) => (await pool.query(sql, params)).rows,
      close: () => pool.end(),
    };
  } else {
    const { PGlite } = await import("@electric-sql/pglite");
    if (dataDir) mkdirSync(dataDir, { recursive: true });
    const lite = await PGlite.create(dataDir ?? "memory://");
    db = {
      query: async <T>(sql: string, params?: unknown[]) => (await lite.query<T>(sql, params)).rows,
      close: () => lite.close(),
    };
  }
  for (const statement of SCHEMA) await db.query(statement);
  return db;
}
