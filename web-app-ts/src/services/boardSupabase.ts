import { countBoardOperations } from '../utils/boardOperationCount';

type SupabaseConfig = {
  url: string;
  secretKey: string;
};

export type BoardSupabaseRow = {
  id: string;
  legacy_id: string | null;
  yearmonth: string;
  author_id: string;
  author_name: string;
  post_title: string;
  bossname: string;
  mode: string;
  damage: number;
  battle_time_seconds: number | null;
  battle_date: string | null;
  post_kind: 'timeline' | 'party';
  difficulty: number;
  operation_count: number | null;
  red_operation_count: number | null;
  visibility: string;
  post_comment: string;
  party: unknown;
  ub_rows: unknown;
  raw_article: unknown;
  created_at: string;
  updated_at: string;
};

export type BoardListRow = Pick<BoardSupabaseRow,
  'id' | 'legacy_id' | 'author_id' | 'author_name' | 'post_title' | 'mode' | 'visibility' |
  'party' | 'operation_count' | 'red_operation_count' | 'post_kind'> & {
  raw_visibility: string | null;
  raw_authorclanid: string | null;
  raw_discord_server: string | null;
  raw_author_name: string | null;
  raw_authorname: string | null;
  raw_author_name_camel: string | null;
  raw_display_name: string | null;
  raw_user_name: string | null;
  raw_title: string | null;
  raw_party: unknown;
};

export type ParsedBoardTimelog = {
  bossname: string;
  mode: string;
  damage: string;
  battleTime: string;
  battleDate: string;
  authorid?: string;
  authorname?: string;
  authorName?: string;
  party: string[];
  ubTimes: string[];
};

export type BoardArticleLike = Record<string, unknown>;

export type BoardUpsertInput = {
  legacyId: string;
  yearmonth: string;
  article: BoardArticleLike;
  authorId: string;
  authorName: string;
} & (
  { postKind?: 'timeline'; battleTimeSeconds: number; battleDateIso: string }
  | { postKind: 'party'; battleTimeSeconds: null; battleDateIso: null }
);

function getSupabaseConfig(): SupabaseConfig | null {
  const url = process.env.SUPABASE_URL;
  const secretKey = process.env.SUPABASE_SECRET_KEY;

  if (!url || !secretKey) {
    return null;
  }

  return { url, secretKey };
}

function getSupabaseTableEndpoint(config: SupabaseConfig, table: string): string {
  return `${config.url.replace(/\/$/, '')}/rest/v1/${table}`;
}

async function supabaseRequest<T>(path: string, init: RequestInit): Promise<T> {
  const config = getSupabaseConfig();
  if (!config) {
    throw new Error('Supabase is not configured');
  }

  const response = await fetch(`${getSupabaseTableEndpoint(config, path)}`, {
    ...init,
    headers: {
      apikey: config.secretKey,
      Authorization: `Bearer ${config.secretKey}`,
      ...(init.headers || {})
    }
  });

  if (!response.ok) {
    const responseText = await response.text();
    throw new Error(`Supabase request failed: ${response.status} ${responseText}`);
  }

  return await response.json() as T;
}

function normalizeYearMonth(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : '';
  return /^\d{6}$/.test(text) ? text : '';
}

function parseDamageValue(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.trunc(value);
  }

  if (typeof value === 'string') {
    const normalized = value.replace(/[,_\s]/g, '');
    const match = normalized.match(/(\d+)/);
    if (match) {
      return Number(match[1]);
    }
  }

  return 0;
}

function normalizeDifficultyValue(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const normalized = Math.trunc(value);
    return normalized >= 1 && normalized <= 5 ? normalized : 3;
  }

  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    if (/^[1-5]$/.test(text)) {
      return Number(text);
    }

    const difficultyMap: Record<string, number> = {
      'full-auto': 1,
      'semi-auto': 2,
      easy: 3,
      normal: 4,
      hard: 5
    };
    if (text in difficultyMap) {
      return difficultyMap[text];
    }
  }

  return 3;
}

function normalizeVisibilityValue(value: unknown): string {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return text === 'all' || text === 'clan' || text === 'self' ? text : 'self';
}

