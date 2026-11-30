import { canEditArticle, canViewArticle } from '../utils/boardAccess';
import { Request, Response, Router } from 'express';
import { resolveCharacterImageUrl } from '../services/characterSupabase';
import { BoardDetailPartyMember, isFiveCharacterParty, isTimelinePartyMember, normalizeBossNameForCompare, parseFormationDamage, resolveBoardDetailPartyMembers, resolveFormationBossIndex, TimelinePartyMember } from '../utils/boardParty';
import {
  BoardSupabaseRow,
  boardRowToArticle,
  deleteBoardPostByLegacyId,
  getBoardBattleSettings,
  getCurrentClanBattleYearMonth,
  getAnyBoardPostByLegacyId,
  getCurrentMonthBoardPostByLegacyId,
  listCurrentMonthBoardPosts,
  listCurrentMonthBoardSummaries,
  normalizeBattleDateIso,
  normalizeBattleTimeSeconds,
  upsertBoardPost
} from '../services/boardSupabase';

// Session型拡張（TypeScriptエラー回避）
declare module 'express-session' {
  interface SessionData {
    editingArticle?: any;
  }
}

const router = Router();

type ParsedArticle = {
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

type BoardDetailUbRow = {
  time: string;
  ubText: string;
  ubImagePath: string | null;
  activeIcons: number[];
  autoActive: boolean;
  comment: string;
  isAddedRow: boolean;
  timing: boolean;
};

type BoardDiffTimelineEntry = {
  time: string;
  character: string;
  imagePath: string | null;
  key: string;
};

type BoardDiffCell = {
  time: string;
  character: string;
  imagePath: string | null;
};

type BoardDiffRow = {
  time: string;
  source: BoardDiffCell | null;
  target: BoardDiffCell | null;
};

type BoardDiffCandidate = {
  id: string;
  title: string;
  damageText: string;
};

type BoardDiffComparison = {
  kind: 'timelog' | 'article';
  targetTitle: string;
  targetDamageText: string;
  targetPartyMembers: BoardDetailPartyMember[];
  rows: BoardDiffRow[];
  hasDiff: boolean;
  isSameBoss: boolean;
  isSameParty: boolean;
};

type TimelineUbEvent = {
  time: string;
  character: string;
};

type TimelineInfo = {
  uniqueId: string;
  yearmonth: string;
  bossname: string;
  mode: string;
  damage: number;
  battleTime: string;
  battleDate: string;
  authorid?: string;
  authorname?: string;
  authorName?: string;
  party: TimelinePartyMember[];
  ubTimeline: TimelineUbEvent[];
};

function isTimelineUbEvent(value: unknown): value is TimelineUbEvent {
  if (!value || typeof value !== 'object') {
    return false;
  }

  const event = value as TimelineUbEvent;
  return typeof event.time === 'string' && typeof event.character === 'string';
}

function isTimelineInfo(value: unknown): value is TimelineInfo {
  if (!value || typeof value !== 'object') {
    return false;
  }

  const article = value as TimelineInfo;
  return typeof article.uniqueId === 'string'
    && /^\d{6}$/.test(article.yearmonth)
    && typeof article.bossname === 'string'
    && typeof article.mode === 'string'
    && Number.isInteger(article.damage)
    && /^\d{2}:\d{2}$/.test(article.battleTime)
    && /^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}$/.test(article.battleDate)
    && (typeof (article as { authorid?: unknown }).authorid === 'undefined' || typeof (article as { authorid?: unknown }).authorid === 'string')
    && (typeof (article as { authorname?: unknown }).authorname === 'undefined' || typeof (article as { authorname?: unknown }).authorname === 'string')
    && (typeof article.authorName === 'undefined' || typeof article.authorName === 'string')
    && Array.isArray(article.party) && article.party.every(isTimelinePartyMember)
    && Array.isArray(article.ubTimeline) && article.ubTimeline.every(isTimelineUbEvent);
}

function resolveArticleAuthorId(article: any): string {
  if (!article || typeof article !== 'object') {
    return '';
  }

  const candidateValues = [article.author_id, article.authorid, article.authorId, article.googleUserId];
  const resolved = candidateValues.find((value) => typeof value === 'string' && value.trim().length > 0);
  return typeof resolved === 'string' ? resolved.trim() : '';
}

function resolveArticleAuthorName(article: any): string {
  if (!article || typeof article !== 'object') {
    return '';
  }

  const candidateValues = [article.author_name, article.authorname, article.authorName, article.displayName, article.userName];
  const resolved = candidateValues.find((value) => typeof value === 'string' && value.trim().length > 0);
  return typeof resolved === 'string' ? resolved.trim() : '';
}

function ensureArticleEditableByUser(article: any, req: any, res: any): boolean {
  const userSession = req.session.user as any;
  if (!userSession) {
    res.status(403).send('Googleでログイン後に編集可能になります');
    return false;
  }

  if (!canEditArticle(article, userSession)) {
    res.status(403).send('投稿者のみ編集可能です');
    return false;
  }

  return true;
}

function normalizeCharacterLookupKey(name: string): string {
  return (name || '')
    .toLowerCase()
    .replace(/[\s　・･]/g, '')
    .trim();
}

function resolveCharacterImagePath(name: string): string | null {
  return resolveCharacterImageUrl(name);
}

