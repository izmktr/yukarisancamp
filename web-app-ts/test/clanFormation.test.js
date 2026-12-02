require('ts-node').register({ files: true });
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const ejs = require('ejs');
const board = require('../src/services/boardSupabase');
const characters = require('../src/services/characterSupabase');
const store = require('../src/services/clanFormationSupabase');
const { createClanFormationsRouter } = require('../src/routes/clanFormations');
const { canEditClanFormations, loadClanFormationView } = require('../src/services/clanFormationView');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

const owner = { memberid: '100', name: 'Owner', role: 'member' };
const peer = { memberid: '200', name: 'Peer', role: 'member' };
const names = ['A', 'B', 'C', 'D', 'E'];
const sourceId = 'private-post';
const id = '1c705080-191d-4c62-a653-9c435bc2e48e';
const scope = { clanid: '123', memberid: owner.memberid, yearmonth: '202609' };
const entry = { ...scope, id, boss_index: 1, party: names, source_board_id: sourceId,
  damage: 12345, rental_character: 'B', updated_at: '2026-09-01T10:00:00Z' };
const boardPost = {
  id: 'internal-id', legacy_id: sourceId, author_id: 'owner', visibility: 'self',
  bossname: 'Boss 2', yearmonth: scope.yearmonth, mode: 'full', damage: 10000,
  party: ['E ★5 Lv123 RANK24', { name: 'D', star: 5, level: 123, rank: 24 }, 'C', 'B', 'A']
};
const baseRequest = { memberId: owner.memberid, yearmonth: scope.yearmonth, bossIndex: 1 };

function context(member = owner, delegateIds = []) {
  return {
    config: { url: 'https://example.invalid', secretKey: 'fixture' },
    clanid: scope.clanid, clanName: 'Clan', members: [owner, peer], member, delegateIds,
    viewer: { googleUserId: member.memberid === owner.memberid ? 'owner' : 'peer', discordServer: scope.clanid }
  };
}

function setup(t, clan = context()) {
  const router = createClanFormationsRouter(async () => clan, () => ({}));
  t.mock.method(board, 'getBoardBattleSettings', async () => ({ yearmonth: scope.yearmonth,
    bossname: ['Boss 1', 'Boss 2', 'Boss 3', 'Boss 4', 'Boss 5'] }));
  t.mock.method(characters, 'resolveCharacterImageUrl', () => null);
  return async (route, body, query = {}) => {
    const handler = router.stack.find(layer => layer.route?.path === route).route.stack[0].handle;
    const result = { status: 200 };
    const response = {
      status(code) { result.status = code; return this; },
      json(value) { result.body = value; return this; },
      render(view, value) { result.view = view; result.body = value; return this; },
      sendStatus(code) { result.status = code; return this; }
    };
    await handler({ body, query, is: () => 'application/json' }, response);
    return result;
  };
}

test('adds the viewed article to the signed-in member and derives the boss, party and damage server-side', async t => {
  const request = setup(t);
  const lookup = t.mock.method(board, 'getBoardPostByLegacyIdForMonth', async (id, month) =>
    id === sourceId && month === scope.yearmonth ? boardPost : null);
  const writes = t.mock.method(store, 'saveClanFormation', async (_config, currentScope, boss, values) => ({
    ...entry, ...currentScope, boss_index: boss, ...values
  }));
  const input = { ...baseRequest, memberId: peer.memberid, sourceId, damage: '12,345', rental: 'B', party: ['Injected'] };
  assert.equal((await request('/add-from-board', { ...input, yearmonth: '202608' })).status, 409);
  assert.equal((await request('/add-from-board', input)).status, 204);
  assert.deepEqual(writes.mock.calls[0].arguments[1], scope);
  assert.equal(writes.mock.calls[0].arguments[2], 2);
  assert.deepEqual(writes.mock.calls[0].arguments[3], {
    party: names, source_board_id: sourceId, damage: 10000, rental_character: null
  });
  assert.equal(writes.mock.calls[0].arguments[5], null);
  for (const [source, status] of [
    [null, 404],
    [{ ...boardPost, author_id: 'someone-else' }, 404],
    [{ ...boardPost, mode: 'agro' }, 400],
    [{ ...boardPost, bossname: 'Other boss' }, 400],
    [{ ...boardPost, party: names.slice(0, 4) }, 400]
  ]) {
    lookup.mock.mockImplementation(async () => source);
    assert.equal((await request('/add-from-board', input)).status, status);
  }
  assert.equal(writes.mock.callCount(), 1);
  lookup.mock.mockImplementation(async () => ({ ...boardPost, author_id: 'someone-else', visibility: 'all' }));
  assert.equal((await request('/add-from-board', input)).status, 204);
});