function normalizeStringValue(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function parseBattleTimeToSeconds(value: unknown): number {
  const text = typeof value === 'string' ? value.trim() : '';
  const match = text.match(/^(\d{1,2}):(\d{2})$/);
  if (!match) {
    return 0;
  }

  return (Number(match[1]) * 60) + Number(match[2]);
}

function parseBattleDateToIso(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) {
    return new Date().toISOString();
  }

  const normalized = text.replace(/\//g, '-');
  const isoCandidate = normalized.includes('T') ? normalized : normalized.replace(' ', 'T');
  const parsed = new Date(isoCandidate.length === 16 ? `${isoCandidate}:00` : isoCandidate);
  if (Number.isNaN(parsed.getTime())) {
    return new Date().toISOString();
  }

  return parsed.toISOString();
}

export function parseTimelog(text: string): ParsedBoardTimelog {
  const lines = text.split(/\r?\n/);
  const result: ParsedBoardTimelog = {
    bossname: '',
    mode: '',
    damage: '',
    battleTime: '',
    battleDate: '',
    party: [],
    ubTimes: []
  };
  let section = '';

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }

    if (line.startsWith('クランモード')) {
      result.mode = line;
      const modeBody = line.replace(/^クランモード\s*/, '').trim();
      const bossMatch = modeBody.match(/^(?:\d+段階目\s+)?(.+)$/);
      result.bossname = bossMatch ? bossMatch[1].trim() : modeBody;
    } else if (line.match(/\d+ダメージ/)) {
      result.damage = line;
    } else if (line.startsWith('バトル時間')) {
      result.battleTime = line.replace('バトル時間', '').trim();
    } else if (line.startsWith('バトル日時')) {
      result.battleDate = line.replace('バトル日時', '').trim();
    } else if (line.startsWith('◆パーティ編成')) {
      section = 'party';
    } else if (line.startsWith('◆ユニオンバースト発動時間')) {
      section = 'ub';
    } else if (line.startsWith('----')) {
      section = '';
    } else if (section === 'party') {
      result.party.push(line);
    } else if (section === 'ub') {
      result.ubTimes.push(line);
    }
  }

  return result;
}

export async function getCurrentClanBattleYearMonth(): Promise<string> {
  const rows = await supabaseRequest<Array<{ yearmonth: string }>>('setting_clanbattle?select=yearmonth&id=eq.0&limit=1', {
    method: 'GET'
  });
  const yearmonth = rows[0]?.yearmonth;
  const normalized = normalizeYearMonth(yearmonth);
  if (!normalized) {
    throw new Error('Current clan battle yearmonth is not configured');
  }

  return normalized;
}

export async function getBoardBattleSettings(): Promise<{ yearmonth: string; bossname: string[] }> {
  const [settings] = await supabaseRequest<Array<{ yearmonth: string; bossname: string[] }>>(
    'setting_clanbattle?select=yearmonth,bossname&id=eq.0&limit=1', { method: 'GET' }
  );
  if (!settings || !normalizeYearMonth(settings.yearmonth) || !Array.isArray(settings.bossname) || settings.bossname.length !== 5) {
    throw new Error('Current clan battle settings are not configured');
  }
  return settings;
}

export async function listCurrentMonthBoardPosts(): Promise<BoardSupabaseRow[]> {
  const yearmonth = await getCurrentClanBattleYearMonth();
  return await supabaseRequest<BoardSupabaseRow[]>(`board_posts?select=*&yearmonth=eq.${encodeURIComponent(yearmonth)}&order=created_at.desc`, {
    method: 'GET'
  });
}

export async function listCurrentMonthBoardSummaries(): Promise<BoardListRow[]> {
  const yearmonth = await getCurrentClanBattleYearMonth();
  const select = [
    'id', 'legacy_id', 'author_id', 'author_name', 'post_title', 'mode', 'visibility',
    'party', 'operation_count', 'red_operation_count', 'post_kind',
    'raw_visibility:raw_article->>visibility', 'raw_authorclanid:raw_article->>authorclanid',
    'raw_discord_server:raw_article->setting->>discord_server',
    'raw_author_name:raw_article->>author_name', 'raw_authorname:raw_article->>authorname',
    'raw_author_name_camel:raw_article->>authorName', 'raw_display_name:raw_article->>displayName',
    'raw_user_name:raw_article->>userName', 'raw_title:raw_article->>postTitle',
    'raw_party:raw_article->party'
  ].join(',');
  return await supabaseRequest<BoardListRow[]>(`board_posts?select=${encodeURIComponent(select)}&yearmonth=eq.${encodeURIComponent(yearmonth)}&order=created_at.desc`, {
    method: 'GET'
  });
}