export async function countCurrentMonthBoardCharacterNames(): Promise<Map<string, number>> {
  const rows = await listCurrentMonthBoardPosts();
  const counts = new Map<string, number>();
  rows.forEach((row) => {
    const article = boardRowToArticle(row);
    const names = new Set(
      resolveBoardDetailPartyMembers(article.party)
        .map((member) => member.name)
        .filter((name) => name.length > 0)
    );
    names.forEach((name) => counts.set(name, (counts.get(name) || 0) + 1));
  });
  return counts;
}

function resolveBoardDetailUbRows(article: any): BoardDetailUbRow[] {
  const rows: BoardDetailUbRow[] = [];

  if (Array.isArray(article?.ubTimeline)) {
    for (const ub of article.ubTimeline) {
      if (!ub || typeof ub !== 'object') {
        continue;
      }

      const event = ub as {
        time?: unknown;
        character?: unknown;
        activeIcons?: unknown;
        autoActive?: unknown;
        comment?: unknown;
        isAddedRow?: unknown;
        timing?: unknown;
      };
      const time = typeof event.time === 'string' ? event.time : '';
      const ubText = typeof event.character === 'string' ? event.character.trim() : '';
      if (!time && !ubText) {
        continue;
      }

      const ubImagePath = ubText ? resolveCharacterImagePath(ubText) : null;
      const activeIcons = Array.isArray(event.activeIcons)
        ? event.activeIcons.filter((value): value is number => Number.isInteger(value) && value >= 0 && value <= 4)
        : [];
      const autoActive = typeof event.autoActive === 'boolean' ? event.autoActive : false;
      const comment = typeof event.comment === 'string' ? event.comment : '';
      const isAddedRow = typeof event.isAddedRow === 'boolean' ? event.isAddedRow : false;
      const timing = typeof event.timing === 'boolean' ? event.timing : false;
      rows.push({
        time,
        ubText,
        ubImagePath,
        activeIcons,
        autoActive,
        comment,
        isAddedRow,
        timing
      });
    }

    return rows;
  }

  if (Array.isArray(article?.ubTimes)) {
    for (const line of article.ubTimes) {
      if (typeof line !== 'string') {
        continue;
      }

      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }

      const match = trimmed.match(/^([0-9]{1,2}:[0-9]{2})\s+(.+)$/);
      const time = match ? match[1] : '';
      const ubText = match ? match[2].trim() : trimmed;
      const ubImagePath = ubText ? resolveCharacterImagePath(ubText) : null;
      rows.push({
        time,
        ubText,
        ubImagePath,
        activeIcons: [],
        autoActive: false,
        comment: '',
        isAddedRow: false,
        timing: false
      });
    }
  }

  return rows;
}

function buildPartySignature(party: unknown): string {
  return resolveBoardDetailPartyMembers(party)
    .map((member) => normalizeCharacterLookupKey(member.name))
    .join('|');
}

function resolveArticleDisplayTitle(article: any): string {
  if (typeof article?.postTitle === 'string' && article.postTitle.trim().length > 0) {
    return article.postTitle.trim();
  }
  if (typeof article?.mode === 'string' && article.mode.trim().length > 0) {
    return article.mode.trim();
  }
  return '無題';
}

function resolveArticleDamageText(article: any): string {
  const damage = article?.damage;
  if (typeof damage === 'number' && Number.isFinite(damage)) {
    return damage.toLocaleString('ja-JP');
  }
  if (typeof damage === 'string') {
    return damage;
  }
  return '';
}

function evaluateBoardDiffMeta(sourceArticle: any, targetArticle: any, rows: BoardDiffRow[]): {
  hasDiff: boolean;
  isSameBoss: boolean;
  isSameParty: boolean;
} {
  const sourceBoss = normalizeBossNameForCompare(sourceArticle?.bossname);
  const targetBoss = normalizeBossNameForCompare(targetArticle?.bossname);
  const sourceParty = buildPartySignature(sourceArticle?.party);
  const targetParty = buildPartySignature(targetArticle?.party);

  return {
    hasDiff: rows.some((row) => !row.source || !row.target),
    isSameBoss: sourceBoss.length > 0 && sourceBoss === targetBoss,
    isSameParty: sourceParty.length > 0 && sourceParty === targetParty
  };
}

function resolveBoardDiffTimelineEntries(ubRows: BoardDetailUbRow[]): BoardDiffTimelineEntry[] {
  return ubRows
    .map((row) => {
      const time = typeof row.time === 'string' ? row.time.trim() : '';
      const character = typeof row.ubText === 'string' ? row.ubText.trim() : '';
      if (!time && !character) {
        return null;
      }

      const key = `${time}@@${normalizeCharacterLookupKey(character)}`;
      return {
        time,
        character,
        imagePath: row.ubImagePath,
        key
      };
    })
    .filter((entry): entry is BoardDiffTimelineEntry => !!entry);
}

function toBoardDiffCell(entry: BoardDiffTimelineEntry): BoardDiffCell {
  return {
    time: entry.time,
    character: entry.character,
    imagePath: entry.imagePath
  };
}

function parseTimelineTimeToSeconds(time: string): number | null {
  const match = time.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) {
    return null;
  }

  return (Number(match[1]) * 60) + Number(match[2]);
}