test('does not add an article without a signed-in clan member', async t => {
  const request = setup(t, null);
  const lookup = t.mock.method(board, 'getBoardPostByLegacyIdForMonth', async () => boardPost);
  const result = await request('/add-from-board', { ...baseRequest, sourceId });
  assert.equal(result.status, 403);
  assert.equal(lookup.mock.callCount(), 0);
});

test('private or deleted sources do not hide the saved formation or prevent authorized edits', async t => {
  const request = setup(t, context(peer, [owner.memberid]));
  const lookup = t.mock.method(board, 'getBoardPostByLegacyIdForMonth', async () => boardPost);
  const sources = t.mock.method(board, 'listBoardSourceAccessForMonth', async () => [
    { legacy_id: sourceId, author_id: 'owner', visibility: 'self' }
  ]);
  t.mock.method(store, 'listClanFormations', async () => [entry, { ...entry, id: 'another-row' }]);
  t.mock.method(store, 'getClanFormation', async () => entry);
  const writes = t.mock.method(store, 'saveClanFormation', async (_config, _scope, _boss, values) => ({ ...entry, ...values }));

  for (const deleted of [false, true]) {
    if (deleted) sources.mock.mockImplementation(async () => []);
    const view = await request('/', null, { member: owner.memberid });
    assert.equal(view.status, 200);
    assert.equal(view.body.data.editable, true);
    assert.equal(view.body.data.rows.length, 2);
    assert.deepEqual(view.body.data.rows.map(row => [row.party.map(member => member.name), row.rental, row.damage, row.sourceId]),
      [[names, 'B', 12345, null], [names, 'B', 12345, null]]);
    assert.doesNotMatch(JSON.stringify(view.body), /private-post/);
    const html = await ejs.renderFile(path.join(__dirname, '../views/clan-formations.ejs'), view.body);
    assert.equal((html.match(/data-formation-boss=/g) || []).length, 5);
    assert.doesNotMatch(html, /data-formation-add|コピー元の掲示板ID/);
  }
  const input = { ...baseRequest, id, version: entry.updated_at, damage: 50000, rental: 'C' };
  assert.equal((await request('/save', { ...input, id: null })).status, 400);
  assert.equal((await request('/save', { ...input, rental: 'Outside' })).status, 400);
  const result = await request('/save', input);
  assert.equal(result.status, 200);
  assert.equal(lookup.mock.callCount(), 0);
  assert.deepEqual(writes.mock.calls[0].arguments[3], {
    party: names, source_board_id: sourceId, damage: 50000, rental_character: 'C'
  });
  assert.equal((await request('/save', { ...input, version: 'stale' })).status, 409);
  const cleared = await request('/save', { ...input, rental: null });
  assert.deepEqual([cleared.body.row.party.map(member => member.name), cleared.body.row.damage, cleared.body.row.rental], [names, 50000, null]);
});