export async function getCurrentMonthBoardPostByLegacyId(legacyId: string): Promise<BoardSupabaseRow | null> {
  return getBoardPostByLegacyIdForMonth(legacyId, await getCurrentClanBattleYearMonth());
}

export async function getBoardPostByLegacyIdForMonth(legacyId: string, yearmonth: string): Promise<BoardSupabaseRow | null> {
  const rows = await supabaseRequest<BoardSupabaseRow[]>(`board_posts?select=*&legacy_id=eq.${encodeURIComponent(legacyId)}&yearmonth=eq.${encodeURIComponent(yearmonth)}&limit=1`, {
    method: 'GET'
  });

  return rows[0] || null;
}

type BoardSourceRow = Pick<BoardListRow, 'legacy_id' | 'author_id' | 'visibility' |
  'raw_visibility' | 'raw_authorclanid' | 'raw_discord_server'>;

export async function listBoardSourceAccessForMonth(ids: string[], yearmonth: string): Promise<BoardSourceRow[]> {
  if (!ids.length) return [];
  const query = new URLSearchParams({
    select: 'legacy_id,author_id,visibility,raw_visibility:raw_article->>visibility,raw_authorclanid:raw_article->>authorclanid,raw_discord_server:raw_article->setting->>discord_server',
    yearmonth: `eq.${yearmonth}`,
    legacy_id: `in.(${ids.map(id => `"${id.replace(/["\\]/g, '\\$&')}"`).join(',')})`,
    limit: String(ids.length)
  });
  return supabaseRequest<BoardSourceRow[]>(`board_posts?${query}`, { method: 'GET' });
}

export async function getAnyBoardPostByLegacyId(legacyId: string): Promise<BoardSupabaseRow | null> {
  const rows = await supabaseRequest<BoardSupabaseRow[]>(`board_posts?select=*&legacy_id=eq.${encodeURIComponent(legacyId)}&limit=1`, {
    method: 'GET'
  });

  return rows[0] || null;
}

export async function upsertBoardPost(input: BoardUpsertInput): Promise<BoardSupabaseRow> {
  const config = getSupabaseConfig();
  if (!config) {
    throw new Error('Supabase is not configured');
  }

  const isParty = input.postKind === 'party';
  const counts = isParty ? null : countBoardOperations(input.article);
  const response = await fetch(`${getSupabaseTableEndpoint(config, 'board_posts')}?on_conflict=legacy_id`, {
    method: 'POST',
    headers: {
      apikey: config.secretKey,
      Authorization: `Bearer ${config.secretKey}`,
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates,return=representation'
    },
    body: JSON.stringify({
      legacy_id: input.legacyId,
      yearmonth: input.yearmonth,
      author_id: input.authorId,
      author_name: input.authorName,
      post_title: normalizeStringValue(input.article.postTitle),
      bossname: normalizeStringValue(input.article.bossname),
      mode: normalizeStringValue(input.article.mode),
      post_kind: input.postKind ?? 'timeline',
      damage: parseDamageValue(input.article.damage),
      battle_time_seconds: input.battleTimeSeconds,
      battle_date: input.battleDateIso,
      difficulty: normalizeDifficultyValue(input.article.difficulty),
      operation_count: counts?.operationCount ?? null,
      red_operation_count: counts?.redOperationCount ?? null,
      visibility: normalizeVisibilityValue(input.article.visibility),
      post_comment: normalizeStringValue(input.article.postComment) || normalizeStringValue(input.article.postcomment),
      party: Array.isArray(input.article.party) ? input.article.party : [],
      ub_rows: isParty ? [] : Array.isArray(input.article.ubRows) ? input.article.ubRows : Array.isArray(input.article.ubTimeline) ? input.article.ubTimeline : [],
      raw_article: input.article
    })
  });

  if (!response.ok) {
    const responseText = await response.text();
    throw new Error(`Supabase upsert board post failed: ${response.status} ${responseText}`);
  }

  const rows = await response.json() as BoardSupabaseRow[];
  const row = rows[0];
  if (!row) {
    throw new Error('Supabase board post upsert returned no rows');
  }

  return row;
}

