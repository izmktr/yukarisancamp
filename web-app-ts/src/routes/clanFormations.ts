import { Request, Response, Router } from 'express';
import { boardRowToArticle, getBoardBattleSettings, getBoardPostByLegacyIdForMonth } from '../services/boardSupabase';
import {
  FormationScope, FormationStoreConfig, deleteClanFormation, getClanFormation,
  saveClanFormation
} from '../services/clanFormationSupabase';
import {
  FormationClanContext, canEditClanFormations as canEdit, loadClanFormationView,
  presentFormationRows as presentRows
} from '../services/clanFormationView';
import { canViewArticle } from '../utils/boardAccess';
import { isFiveCharacterParty, parseFormationDamage, resolveBoardDetailPartyMembers, resolveFormationBossIndex } from '../utils/boardParty';

export type { FormationClanContext } from '../services/clanFormationView';

class FormationError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function requireTarget(context: FormationClanContext, value: unknown): FormationClanContext['member'] {
  const member = context.members.find(member => member.memberid === value);
  if (!member) throw new FormationError(404, '指定されたメンバーが見つかりません。');
  return member;
}

function failure(error: unknown, res: Response): Response {
  if (error instanceof FormationError) return res.status(error.status).json({ error: error.message });
  console.error('Clan formation request failed:', error);
  return res.status(503).json({ error: '編成登録の処理に失敗しました。再試行してください。' });
}

