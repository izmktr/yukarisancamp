require('ts-node').register({ files: true });
const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const ejs = require('ejs');
const { canViewArticle } = require('../src/utils/boardAccess');
const { countBoardOperations } = require('../src/utils/boardOperationCount');
const service = require('../src/services/boardSupabase');
const characters = require('../src/services/characterSupabase');
const router = require('../src/api/board').default;
const originalError = console.error;
console.error = () => {};
const pageRouter = require('../src/routes/board').default;
console.error = originalError;

const owner = { googleUserId: 'owner', discordServer: 'clan-a', displayName: 'Owner' };
const peer = { googleUserId: 'peer', discordServer: 'clan-a' };
const outsider = { googleUserId: 'outsider', discordServer: 'clan-b' };
function row(visibility = 'self', id = 'post') {
  return { id, legacy_id: id, yearmonth: '202609', author_id: 'owner', author_name: 'Owner',
    visibility, battle_time_seconds: 90, raw_article: { visibility, authorclanid: 'clan-a' } };
}
function summary(visibility = 'self', id = 'post') {
  return { id, legacy_id: id, author_id: 'owner', author_name: 'Owner', visibility,
    raw_visibility: visibility, raw_authorclanid: 'clan-a', raw_discord_server: null,
    operation_count: null, red_operation_count: null, party: [] };
}
async function request(target, method, path, user, body = {}, params = { id: 'post' }) {
  const layer = target.stack.find(layer => layer.route?.path === path && layer.route.methods[method]);
  const result = { statusCode: 200 };
  const res = {
    status(code) { result.statusCode = code; return this; },
    json(body) { result.body = body; return this; },
    send(body) { result.body = body; return this; },
    redirect(url) { result.statusCode = 302; result.location = url; return this; },
    render(view, data) { result.body = data; return this; }
  };
  await layer.route.stack[0].handle({ session: { user }, body, params }, res);
  return result;
}

test('visibility matrix: anonymous, owner, clan peer, outsider and missing clan', () => {
  for (const [visibility, expected] of [['all', [true,true,true,true]], ['self',[false,true,false,false]], ['clan',[false,true,true,false]]]) {
    for (const [i,user] of [undefined,owner,peer,outsider].entries()) {
      assert.equal(canViewArticle({ authorid: 'owner', visibility, authorclanid: 'clan-a' },user),expected[i]);
    }
  }
  assert.equal(canViewArticle({ visibility:'clan' },{ googleUserId:'peer' }),false);
  assert.equal(canViewArticle({ visibility:'clan', setting:{discord_server:'clan-a'} },peer),true);
  assert.equal(canViewArticle({ visibility:'unknown' },undefined),false);
});

test('API list and detail enforce visibility for each viewer', async t => {
  t.mock.method(service,'listCurrentMonthBoardPosts',async () => [row('all','public'),row('self','private'),row('clan','clan')]);
  t.mock.method(service,'getCurrentMonthBoardPostByLegacyId',async () => row());
  for (const [user,ids] of [[undefined,['public']],[owner,['public','private','clan']],[peer,['public','clan']],[outsider,['public']]]) {
    const result = await request(router,'get','/',user);
    assert.deepEqual(result.body.map(item => item.id),ids);
    assert.equal((await request(router,'get','/:id',user)).statusCode,user === owner ? 200 : 404);
  }
});

test('edit rejects anonymous and non-owner; owner cannot forge stored authorship', async t => {
  t.mock.method(service,'getCurrentClanBattleYearMonth',async () => '202609');
  t.mock.method(service,'getCurrentMonthBoardPostByLegacyId',async () => row());
  const save = t.mock.method(service,'upsertBoardPost',async input => ({ legacy_id: input.legacyId }));
  for (const [user,status] of [[undefined,401],[peer,403],[outsider,403]]) {
    assert.equal((await request(router,'post','/:id/edit',user,{article:{authorid:'owner'}})).statusCode,status);
  }
  assert.equal(save.mock.callCount(),0);
  const result = await request(router,'post','/:id/edit',owner,{article:{authorid:'forged',authorname:'forged',visibility:'clan'}});
  assert.equal(result.statusCode,200);
  const saved = save.mock.calls[0].arguments[0];
  assert.equal(saved.authorId,'owner');
  assert.equal(saved.article.authorid,'owner');
  assert.equal(saved.article.authorname,'Owner');
  assert.equal(saved.article.authorclanid,'clan-a');
});