function appendMergedUnmatchedRows(
  rows: BoardDiffRow[],
  sourceEntries: BoardDiffTimelineEntry[],
  sourceStart: number,
  sourceEnd: number,
  targetEntries: BoardDiffTimelineEntry[],
  targetStart: number,
  targetEnd: number
): void {
  let sourceIndex = sourceStart;
  let targetIndex = targetStart;

  while (sourceIndex < sourceEnd || targetIndex < targetEnd) {
    if (sourceIndex >= sourceEnd) {
      const targetEntry = targetEntries[targetIndex];
      rows.push({
        time: targetEntry.time,
        source: null,
        target: toBoardDiffCell(targetEntry)
      });
      targetIndex += 1;
      continue;
    }

    if (targetIndex >= targetEnd) {
      const sourceEntry = sourceEntries[sourceIndex];
      rows.push({
        time: sourceEntry.time,
        source: toBoardDiffCell(sourceEntry),
        target: null
      });
      sourceIndex += 1;
      continue;
    }

    const sourceEntry = sourceEntries[sourceIndex];
    const targetEntry = targetEntries[targetIndex];
    const sourceSeconds = parseTimelineTimeToSeconds(sourceEntry.time);
    const targetSeconds = parseTimelineTimeToSeconds(targetEntry.time);

    if (sourceSeconds !== null && targetSeconds !== null) {
      // TLは残り時間の降順（大きい秒数が先頭）を維持する
      if (sourceSeconds >= targetSeconds) {
        rows.push({
          time: sourceEntry.time,
          source: toBoardDiffCell(sourceEntry),
          target: null
        });
        sourceIndex += 1;
      } else {
        rows.push({
          time: targetEntry.time,
          source: null,
          target: toBoardDiffCell(targetEntry)
        });
        targetIndex += 1;
      }
      continue;
    }

    rows.push({
      time: sourceEntry.time,
      source: toBoardDiffCell(sourceEntry),
      target: null
    });
    sourceIndex += 1;
  }
}

function buildBoardDiffMatchPairs(
  sourceEntries: BoardDiffTimelineEntry[],
  targetEntries: BoardDiffTimelineEntry[]
): Array<{ sourceIndex: number; targetIndex: number }> {
  const sourceLength = sourceEntries.length;
  const targetLength = targetEntries.length;
  const dp: number[][] = Array.from({ length: sourceLength + 1 }, () => Array(targetLength + 1).fill(0));

  for (let sourceIndex = sourceLength - 1; sourceIndex >= 0; sourceIndex -= 1) {
    for (let targetIndex = targetLength - 1; targetIndex >= 0; targetIndex -= 1) {
      if (sourceEntries[sourceIndex].key === targetEntries[targetIndex].key) {
        dp[sourceIndex][targetIndex] = dp[sourceIndex + 1][targetIndex + 1] + 1;
      } else {
        dp[sourceIndex][targetIndex] = Math.max(dp[sourceIndex + 1][targetIndex], dp[sourceIndex][targetIndex + 1]);
      }
    }
  }

  const pairs: Array<{ sourceIndex: number; targetIndex: number }> = [];
  let sourceIndex = 0;
  let targetIndex = 0;

  while (sourceIndex < sourceLength && targetIndex < targetLength) {
    if (sourceEntries[sourceIndex].key === targetEntries[targetIndex].key) {
      pairs.push({ sourceIndex, targetIndex });
      sourceIndex += 1;
      targetIndex += 1;
      continue;
    }

    if (dp[sourceIndex + 1][targetIndex] >= dp[sourceIndex][targetIndex + 1]) {
      sourceIndex += 1;
    } else {
      targetIndex += 1;
    }
  }

  return pairs;
}

function buildBoardDiffRows(sourceUbRows: BoardDetailUbRow[], targetUbRows: BoardDetailUbRow[]): BoardDiffRow[] {
  const sourceEntries = resolveBoardDiffTimelineEntries(sourceUbRows);
  const targetEntries = resolveBoardDiffTimelineEntries(targetUbRows);
  const matchPairs = buildBoardDiffMatchPairs(sourceEntries, targetEntries);

  const rows: BoardDiffRow[] = [];
  let sourceIndex = 0;
  let targetIndex = 0;

  matchPairs.forEach((pair) => {
    appendMergedUnmatchedRows(rows, sourceEntries, sourceIndex, pair.sourceIndex, targetEntries, targetIndex, pair.targetIndex);

    const sourceEntry = sourceEntries[pair.sourceIndex];
    const targetEntry = targetEntries[pair.targetIndex];
    rows.push({
      time: sourceEntry.time || targetEntry.time,
      source: toBoardDiffCell(sourceEntry),
      target: toBoardDiffCell(targetEntry)
    });

    sourceIndex = pair.sourceIndex + 1;
    targetIndex = pair.targetIndex + 1;
  });

  appendMergedUnmatchedRows(rows, sourceEntries, sourceIndex, sourceEntries.length, targetEntries, targetIndex, targetEntries.length);

  return rows;
}

async function resolveBoardDiffCandidates(currentArticle: any, currentLegacyId: string, currentGoogleUserId: string): Promise<BoardDiffCandidate[]> {
  if (!currentGoogleUserId) {
    return [];
  }

  const targetBoss = normalizeBossNameForCompare(currentArticle?.bossname);
  const targetParty = buildPartySignature(currentArticle?.party);
  const rows = await listCurrentMonthBoardPosts();

  return rows.flatMap((row) => {
    const legacyId = String(row.legacy_id || row.id || '');
    if (!legacyId || legacyId === currentLegacyId || row.post_kind === 'party') {
      return [];
    }

    const article = boardRowToArticle(row);
    if (resolveArticleAuthorId(article) !== currentGoogleUserId) {
      return [];
    }

    if (normalizeBossNameForCompare(article?.bossname) !== targetBoss) {
      return [];
    }

    if (buildPartySignature(article?.party) !== targetParty) {
      return [];
    }

    return [{
      id: legacyId,
      title: resolveArticleDisplayTitle(article),
      damageText: resolveArticleDamageText(article)
    }];
  });
}