export async function deleteBoardPostByLegacyId(legacyId: string): Promise<void> {
  const yearmonth = await getCurrentClanBattleYearMonth();
  const config = getSupabaseConfig();
  if (!config) {
    throw new Error('Supabase is not configured');
  }

  const response = await fetch(
    `${getSupabaseTableEndpoint(config, 'board_posts')}?legacy_id=eq.${encodeURIComponent(legacyId)}&yearmonth=eq.${encodeURIComponent(yearmonth)}`,
    {
      method: 'DELETE',
      headers: {
        apikey: config.secretKey,
        Authorization: `Bearer ${config.secretKey}`,
        Prefer: 'return=minimal'
      }
    }
  );

  if (!response.ok) {
    const responseText = await response.text();
    throw new Error(`Supabase delete board post failed: ${response.status} ${responseText}`);
  }
}

export function boardRowToArticle(row: BoardSupabaseRow): BoardArticleLike {
  const rawArticle = row.raw_article && typeof row.raw_article === 'object'
    ? row.raw_article as BoardArticleLike
    : {};

  const postKind = row.post_kind === 'party' ? 'party' : 'timeline';
  const timeSeconds = row.battle_time_seconds ?? 0;
  const battleTime = postKind === 'party' ? null : typeof rawArticle.battleTime === 'string' && rawArticle.battleTime.trim().length > 0
    ? rawArticle.battleTime
    : `${Math.floor(timeSeconds / 60)}:${String(timeSeconds % 60).padStart(2, '0')}`;

  return {
    ...rawArticle,
    uniqueId: row.legacy_id || row.id,
    legacyId: row.legacy_id || row.id,
    postKind,
    yearmonth: row.yearmonth,
    bossname: row.bossname,
    mode: row.mode,
    damage: row.damage,
    battleTime,
    battleDate: postKind === 'party' ? null : typeof rawArticle.battleDate === 'string' && rawArticle.battleDate.trim().length > 0
      ? rawArticle.battleDate
      : row.battle_date,
    author_id: row.author_id,
    authorid: row.author_id,
    authorname: typeof rawArticle.authorname === 'string' ? rawArticle.authorname : row.author_name,
    authorName: typeof rawArticle.authorName === 'string' ? rawArticle.authorName : row.author_name,
    postTitle: typeof rawArticle.postTitle === 'string' ? rawArticle.postTitle : row.post_title,
    postComment: typeof rawArticle.postComment === 'string' ? rawArticle.postComment : typeof rawArticle.postcomment === 'string' ? rawArticle.postcomment : row.post_comment,
    visibility: typeof rawArticle.visibility === 'string' ? rawArticle.visibility : row.visibility,
    difficulty: typeof rawArticle.difficulty === 'number' ? rawArticle.difficulty : row.difficulty,
    party: Array.isArray(rawArticle.party) ? rawArticle.party : row.party,
    ubRows: postKind === 'party' ? [] : Array.isArray(rawArticle.ubRows) ? rawArticle.ubRows : row.ub_rows,
    ubTimeline: postKind === 'party' ? [] : Array.isArray(rawArticle.ubTimeline) ? rawArticle.ubTimeline : row.ub_rows,
    battle_time_seconds: row.battle_time_seconds,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export function boardRowToListItem(row: BoardSupabaseRow): {
  id: string;
  mode: string;
  damage: number;
  battleTime: string;
  battleDate: string;
  authorName: string;
  title: string;
} {
  const article = boardRowToArticle(row);
  return {
    id: row.legacy_id || row.id,
    mode: String(article.mode || row.mode || ''),
    damage: Number(article.damage || row.damage || 0),
    battleTime: String(article.battleTime || ''),
    battleDate: String(article.battleDate || row.battle_date || ''),
    authorName: String(article.authorname || article.authorName || row.author_name || ''),
    title: String(article.postTitle || row.post_title || article.mode || '無題')
  };
}

export function normalizeBattleTimeSeconds(value: unknown): number {
  return parseBattleTimeToSeconds(value);
}

export function normalizeBattleDateIso(value: unknown): string {
  return parseBattleDateToIso(value);
}
