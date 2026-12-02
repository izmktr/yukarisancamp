import { getBoardBattleSettings, listBoardSourceAccessForMonth } from './boardSupabase';
import { ClanFormationRow, FormationStoreConfig, listClanFormations } from './clanFormationSupabase';
import { resolveCharacterImageUrl } from './characterSupabase';
import { canViewArticle } from '../utils/boardAccess';

type Member = { memberid: string; name: string; role: 'member' | 'officer' | 'leader' };

export type FormationClanContext = {
  config: FormationStoreConfig;
  clanid: string;
  clanName: string;
  viewer: { googleUserId: string; discordServer: string };
  member: Member;
  members: Member[];
  delegateIds: string[];
};

export function canEditClanFormations(context: Pick<FormationClanContext, 'member' | 'delegateIds'>, memberId: string): boolean {
  return context.member.memberid === memberId || context.member.role === 'leader' || context.member.role === 'officer'
    || context.delegateIds.includes(memberId);
}

function renderFormationParty(names: string[]) {
  return names.map(name => ({ name, imageUrl: resolveCharacterImageUrl(name) }));
}

export async function loadClanFormationView(
  config: FormationStoreConfig,
  target: { clanid: string; memberid: string },
  viewer: FormationClanContext['viewer']
) {
  const battle = await getBoardBattleSettings();
  const rows = await listClanFormations(config, { ...target, yearmonth: battle.yearmonth });
  return {
    ...await presentFormationRows(rows, battle.yearmonth, viewer),
    yearmonth: battle.yearmonth,
    bosses: battle.bossname.map((name, i) => ({ index: i + 1, name, imageUrl: resolveCharacterImageUrl(name) }))
  };
}

export async function presentFormationRows(rows: ClanFormationRow[], yearmonth: string, viewer: FormationClanContext['viewer']) {
  const ids = [...new Set(rows.flatMap(row => row.source_board_id ? [row.source_board_id] : []))];
  const visible = new Set<string>();
  let sourceError = '';
  try {
    for (let i = 0; i < ids.length; i += 100) {
      for (const source of await listBoardSourceAccessForMonth(ids.slice(i, i + 100), yearmonth)) {
        if (source.legacy_id && canViewArticle({
          author_id: source.author_id, visibility: source.raw_visibility ?? source.visibility,
          authorclanid: source.raw_authorclanid, setting: { discord_server: source.raw_discord_server }
        }, viewer)) visible.add(source.legacy_id);
      }
    }
  } catch (error) {
    console.error('Failed to check formation source links:', error);
    sourceError = '掲示板のコピー元リンクを確認できませんでした。編成は保存済みです。';
  }

  return {
    sourceError,
    rows: rows.map(row => ({
      id: row.id, bossIndex: row.boss_index, party: renderFormationParty(row.party), damage: row.damage,
      rental: row.rental_character, version: row.updated_at,
      sourceId: row.source_board_id && visible.has(row.source_board_id) ? row.source_board_id : null
    }))
  };
}