function parseTimelog(text: string): ParsedArticle {
  const lines = text.split(/\r?\n/);
  const result: ParsedArticle = {
    bossname: '', mode: '', damage: '', battleTime: '', battleDate: '', party: [], ubTimes: []
  };
  let section = '';
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('クランモード')) {
      result.mode = line;
      const modeBody = line.replace(/^クランモード\s*/, '').trim();
      const modeParts = modeBody.split(/[\s\u3000]+/).filter(Boolean);
      if (modeParts.length >= 3) {
        result.bossname = modeParts.slice(2).join(' ').trim();
      } else {
        const stageIndex = modeParts.findIndex((part) => part.endsWith('段階目'));
        if (stageIndex >= 0 && stageIndex < modeParts.length - 1) {
          result.bossname = modeParts.slice(stageIndex + 1).join(' ').trim();
        } else {
          const bossMatch = modeBody.match(/^(?:[^\s\u3000]+段階目[\s\u3000]+)?(.+)$/);
          result.bossname = bossMatch ? bossMatch[1].trim() : modeBody;
        }
      }
    }
    else if (line.match(/\d+ダメージ/)) result.damage = line;
    else if (line.startsWith('バトル時間')) result.battleTime = line.replace('バトル時間', '').trim();
    else if (line.startsWith('バトル日時')) result.battleDate = line.replace('バトル日時', '').trim();
    else if (line.startsWith('◆パーティ編成')) section = 'party';
    else if (line.startsWith('◆ユニオンバースト発動時間')) section = 'ub';
    else if (line.startsWith('----')) section = '';
    else if (section === 'party') result.party.push(line);
    else if (section === 'ub') result.ubTimes.push(line);
  }
  return result;
}

function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) {
    return false;
  }
  const normalized = address.trim().toLowerCase();
  return normalized === '127.0.0.1'
    || normalized === '::1'
    || normalized === '::ffff:127.0.0.1'
    || normalized.startsWith('127.');
}

function isLocalDevRequest(req: any): boolean {
  const hostname = String(req.hostname || '').toLowerCase();
  const isLocalHost = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
  if (!isLocalHost) {
    return false;
  }

  const remoteAddress = req.socket?.remoteAddress || req.ip;
  return isLoopbackAddress(remoteAddress);
}

function getAuthViewData(req: any) {
  const userSession = req.session.user as any;
  const discordServer = typeof userSession?.discordServer === 'string' ? userSession.discordServer.trim() : '';
  const hasDiscordServer = discordServer.length > 0;
  return {
    isLoggedIn: !!userSession,
    userName: userSession?.displayName || '',
    isAdmin: userSession?.role === 'admin',
    hasDiscordServer,
    canSelectClanVisibility: hasDiscordServer,
    isDevLogin: Boolean(userSession?.isDevLogin),
    googleUserId: typeof userSession?.googleUserId === 'string' ? userSession.googleUserId : '',
    discordServer,
    devLoginAvailable: isLocalDevRequest(req)
  };
}

function normalizeArticleVisibility(article: any, canSelectClanVisibility: boolean): void {
  if (!article || typeof article !== 'object') {
    return;
  }

  const rawVisibility = typeof article.visibility === 'string' ? article.visibility.toLowerCase().trim() : '';
  const normalizedVisibility = rawVisibility === 'all' || rawVisibility === 'clan' || rawVisibility === 'self'
    ? rawVisibility
    : 'self';
  article.visibility = (normalizedVisibility === 'clan' && !canSelectClanVisibility) ? 'self' : normalizedVisibility;
}

function applyAuthorDiscordServer(article: any, sessionDiscordServer: string): void {
  if (!article || typeof article !== 'object') {
    return;
  }

  const normalizedDiscordServer = sessionDiscordServer.trim();
  const currentSetting = article.setting && typeof article.setting === 'object' && !Array.isArray(article.setting)
    ? article.setting as Record<string, unknown>
    : {};

  article.setting = {
    ...currentSetting,
    discord_server: normalizedDiscordServer
  };

  article.authorclanid = normalizedDiscordServer;
}