test('missing edit target returns 404 and create endpoint cannot overwrite another author', async t => {
  t.mock.method(service,'getCurrentClanBattleYearMonth',async () => '202609');
  const lookup = t.mock.method(service,'getCurrentMonthBoardPostByLegacyId',async () => undefined);
  const save = t.mock.method(service,'upsertBoardPost',async () => ({legacy_id:'post'}));
  assert.equal((await request(router,'post','/:id/edit',owner,{article:{}})).statusCode,404);
  assert.equal((await request(router,'post','/post',undefined,{timelog:'test'})).statusCode,401);
  lookup.mock.mockImplementation(async () => row());
  t.mock.method(service,'getAnyBoardPostByLegacyId',async () => ({ ...row(), yearmonth: '202608' }));
  assert.equal((await request(router,'post','/post',peer,{timelog:'test',id:'post'})).statusCode,403);
  assert.equal(save.mock.callCount(),0);
});

test('HTML detail and all comparison endpoints deny inaccessible source posts', async t => {
  t.mock.method(service,'getCurrentMonthBoardPostByLegacyId',async () => row());
  for (const [method,path] of [['get','/:id'],['get','/:id/diff'],['post','/:id/diff/timelog'],['post','/:id/diff/article/:targetId']]) {
    for (const user of [undefined,outsider]) {
      assert.equal((await request(pageRouter,method,path,user)).statusCode,404);
    }
  }
});

test('HTML list includes same-clan posts and row authorship takes priority over raw fields', async t => {
  t.mock.method(service,'listCurrentMonthBoardSummaries',async () => [summary('all','public'),summary('self','private'),summary('clan','clan')]);
  for (const [user,ids] of [[undefined,['public']],[owner,['public','private','clan']],[peer,['public','clan']],[outsider,['public']]]) {
    const result = await request(pageRouter,'get','/',user);
    assert.deepEqual(result.body.articles.map(article => article.id),ids);
  }
  const stored = row();
  stored.raw_article.author_id = 'forged';
  stored.raw_article.authorid = 'forged';
  const article = service.boardRowToArticle(stored);
  assert.equal(article.author_id,'owner');
  assert.equal(article.authorid,'owner');
});

test('operation counts include active and red timeline rows once', () => {
  const article = { ubTimeline: [
    { time: '1:00', character: '', activeIcons: [0], autoActive: false, timing: false, isAddedRow: false },
    { time: '0:50', character: '', activeIcons: [], autoActive: false, timing: true, isAddedRow: false },
    { time: '0:40', character: '', activeIcons: [1], autoActive: false, timing: false, isAddedRow: true },
    { time: '0:30', character: '', activeIcons: [], autoActive: true, timing: false, isAddedRow: false },
    { time: '0:20', character: '', activeIcons: [2], autoActive: false, timing: true, isAddedRow: false },
    { time: '0:10', character: '', activeIcons: [], autoActive: false, timing: false, isAddedRow: false },
    { time: '0:05', character: '', activeIcons: [], autoActive: false, timing: false, isAddedRow: true }
  ] };
  assert.deepEqual(countBoardOperations(article), { operationCount: 5, redOperationCount: 3 });
  assert.deepEqual(countBoardOperations({ ubTimeline: [] }), { operationCount: 0, redOperationCount: 0 });
  assert.equal(countBoardOperations({}), null);
});

test('HTML board list displays saved counts or a dash without loading timelines', async t => {
  const withOperations = { ...summary('all','operations'), operation_count: 5, red_operation_count: 3 };
  const empty = { ...summary('all','empty'), operation_count: 0, red_operation_count: 0 };
  const legacy = summary('all','legacy');
  t.mock.method(service,'listCurrentMonthBoardSummaries',async () => [withOperations,empty,legacy]);
  const result = await request(pageRouter,'get','/',undefined);

  assert.deepEqual(result.body.articles.map(article => [article.operationCount, article.redOperationCount]), [[5,3],[0,0],[null,null]]);
  assert.equal(result.body.articles[0].difficultyLabel, undefined);
  const html = await ejs.renderFile(path.join(__dirname,'../views/board.ejs'), {
    ...result.body,
    isLoggedIn: false
  });
  assert.match(html, /<td data-label="操作数">5 \(3\)<\/td>/);
  assert.match(html, /<td data-label="操作数">0 \(0\)<\/td>/);
  assert.match(html, /<td data-label="操作数">-<\/td>/);
  assert.doesNotMatch(html, /board-filter|絞り込み/);
});

test('new board article parsing does not set difficulty', async () => {
  const result = await request(pageRouter,'post','/edit',owner,{timelog:'クランモード 3段階目 ボス\n100ダメージ'});

  assert.equal(Object.hasOwn(result.body.article,'difficulty'), false);
});

