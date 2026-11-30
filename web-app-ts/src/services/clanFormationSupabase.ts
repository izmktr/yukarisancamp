export type FormationStoreConfig = { url: string; secretKey: string };
export type FormationScope = { clanid: string; memberid: string; yearmonth: string };

type FormationValues = {
  party: string[];
  source_board_id: string | null;
  damage: number;
  rental_character: string | null;
};

export type ClanFormationRow = FormationScope & FormationValues & {
  id: string;
  boss_index: number;
  updated_at: string;
};

async function request(
  config: FormationStoreConfig, query: URLSearchParams, method: string, body?: object
): Promise<ClanFormationRow[]> {
  const result = await fetch(`${config.url.replace(/\/$/, '')}/rest/v1/clan_member_formations?${query}`, {
    method,
    headers: {
      apikey: config.secretKey,
      Authorization: `Bearer ${config.secretKey}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation'
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  if (!result.ok) throw new Error(`Supabase formations ${method} failed: ${result.status} ${await result.text()}`);
  return await result.json() as ClanFormationRow[];
}

function scopeQuery(scope: FormationScope): URLSearchParams {
  return new URLSearchParams({
    clanid: `eq.${scope.clanid}`, memberid: `eq.${scope.memberid}`, yearmonth: `eq.${scope.yearmonth}`
  });
}

export async function listClanFormations(config: FormationStoreConfig, scope: FormationScope): Promise<ClanFormationRow[]> {
  const rows: ClanFormationRow[] = [];
  const query = scopeQuery(scope);
  query.set('order', 'boss_index.asc,created_at.asc,id.asc');
  const pageSize = 100;
  query.set('limit', String(pageSize));
  while (true) {
    query.set('offset', String(rows.length));
    const page = await request(config, query, 'GET');
    rows.push(...page);
    if (page.length < pageSize) return rows;
  }
}

export async function getClanFormation(config: FormationStoreConfig, scope: FormationScope, id: string): Promise<ClanFormationRow | null> {
  const query = scopeQuery(scope);
  query.set('id', `eq.${id}`);
  const [row] = await request(config, query, 'GET');
  return row ?? null;
}

export async function saveClanFormation(
  config: FormationStoreConfig, scope: FormationScope, bossIndex: number, values: FormationValues,
  updatedBy: string, current: ClanFormationRow | null
): Promise<ClanFormationRow | null> {
  const fresh = new Date();
  if (current) {
    const previous = Date.parse(current.updated_at);
    if (previous >= fresh.getTime()) fresh.setTime(previous + 1);
  }
  const body = { ...values, updated_by: updatedBy, updated_at: fresh.toISOString() };
  if (current) {
    const query = scopeQuery(scope);
    query.set('id', `eq.${current.id}`);
    query.set('updated_at', `eq.${current.updated_at}`);
    const [row] = await request(config, query, 'PATCH', body);
    return row ?? null;
  }

  const [row] = await request(config, new URLSearchParams(), 'POST', { ...scope, boss_index: bossIndex, ...body });
  if (!row) throw new Error('Supabase formation insert returned no row');
  return row;
}

export async function deleteClanFormation(
  config: FormationStoreConfig, scope: FormationScope, row: ClanFormationRow
): Promise<boolean> {
  const query = scopeQuery(scope);
  query.set('id', `eq.${row.id}`);
  query.set('updated_at', `eq.${row.updated_at}`);
  return (await request(config, query, 'DELETE')).length === 1;
}