// 記事一覧
router.get('/', async (req, res) => {
  try {
    const auth = getAuthViewData(req);
    const userSession = req.session.user as any;
    const rows = await listCurrentMonthBoardSummaries();
    const visibilityLabelByValue: Record<string, string> = {
      all: '全体',
      clan: 'クラン',
      self: '自分'
    };
    const modeLabelByValue: Record<string, string> = {
      full: 'フル',
      agro: '持ち越し',
      rank2: '2段階目',
      rank3: '3段階目'
    };

    const articles = rows.flatMap((row) => {
      const article = {
        author_id: row.author_id,
        authorid: row.author_id,
        author_name: row.raw_author_name,
        authorname: row.raw_authorname ?? row.author_name,
        authorName: row.raw_author_name_camel ?? row.author_name,
        displayName: row.raw_display_name,
        userName: row.raw_user_name,
        authorclanid: row.raw_authorclanid,
        setting: { discord_server: row.raw_discord_server },
        visibility: row.raw_visibility ?? row.visibility,
        mode: row.mode,
        postTitle: row.raw_title ?? row.post_title,
        party: Array.isArray(row.raw_party) ? row.raw_party : row.party
      };
      const visibilityRaw = String(article.visibility || '').toLowerCase().trim();
      const modeRaw = String(article.mode || '').toLowerCase().trim();
      const isVisibleToCurrentUser = canViewArticle(article, userSession);
      if (!isVisibleToCurrentUser) {
        return [];
      }

      const partyMembers = resolveBoardDetailPartyMembers(article.party).slice().reverse();
      return [{
        id: String(row.legacy_id || row.id),
        title: typeof article.postTitle === 'string' && article.postTitle.trim().length > 0
          ? article.postTitle.trim()
          : (typeof article.mode === 'string' && article.mode.trim().length > 0 ? article.mode.trim() : '無題'),
        authorName: resolveArticleAuthorName(article) || '未設定',
        operationCount: row.operation_count,
        redOperationCount: row.red_operation_count,
        modeLabel: row.post_kind === 'party' ? '編成のみ' : modeLabelByValue[modeRaw] || (typeof article.mode === 'string' ? article.mode : '-'),
        visibilityLabel: visibilityLabelByValue[visibilityRaw] || visibilityRaw || '-',
        partyMembers: partyMembers.slice(0, 5).map((member) => ({
          name: member.name,
          imagePath: member.imagePath
        }))
      }];
    });

    res.render('board', {
      pageTitle: '掲示板',
      currentPage: 'board',
      ...auth,
      articles
    });
  } catch (error) {
    console.error('Failed to load board list from Supabase:', error);
    res.status(503).send('掲示板の読み込みに失敗しました');
  }
});

// 新規投稿画面（競合回避のため /:id より前に記述）
router.get('/post', (req, res) => {
  const auth = getAuthViewData(req);
  res.render('board-post', {
    pageTitle: '新規投稿 - 掲示板',
    currentPage: 'board',
    ...auth
  });
});

function partyFormValues(body: Record<string, unknown> | undefined) {
  const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';
  return {
    yearmonth: text(body?.yearmonth),
    title: text(body?.title),
    damage: text(body?.damage),
    mode: text(body?.mode),
    visibility: text(body?.visibility) || 'self',
    comment: text(body?.comment)
  };
}

function renderPartyForm(
  req: Request, res: Response, values: ReturnType<typeof partyFormValues>, id: string, party: string[], error = ''
) {
  return res.render('board-party-post', {
    ...getAuthViewData(req),
    pageTitle: '編成記事を編集',
    currentPage: 'board', values, party, id, error
  });
}

router.post('/:id/edit-party', async (req, res) => {
  const user = req.session.user;
  if (!user?.googleUserId) return res.status(403).send('Googleでログイン後に保存できます');
  const values = partyFormValues(req.body);
  const id = req.params.id;
  try {
    const existing = await getCurrentMonthBoardPostByLegacyId(id);
    if (!existing || existing.post_kind !== 'party') return res.status(404).send('編成記事がありません');
    const original = boardRowToArticle(existing);
    if (!ensureArticleEditableByUser(original, req, res)) return;

    const damage = parseFormationDamage(values.damage);
    const renderError = (status: number, message: string) => renderPartyForm(
      req, res.status(status), values, id,
      resolveBoardDetailPartyMembers(original.party).map(member => member.name).reverse(), message
    );
    if (values.yearmonth !== existing.yearmonth) {
      return renderError(409, '開催月が変更されました。画面を開き直してください。');
    }
    if (!values.title || damage === null
      || !['full', 'agro', 'rank2', 'rank3'].includes(values.mode)
      || !['all', 'clan', 'self'].includes(values.visibility) || (values.visibility === 'clan' && !user.discordServer?.trim())) {
      return renderError(400, 'タイトル、ダメージ、種別、公開範囲を確認してください。');
    }

    const article = {
      ...original,
      mode: values.mode,
      damage,
      authorid: user.googleUserId,
      authorname: user.displayName,
      authorName: user.displayName,
      postTitle: values.title,
      postComment: values.comment,
      visibility: values.visibility
    };
    applyAuthorDiscordServer(article, user.discordServer || '');
    await upsertBoardPost({
      legacyId: id, yearmonth: existing.yearmonth, postKind: 'party', article,
      battleTimeSeconds: null, battleDateIso: null, authorId: user.googleUserId, authorName: user.displayName
    });
    return res.redirect('/board/' + encodeURIComponent(id));
  } catch (error) {
    console.error('Failed to save board party post:', error);
    return res.status(503).send('編成記事の保存に失敗しました');
  }
});

// 記事差分ページ
router.get('/:id/diff', async (req, res) => {
  try {
    const auth = getAuthViewData(req);
    const sourceRow = await getCurrentMonthBoardPostByLegacyId(req.params.id);
    if (!sourceRow || sourceRow.post_kind === 'party' || !canViewArticle(boardRowToArticle(sourceRow), req.session.user)) {
      return res.status(404).send('記事がありません');
    }

    const sourceArticle = boardRowToArticle(sourceRow);
    const sourcePartyMembers = resolveBoardDetailPartyMembers(sourceArticle.party);
    const userSession = req.session.user as any;
    const currentGoogleUserId = typeof userSession?.googleUserId === 'string' ? userSession.googleUserId : '';
    const myComparableArticles = await resolveBoardDiffCandidates(sourceArticle, String(sourceRow.legacy_id || sourceRow.id), currentGoogleUserId);

    return res.render('board-diff', {
      pageTitle: `差分 - ${resolveArticleDisplayTitle(sourceArticle)} - 掲示板`,
      currentPage: 'board',
      ...auth,
      id: sourceRow.legacy_id || sourceRow.id,
      sourceArticle,
      sourcePartyMembers,
      myComparableArticles,
      compareTimelogText: '',
      compareTimelogError: '',
      comparison: null
    });
  } catch (error) {
    console.error('Failed to load board diff page from Supabase:', error);
    return res.status(503).send('掲示板の読み込みに失敗しました');
  }
});