test('only logged-in viewers of eligible full articles get the add-to-formations action', async t => {
  t.mock.method(characters, 'resolveCharacterImageUrl', () => null);
  const battle = { yearmonth: '202609', bossname: ['Boss1', '', '', '', ''] };
  t.mock.method(service, 'getBoardBattleSettings', async () => battle);
  const eligible = { ...row('all'), bossname: 'Boss1', mode: 'full', damage: 3500, party: ['A', 'B', 'C', 'D', 'E'] };
  const source = t.mock.method(service, 'getCurrentMonthBoardPostByLegacyId', async () => eligible);
  const getDetails = user => request(pageRouter, 'get', '/:id', user);
  const detail = await getDetails(outsider);
  const html = await ejs.renderFile(path.join(__dirname, '../views/board-detail.ejs'), detail.body);
  assert.match(html, /id="board-add-formation"[\s\S]*?>自分の編成に追加<\/button>/);
  assert.equal((await getDetails(undefined)).body.canAddFormation, false);
  for (const override of [{ bossname: 'Other' }, { mode: 'agro' }, { party: ['A'] }]) {
    source.mock.mockImplementation(async () => ({ ...eligible, ...override }));
    assert.equal((await getDetails(owner)).body.canAddFormation, false);
  }
});

test('board creation is TL-only while existing party-only articles remain readable and editable', async t => {
  const names = ['A', 'B', 'C', 'D', 'E'];
  t.mock.method(characters, 'resolveCharacterImageUrl', () => null);
  const saves = t.mock.method(service, 'upsertBoardPost', async input => ({ legacy_id: input.legacyId }));
  const create = await request(pageRouter, 'get', '/post', owner);
  const html = await ejs.renderFile(path.join(__dirname, '../views/board-post.ejs'), create.body);
  assert.match(html, /id="board-post-form"/);
  assert.doesNotMatch(html, /\/board\/post\/party/);
  assert.equal(pageRouter.stack.some(layer => layer.route?.path === '/post/party'), false);

  const partyRow = { ...row('clan'), post_kind: 'party', mode: 'full', bossname: 'Boss1', party: names,
    battle_time_seconds: null, battle_date: null };
  t.mock.method(service, 'getCurrentMonthBoardPostByLegacyId', async () => partyRow);
  const body = { yearmonth: '202609', title: 'Revised', damage: '3,500', mode: 'full', visibility: 'clan', party: [] };
  const detail = await request(pageRouter, 'get', '/:id', peer);
  assert.equal(detail.statusCode, 200);
  assert.deepEqual([detail.body.article.battleDate, detail.body.article.battleTime, detail.body.ubRows], [null, null, []]);
  assert.equal((await request(pageRouter, 'get', '/:id/diff', owner)).statusCode, 404);
  assert.equal((await request(pageRouter, 'post', '/:id/edit-party', peer, body)).statusCode, 403);
  assert.equal((await request(pageRouter, 'post', '/:id/edit-party', owner, body)).statusCode, 302);
  assert.deepEqual(saves.mock.calls[0].arguments[0].article.party, names);
});

test('board saves persist counts and summary requests omit full article and timeline', async t => {
  const previousUrl = process.env.SUPABASE_URL;
  const previousKey = process.env.SUPABASE_SECRET_KEY;
  process.env.SUPABASE_URL = 'https://example.invalid';
  process.env.SUPABASE_SECRET_KEY = 'test-key';
  t.after(() => {
    if (previousUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = previousUrl;
    if (previousKey === undefined) delete process.env.SUPABASE_SECRET_KEY;
    else process.env.SUPABASE_SECRET_KEY = previousKey;
  });
  const fetchMock = t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (String(url).includes('setting_clanbattle')) {
      return { ok: true, json: async () => [{ yearmonth: '202609' }] };
    }
    return { ok: true, json: async () => init.method === 'POST' ? [{ id: 'post', legacy_id: 'post' }] : [] };
  });
  await service.upsertBoardPost({
    legacyId: 'post', yearmonth: '202609', authorId: 'owner', authorName: 'Owner',
    battleTimeSeconds: 90, battleDateIso: '2026-09-01',
    article: { ubTimeline: [
      { time: '1:00', activeIcons: [0] },
      { time: '0:50', timing: true }
    ] }
  });
  const saved = JSON.parse(fetchMock.mock.calls[0].arguments[1].body);
  assert.equal(saved.operation_count, 2);
  assert.equal(saved.red_operation_count, 1);
  await service.upsertBoardPost({
    legacyId: 'post', yearmonth: '202609', authorId: 'owner', authorName: 'Owner',
    battleTimeSeconds: 90, battleDateIso: '2026-09-01',
    article: { ubTimeline: [{ time: '0:10', autoActive: true, isAddedRow: true }] }
  });
  const updated = JSON.parse(fetchMock.mock.calls[1].arguments[1].body);
  assert.equal(updated.operation_count, 1);
  assert.equal(updated.red_operation_count, 1);
  await service.listCurrentMonthBoardSummaries();
  const url = new URL(fetchMock.mock.calls[3].arguments[0]);
  const select = url.searchParams.get('select').split(',');
  assert.ok(select.includes('operation_count'));
  assert.ok(select.includes('red_operation_count'));
  assert.ok(!select.includes('raw_article'));
  assert.ok(!select.includes('ub_rows'));
  assert.ok(!select.includes('*'));
});