test('same-clan members can view; only owner, delegate and clan officers can edit or remove rows', async t => {
  const clan = context(peer);
  const request = setup(t, clan);
  t.mock.method(board, 'listBoardSourceAccessForMonth', async () => []);
  t.mock.method(store, 'listClanFormations', async () => []);
  const save = t.mock.method(store, 'saveClanFormation', async (_config, currentScope, boss, values) =>
    ({ ...entry, ...currentScope, boss_index: boss, ...values }));
  t.mock.method(store, 'getClanFormation', async () => entry);
  const remove = t.mock.method(store, 'deleteClanFormation', async () => true);
  const input = { ...baseRequest, id, version: entry.updated_at, damage: '0', rental: null };
  assert.equal((await request('/', null, { member: owner.memberid })).body.data.editable, false);
  assert.equal((await request('/save', input)).status, 403);
  assert.equal((await request('/save', { ...input, memberId: 'outside' })).status, 404);
  assert.equal(save.mock.callCount(), 0);
  for (const role of ['officer', 'leader']) {
    clan.member = { ...peer, role };
    assert.equal((await request('/save', input)).status, 200);
  }
  assert.equal((await request('/delete', { ...baseRequest, id, version: entry.updated_at })).status, 204);
  assert.equal(remove.mock.callCount(), 1);
});