router.post('/:id/diff/timelog', async (req, res) => {
  try {
    const auth = getAuthViewData(req);
    const sourceRow = await getCurrentMonthBoardPostByLegacyId(req.params.id);
    if (!sourceRow || sourceRow.post_kind === 'party' || !canViewArticle(boardRowToArticle(sourceRow), req.session.user)) {
      return res.status(404).send('記事がありません');
    }

    const sourceArticle = boardRowToArticle(sourceRow);
    const sourcePartyMembers = resolveBoardDetailPartyMembers(sourceArticle.party);
    const sourceUbRows = resolveBoardDetailUbRows(sourceArticle);
    const userSession = req.session.user as any;
    const currentGoogleUserId = typeof userSession?.googleUserId === 'string' ? userSession.googleUserId : '';
    const myComparableArticles = await resolveBoardDiffCandidates(sourceArticle, String(sourceRow.legacy_id || sourceRow.id), currentGoogleUserId);

    const compareTimelogText = typeof req.body.compareTimelog === 'string' ? req.body.compareTimelog : '';
    let compareTimelogError = '';
    let comparison: BoardDiffComparison | null = null;

    if (!compareTimelogText.trim()) {
      compareTimelogError = '比較するタイムラインを入力してください';
    } else {
      const parsed = parseTimelog(compareTimelogText);
      const targetUbRows = resolveBoardDetailUbRows(parsed);
      if (targetUbRows.length === 0) {
        compareTimelogError = '比較できるタイムライン行が見つかりませんでした';
      } else {
        const rows = buildBoardDiffRows(sourceUbRows, targetUbRows);
        const meta = evaluateBoardDiffMeta(sourceArticle, parsed, rows);
        comparison = {
          kind: 'timelog',
          targetTitle: '入力タイムライン',
          targetDamageText: parsed.damage || '',
          targetPartyMembers: resolveBoardDetailPartyMembers(parsed.party),
          rows,
          hasDiff: meta.hasDiff,
          isSameBoss: meta.isSameBoss,
          isSameParty: meta.isSameParty
        };
      }
    }

    return res.render('board-diff', {
      pageTitle: `差分 - ${resolveArticleDisplayTitle(sourceArticle)} - 掲示板`,
      currentPage: 'board',
      ...auth,
      id: sourceRow.legacy_id || sourceRow.id,
      sourceArticle,
      sourcePartyMembers,
      myComparableArticles,
      compareTimelogText,
      compareTimelogError,
      comparison
    });
  } catch (error) {
    console.error('Failed to compare board timelog:', error);
    return res.status(503).send('比較処理に失敗しました');
  }
});

router.post('/:id/diff/article/:targetId', async (req, res) => {
  try {
    const auth = getAuthViewData(req);
    const sourceRow = await getCurrentMonthBoardPostByLegacyId(req.params.id);
    if (!sourceRow || sourceRow.post_kind === 'party' || !canViewArticle(boardRowToArticle(sourceRow), req.session.user)) {
      return res.status(404).send('記事がありません');
    }

    const sourceArticle = boardRowToArticle(sourceRow);
    const sourcePartyMembers = resolveBoardDetailPartyMembers(sourceArticle.party);
    const sourceUbRows = resolveBoardDetailUbRows(sourceArticle);
    const userSession = req.session.user as any;
    const currentGoogleUserId = typeof userSession?.googleUserId === 'string' ? userSession.googleUserId : '';
    const myComparableArticles = await resolveBoardDiffCandidates(sourceArticle, String(sourceRow.legacy_id || sourceRow.id), currentGoogleUserId);
    const targetId = String(req.params.targetId || '');
    const selectableTargetIds = new Set(myComparableArticles.map((item) => item.id));

    if (!selectableTargetIds.has(targetId)) {
      return res.status(403).send('この比較先は選択できません');
    }

    const targetRow = await getCurrentMonthBoardPostByLegacyId(targetId);
    if (!targetRow || targetRow.post_kind === 'party' || !canViewArticle(boardRowToArticle(targetRow), req.session.user)) {
      return res.status(404).send('比較先の記事がありません');
    }

    const targetArticle = boardRowToArticle(targetRow);
    const targetPartyMembers = resolveBoardDetailPartyMembers(targetArticle.party);
    const targetUbRows = resolveBoardDetailUbRows(targetArticle);
    const rows = buildBoardDiffRows(sourceUbRows, targetUbRows);
    const meta = evaluateBoardDiffMeta(sourceArticle, targetArticle, rows);
    const comparison: BoardDiffComparison = {
      kind: 'article',
      targetTitle: resolveArticleDisplayTitle(targetArticle),
      targetDamageText: resolveArticleDamageText(targetArticle),
      targetPartyMembers,
      rows,
      hasDiff: meta.hasDiff,
      isSameBoss: meta.isSameBoss,
      isSameParty: meta.isSameParty
    };

    return res.render('board-diff', {
      pageTitle: `差分 - ${resolveArticleDisplayTitle(sourceArticle)} - 掲示板`,
      currentPage: 'board',
      ...auth,
      id: sourceRow.legacy_id || sourceRow.id,
      sourceArticle,
      sourcePartyMembers,
      myComparableArticles,
      compareTimelogText: '',
      compareTimelogError: '',
      comparison
    });
  } catch (error) {
    console.error('Failed to compare board article:', error);
    return res.status(503).send('比較処理に失敗しました');
  }
});