export function createClanFormationsRouter(
  loadContext: (req: Request) => Promise<FormationClanContext | null>,
  authViewData: (req: Request) => object
): Router {
  const router = Router();
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  router.get('/', async (req, res) => {
    const memberView = req.query.view === '1';
    const renderData = {
      ...authViewData(req), memberView, pageTitle: memberView ? '編成閲覧' : '編成編集',
      currentPage: memberView ? 'clan-data' : 'clan'
    };
    try {
      const context = await loadContext(req);
      if (!context) {
        return res.status(403).render('clan-formations', { ...renderData, data: null, error: '編成登録を見るには、クランに所属するDiscordアカウントを連携してください。' });
      }
      const target = req.query.member === undefined ? context.member : requireTarget(context, req.query.member);
      const result = await loadClanFormationView(context.config, { clanid: context.clanid, memberid: target.memberid }, context.viewer);
      return res.render('clan-formations', {
        ...renderData, error: '', data: {
          ...result, clanName: context.clanName, memberId: target.memberid, memberName: target.name,
          members: context.members.map(member => ({ id: member.memberid, name: member.name })),
          editable: !memberView && canEdit(context, target.memberid)
        }
      });
    } catch (error) {
      if (error instanceof FormationError) {
        return res.status(error.status).render('clan-formations', { ...renderData, data: null, error: error.message });
      }
      console.error('Failed to load clan formations:', error);
      return res.status(503).render('clan-formations', { ...renderData, data: null, error: '編成登録を読み込めませんでした。' });
    }
  });

  async function requireContext(req: Request) {
    if (!req.is('application/json')) throw new FormationError(415, 'JSON形式で送信してください。');
    const context = await loadContext(req);
    if (!context) throw new FormationError(403, '編成を操作するには、設定からクランに所属するDiscordアカウントを連携してください。');
    return context;
  }

  async function requireCurrentBattle(req: Request) {
    const battle = await getBoardBattleSettings();
    if (req.body?.yearmonth !== battle.yearmonth) throw new FormationError(409, '開催月が変更されました。画面を開き直してください。');
    return battle;
  }

  async function requireEdit(req: Request) {
    const context = await requireContext(req);
    const target = requireTarget(context, req.body?.memberId);
    if (!canEdit(context, target.memberid)) throw new FormationError(403, 'このメンバーの編成は編集できません。');
    const battle = await requireCurrentBattle(req);
    const scope: FormationScope = { clanid: context.clanid, memberid: target.memberid, yearmonth: battle.yearmonth };
    const bossIndex: unknown = req.body.bossIndex;
    if (typeof bossIndex !== 'number' || !Number.isInteger(bossIndex) || bossIndex < 1 || bossIndex > 5) {
      throw new FormationError(400, '登録先のボスを確認してください。');
    }
    return { context, scope, bossIndex };
  }

  async function requireCurrent(req: Request, config: FormationStoreConfig, scope: FormationScope, bossIndex: number) {
    const id: unknown = req.body.id;
    if (typeof id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) {
      throw new FormationError(400, '編成IDが不正です。');
    }
    const row = await getClanFormation(config, scope, id);
    if (!row || row.boss_index !== bossIndex) throw new FormationError(404, '指定された編成が見つかりません。');
    if (row.updated_at !== req.body.version) throw new FormationError(409, '編成が更新されています。再読み込みしてください。');
    return row;
  }

  router.post('/add-from-board', async (req, res) => {
    try {
      const context = await requireContext(req);
      const battle = await requireCurrentBattle(req);
      const sourceId: unknown = req.body.sourceId;
      if (typeof sourceId !== 'string' || !sourceId.trim()) throw new FormationError(400, '追加する掲示板記事を指定してください。');
      const row = await getBoardPostByLegacyIdForMonth(sourceId.trim(), battle.yearmonth);
      const article = row ? boardRowToArticle(row) : null;
      if (!row?.legacy_id || !article || !canViewArticle(article, context.viewer)) {
        throw new FormationError(404, '追加できる掲示板記事が見つかりません。');
      }
      if (row.mode !== 'full') throw new FormationError(400, '「フル」の記事だけ編成に追加できます。');
      const bossIndex = resolveFormationBossIndex(row.bossname, battle.bossname);
      if (bossIndex === null) throw new FormationError(400, '掲示板記事のボスが今回の開催設定と一致しません。');
      const party = resolveBoardDetailPartyMembers(article.party).reverse().map(member => member.name);
      if (!isFiveCharacterParty(party)) throw new FormationError(400, '異なる5キャラの編成がある記事だけ追加できます。');
      const damage = parseFormationDamage(row.damage);
      if (damage === null) throw new FormationError(400, 'コピー元のダメージが不正です。');

      const scope = { clanid: context.clanid, memberid: context.member.memberid, yearmonth: battle.yearmonth };
      await saveClanFormation(context.config, scope, bossIndex, {
        party, damage, rental_character: null, source_board_id: row.legacy_id
      }, context.viewer.googleUserId, null);
      return res.sendStatus(204);
    } catch (error) {
      return failure(error, res);
    }
  });

  router.post('/save', async (req, res) => {
    try {
      const { context, scope, bossIndex } = await requireEdit(req);
      const damage = parseFormationDamage(req.body.damage);
      if (damage === null) throw new FormationError(400, 'ダメージは0以上の整数を入力してください。');
      const current = await requireCurrent(req, context.config, scope, bossIndex);
      const rental: unknown = req.body.rental;
      if (rental !== null && (typeof rental !== 'string' || !current.party.includes(rental))) {
        throw new FormationError(400, 'レンタルは編成内のキャラから選んでください。');
      }
      const saved = await saveClanFormation(context.config, scope, bossIndex, {
        party: current.party, damage, rental_character: rental, source_board_id: current.source_board_id
      }, context.viewer.googleUserId, current);
      if (!saved) throw new FormationError(409, '編成が更新されています。再読み込みしてください。');
      const result = await presentRows([saved], scope.yearmonth, context.viewer);
      return res.json({ row: result.rows[0], sourceError: result.sourceError });
    } catch (error) {
      return failure(error, res);
    }
  });

  router.post('/delete', async (req, res) => {
    try {
      const { context, scope, bossIndex } = await requireEdit(req);
      const row = await requireCurrent(req, context.config, scope, bossIndex);
      if (!await deleteClanFormation(context.config, scope, row)) {
        throw new FormationError(409, '編成が更新されています。再読み込みしてください。');
      }
      return res.sendStatus(204);
    } catch (error) {
      return failure(error, res);
    }
  });

  return router;
}