test('member page embeds read-only formations and links editors to the selected member, outside the global tabs', async t => {
  const render = (view, data) => ejs.renderFile(path.join(__dirname, '../views', `${view}.ejs`), data);
  const request = setup(t, context({ ...peer, role: 'leader' }));
  const list = t.mock.method(store, 'listClanFormations', async () => [entry]);
  t.mock.method(board, 'listBoardSourceAccessForMonth', async () => []);
  const formations = await loadClanFormationView(context().config, scope, context().viewer);
  const memberData = { member: owner, formations, canEditFormations: true };
  const memberPage = await render('clan-member', { clanMemberPageData: memberData, errorMessage: '' });
  assert.equal((memberPage.match(/data-formation-boss=/g) || []).length, 5);
  assert.doesNotMatch(memberPage, /編成を見る|data-actions/);
  const embedded = JSON.parse(memberPage.match(/<textarea id="formation-data" hidden>([\s\S]*?)<\/textarea>/)[1]
    .replace(/&#34;/g, '"').replace(/&quot;/g, '"'));
  assert.equal(embedded.editable, false);
  assert.deepEqual(embedded.rows[0].party.map(character => character.name), names);
  assert.equal(embedded.rows[0].sourceId, null);
  const readOnly = await render('clan-member', { clanMemberPageData: { ...memberData, canEditFormations: false }, errorMessage: '' });
  assert.doesNotMatch(readOnly, /編成編集/);
  const href = memberPage.match(/href="([^"]+)"[^>]*>編成編集<\/a>/)[1];
  const url = new URL(href, 'https://example.invalid');
  assert.equal(url.pathname, '/clan-formations');
  assert.equal(url.searchParams.get('member'), owner.memberid);
  assert.equal(url.searchParams.has('view'), false);
  const view = await request('/', null, { member: owner.memberid, view: '1' });
  assert.equal(view.status, 200);
  assert.deepEqual(list.mock.calls[0].arguments[1], scope);
  assert.equal(view.body.currentPage, 'clan-data');
  assert.equal(view.body.data.editable, false);
  const html = await render('clan-formations', view.body);
  assert.match(html, /Ownerさんの登録済みの編成/);
  assert.match(html, /href="\/clan-data\/member\/100">メンバー個別ページへ戻る/);
  assert.doesNotMatch(html, /id="formation-member"|data-actions/);
  assert.equal((await request('/', null, { member: 'outside', view: '1' })).status, 404);

  const edit = await request('/', null, { member: owner.memberid });
  assert.equal(edit.body.currentPage, 'clan');
  assert.match(await render('clan-formations', edit.body), /data-actions/);
  const layout = await render('layout', {
    ...edit.body, body: html, isLoggedIn: true, isAdmin: false, hasDiscordServer: true, userName: 'Peer', clanManagementTabVisible: true
  });
  assert.doesNotMatch(layout.match(/<nav class="tabs">[\s\S]*?<\/nav>/)[0], /href="\/clan-formations"/);
  assert.match(layout, /\/styles\/clan-pages\.css/);
});

const source = ts.createSourceFile('index.ts',
  fs.readFileSync(path.join(__dirname, '../src/index.ts'), 'utf8'), ts.ScriptTarget.Latest, true);
const memberRoute = source.statements.find(node => ts.isExpressionStatement(node)
  && ts.isCallExpression(node.expression)
  && node.expression.arguments[0]?.text === '/clan-data/member/:memberId');
const memberHandler = memberRoute.expression.arguments.at(-1).getText(source);

function memberRequest(overrides = {}) {
  const errors = [];
  const sandbox = {
    module: { exports: {} },
    getSupabaseConfig: () => context().config,
    supabaseSelectUserProfileByGoogleUserId: async () => ({ discordServer: scope.clanid, discordId: peer.memberid }),
    isNonEmptyTrimmedString: value => typeof value === 'string' && value.trim().length > 0,
    getSessionDiscordServer: () => scope.clanid,
    normalizeDiscordServerToClanId: value => value,
    loadClanDataPagePayload: async () => ({
      clan: { clanid: scope.clanid, name: 'Clan' }, members: [owner, peer], bossNames: [],
      bossHistories: [{ memberid: owner.memberid, day: '2026-09-02' }, { memberid: peer.memberid, day: '2026-09-02' }],
      baseDate: '2026-09-02', startDate: '2026-09-01', endDate: '2026-09-05'
    }),
    loadClanFormationView, canEditClanFormations,
    supabaseSelectDelegateIdsForOperator: async () => [],
    getAuthViewData: () => ({}),
    console: { error: (...args) => errors.push(args) },
    ...overrides
  };
  vm.runInNewContext(ts.transpileModule(`module.exports = ${memberHandler};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS }
  }).outputText, sandbox);
  return async (memberId = owner.memberid) => {
    const result = { status: 200, errors };
    const response = {
      set() { return this; },
      status(code) { result.status = code; return this; },
      render(view, body) { result.view = view; result.body = body; },
      redirect(url) { result.redirect = url; }
    };
    await sandbox.module.exports({ params: { memberId }, session: { user: { googleUserId: 'peer' } } }, response);
    return result;
  };
}

test('member route scopes embedded formations and uses the existing owner, delegate and officer editing rules', async t => {
  setup(t);
  const list = t.mock.method(store, 'listClanFormations', async () => [entry]);
  t.mock.method(board, 'listBoardSourceAccessForMonth', async () => []);
  for (const [member, delegates, editable] of [
    [peer, [], false], [owner, [], true], [peer, [owner.memberid], true],
    [{ ...peer, role: 'officer' }, [], true], [{ ...peer, role: 'leader' }, [], true]
  ]) {
    const request = memberRequest({
      supabaseSelectUserProfileByGoogleUserId: async () => ({ discordServer: scope.clanid, discordId: member.memberid }),
      supabaseSelectDelegateIdsForOperator: async () => delegates,
      loadClanDataPagePayload: async () => ({
        clan: { clanid: scope.clanid }, members: [owner, member], bossNames: [],
        bossHistories: [], baseDate: '2026-09-02', startDate: '2026-09-01', endDate: '2026-09-05'
      })
    });
    const result = await request();
    assert.equal(result.body.clanMemberPageData.canEditFormations, editable);
    assert.deepEqual(list.mock.calls.at(-1).arguments[1], scope);
    assert.equal((await request('outside')).status, 404);
  }
  const calls = list.mock.callCount();
  const noMember = await memberRequest({
    supabaseSelectUserProfileByGoogleUserId: async () => ({ discordServer: scope.clanid, discordId: 'outside' })
  })();
  assert.equal(noMember.body.clanMemberPageData.formations, null);
  assert.match(noMember.body.clanMemberPageData.formationError, /Discordアカウントを連携/);
  assert.equal(list.mock.callCount(), calls);
});

test('formation load failure is explicit while member history remains available', async t => {
  setup(t);
  t.mock.method(store, 'listClanFormations', async () => { throw new Error('Database unavailable'); });
  const result = await memberRequest()();
  assert.equal(result.errors.length, 1);
  const data = result.body.clanMemberPageData;
  assert.equal(data.canEditFormations, false);
  assert.equal(data.histories.length, 1);
  assert.equal(data.histories[0].memberid, owner.memberid);
  const html = await ejs.renderFile(path.join(__dirname, '../views/clan-member.ejs'), result.body);
  assert.match(html, /role="alert">編成の読み込みに失敗/);
  assert.match(html, /data-history-day-button/);
});