// 個別記事
router.get('/:id', async (req, res) => {
  try {
    const auth = getAuthViewData(req);
    const row = await getCurrentMonthBoardPostByLegacyId(req.params.id);
    if (!row || !canViewArticle(boardRowToArticle(row), req.session.user)) {
      return res.status(404).send('記事がありません');
    }

    const data = boardRowToArticle(row);
    const partyMembers = resolveBoardDetailPartyMembers(data.party);
    const ubRows = resolveBoardDetailUbRows(data);
    const currentUserSession = req.session.user as any;
    const canEdit = canEditArticle(data, currentUserSession);
    const showOwnerOnlyMessage = !!currentUserSession && !canEdit;
    let canAddFormation = false;
    let formationAvailabilityError = '';
    if (auth.googleUserId && row.legacy_id && row.mode === 'full'
      && isFiveCharacterParty(partyMembers.map(member => member.name)) && parseFormationDamage(row.damage) !== null) {
      try {
        const battle = await getBoardBattleSettings();
        canAddFormation = row.yearmonth === battle.yearmonth && resolveFormationBossIndex(row.bossname, battle.bossname) !== null;
      } catch (error) {
        console.error('Failed to check whether the article can be added to formations:', error);
        formationAvailabilityError = '編成に追加できるか確認できませんでした。再読み込みしてください。';
      }
    }
    res.render('board-detail', {
      pageTitle: `${resolveArticleDisplayTitle(data)} - 掲示板`,
      currentPage: 'board',
      ...auth,
      article: data,
      partyMembers,
      ubRows,
      id: row.legacy_id || row.id,
      canEdit,
      canAddFormation,
      formationAvailabilityError,
      showOwnerOnlyMessage
    });
  } catch (error) {
    console.error('Failed to load board detail from Supabase:', error);
    res.status(503).send('掲示板の読み込みに失敗しました');
  }
});

// 投稿処理（timelogテキスト→編集画面）
router.post('/edit', (req, res) => {
  const auth = getAuthViewData(req);
  const timelineInfoRaw = req.body.timelineInfo;
  if (typeof timelineInfoRaw === 'string' && timelineInfoRaw.trim().length > 0) {
    try {
      const parsedTimelineInfo = JSON.parse(timelineInfoRaw);
      if (!isTimelineInfo(parsedTimelineInfo)) {
        return res.status(400).send('timelineInfo の形式が不正です');
      }

      req.session.editingArticle = parsedTimelineInfo;
      const partyMembers = resolveBoardDetailPartyMembers(parsedTimelineInfo.party);
      const ubRows = resolveBoardDetailUbRows(parsedTimelineInfo);
      return res.render('board-edit', {
        pageTitle: '新規投稿 - 掲示板',
        currentPage: 'board',
        ...auth,
        article: parsedTimelineInfo,
        partyMembers,
        ubRows,
        timelog: req.body.timelog || '',
        isNew: true
      });
    } catch {
      return res.status(400).send('timelineInfo の読み込みに失敗しました');
    }
  }

  const rawText = typeof req.body.timelog === 'string' ? req.body.timelog : '';
  const parsed = parseTimelog(rawText);
  req.session.editingArticle = parsed;
  const partyMembers = resolveBoardDetailPartyMembers(parsed.party);
  const ubRows = resolveBoardDetailUbRows(parsed);
  return res.render('board-edit', {
    pageTitle: '新規投稿 - 掲示板',
    currentPage: 'board',
    ...auth,
    article: parsed,
    partyMembers,
    ubRows,
    timelog: rawText,
    isNew: true
  });
});

// 編集画面（既存記事）
router.get('/:id/edit', async (req, res) => {
  try {
    const auth = getAuthViewData(req);
    const row = await getCurrentMonthBoardPostByLegacyId(req.params.id);
    if (!row) {
      return res.status(404).send('記事がありません');
    }

    const data = boardRowToArticle(row);
    if (!ensureArticleEditableByUser(data, req, res)) {
      return;
    }
    if (row.post_kind === 'party') {
      return renderPartyForm(req, res, {
        yearmonth: row.yearmonth, title: resolveArticleDisplayTitle(data),
        damage: String(row.damage), mode: row.mode, visibility: String(data.visibility),
        comment: typeof data.postComment === 'string' ? data.postComment : ''
      }, row.legacy_id || row.id, resolveBoardDetailPartyMembers(data.party).map(member => member.name).reverse());
    }
    const partyMembers = resolveBoardDetailPartyMembers(data.party);
    const ubRows = resolveBoardDetailUbRows(data);
    res.render('board-edit', {
      pageTitle: `編集 - ${resolveArticleDisplayTitle(data)} - 掲示板`,
      currentPage: 'board',
      ...auth,
      article: data,
      partyMembers,
      ubRows,
      id: row.legacy_id || row.id,
      isNew: false
    });
  } catch (error) {
    console.error('Failed to load board edit page from Supabase:', error);
    res.status(503).send('掲示板の読み込みに失敗しました');
  }
});

// 記事削除
router.post('/:id/delete', async (req, res) => {
  try {
    const row = await getCurrentMonthBoardPostByLegacyId(req.params.id);
    if (!row) {
      return res.status(404).send('記事がありません');
    }

    const data = boardRowToArticle(row);
    if (!ensureArticleEditableByUser(data, req, res)) {
      return;
    }

    await deleteBoardPostByLegacyId(req.params.id);
    return res.redirect('/board');
  } catch (error) {
    console.error('Failed to delete board post from Supabase:', error);
    res.status(503).send('掲示板の削除に失敗しました');
  }
});

// 編集保存（新規・既存）
router.post('/save', async (req, res) => {
  try {
    const nowId = new Date().toISOString().replace(/[-:T.]/g, '').slice(0, 14);
    const timelineInfoRaw = req.body.timelineInfo;
    const userSession = req.session.user as any;
    if (!userSession?.googleUserId?.trim()) {
      return res.status(403).send('Googleでログイン後に編集可能になります');
    }

    const sessionGoogleUserId = typeof userSession?.googleUserId === 'string' ? userSession.googleUserId : '';
    const sessionAuthorName = typeof userSession?.displayName === 'string' ? userSession.displayName : '';
    const sessionDiscordServer = typeof userSession?.discordServer === 'string' ? userSession.discordServer.trim() : '';
    const canSelectClanVisibility = sessionDiscordServer.length > 0;
    const yearmonth = await getCurrentClanBattleYearMonth();

    let legacyId = String(req.body.id || nowId);
    let article: ParsedArticle | TimelineInfo;
    let existingRow: BoardSupabaseRow | null;

    if (typeof timelineInfoRaw === 'string' && timelineInfoRaw.trim().length > 0) {
      const parsedTimelineInfo = JSON.parse(timelineInfoRaw);
      if (!isTimelineInfo(parsedTimelineInfo)) {
        return res.status(400).send('timelineInfo の形式が不正です');
      }

      legacyId = parsedTimelineInfo.uniqueId || legacyId;
      existingRow = await getAnyBoardPostByLegacyId(legacyId);
      if (existingRow) {
        const existingArticle = boardRowToArticle(existingRow);
        if (!canEditArticle(existingArticle, userSession)) {
          return res.status(403).send('投稿者のみ編集可能です');
        }
      }

      article = {
        ...parsedTimelineInfo,
        authorid: typeof parsedTimelineInfo.authorid === 'string' && parsedTimelineInfo.authorid.trim().length > 0
          ? parsedTimelineInfo.authorid
          : sessionGoogleUserId,
        authorname: resolveArticleAuthorName(parsedTimelineInfo) || sessionAuthorName,
        authorName: typeof parsedTimelineInfo.authorName === 'string' && parsedTimelineInfo.authorName.trim().length > 0
          ? parsedTimelineInfo.authorName
          : sessionAuthorName,
        uniqueId: legacyId,
        yearmonth
      };
      normalizeArticleVisibility(article, canSelectClanVisibility);
      applyAuthorDiscordServer(article, sessionDiscordServer);
    } else {
      article = {
        bossname: req.body.bossname || '',
        mode: req.body.mode || '',
        damage: req.body.damage || '',
        battleTime: req.body.battleTime || '',
        battleDate: req.body.battleDate || '',
        authorid: sessionGoogleUserId,
        authorname: sessionAuthorName,
        authorName: sessionAuthorName,
        party: [],
        ubTimes: []
      };

      if (typeof req.body.party === 'string') {
        article.party = req.body.party.split(/\r?\n/).map((s: string) => s.trim()).filter((s: string) => s.length > 0);
      }
      if (typeof req.body.ubTimes === 'string') {
        article.ubTimes = req.body.ubTimes.split(/\r?\n/).map((s: string) => s.trim()).filter((s: string) => s.length > 0);
      }
      normalizeArticleVisibility(article, canSelectClanVisibility);
      applyAuthorDiscordServer(article, sessionDiscordServer);
      if ((!article.mode && !article.damage) && typeof req.body.timelog === 'string') {
        const parsed = parseTimelog(req.body.timelog);
        article.bossname = parsed.bossname;
        article.mode = parsed.mode;
        article.damage = parsed.damage;
        article.battleTime = parsed.battleTime;
        article.battleDate = parsed.battleDate;
        article.party = parsed.party;
        article.ubTimes = parsed.ubTimes;
      }

      existingRow = await getAnyBoardPostByLegacyId(legacyId);
      if (existingRow) {
        const existingArticle = boardRowToArticle(existingRow);
        if (!canEditArticle(existingArticle, userSession)) {
          return res.status(403).send('投稿者のみ編集可能です');
        }
      }
    }

    if (existingRow?.post_kind === 'party') {
      return res.status(409).send('編成記事は編成記事の編集画面から保存してください');
    }
    const savedRow = await upsertBoardPost({
      legacyId,
      yearmonth,
      article: existingRow ? { ...article, party: boardRowToArticle(existingRow).party } : article,
      battleTimeSeconds: normalizeBattleTimeSeconds((article as ParsedArticle).battleTime),
      battleDateIso: normalizeBattleDateIso((article as ParsedArticle).battleDate),
      authorId: sessionGoogleUserId,
      authorName: sessionAuthorName
    });

    return res.redirect('/board/' + (savedRow.legacy_id || legacyId));
  } catch (error) {
    console.error('Failed to save board post to Supabase:', error);
    return res.status(503).send('掲示板の保存に失敗しました');
  }
});

export default router;
