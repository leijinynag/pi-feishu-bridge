/** 草稿必须来自发卡时的 Pi 会话，旧卡、连点和话题重绘都不能改写别的草稿。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as drafts from '../src/feishu/pool-draft.ts';
import { handleFeishuCommand } from '../src/feishu/message-commands.ts';
import { createCardActionHandler } from '../src/feishu/card-actions.ts';
import { detectSetWithoutDraft } from '../src/feishu/pool-intake-auto.ts';
import { PiConversationRuntime } from '../src/adapters/pi/PiConversationRuntime.ts';

function client(t: test.TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-session-draft-'));
  t.after(() => rmSync(cwd, {recursive: true, force: true}));
  const pool = join(cwd, '知识库', '需求池');
  mkdirSync(join(pool, '规划中'), {recursive: true});
  mkdirSync(join(cwd, '.pi', 'feishu'), {recursive: true});
  const sessions = new Map([['p2p:ou_test', 'pi-a'], ['group:oc_group:thread:topic', 'pi-b']]);
  const conversations = {
    getStatus: () => ({cwd}),
    getSessionId: async (key: string) => sessions.get(key),
  };
  const cards: any[] = [], text: string[] = [];
  const send = async (_: string, card: any) => { cards.push(card); return `om_${cards.length}`; };
  const say = async (_: string, message: string) => { text.push(message); };
  const transport = {createCard: send, replyCard: send, sendText: say, replyText: say,
    requestApi: async () => ({code: 1, msg: '离线桩：建群失败'})};
  const handle = createCardActionHandler(conversations as never, () => transport as never);
  const submit = (messageId: string, value: any, chatId = 'oc_private', operatorOpenId = 'ou_test') =>
    handle({messageId, value, chatId, operatorOpenId,
      formValue: {set_desc: '卡片中的任务名', set_collection: '测试集', collection: '测试集'}});
  const command = async (body: string, group = false) => {
    const msg = {messageId: 'om_prompt', senderOpenId: 'ou_test', chatId: group ? 'oc_group' : 'oc_private',
      chatType: group ? 'group' : 'p2p', chatMode: group ? 'topic' : 'p2p', threadId: group ? 'topic' : undefined};
    const key = group ? 'group:oc_group:thread:topic' : 'p2p:ou_test';
    await handleFeishuCommand({conversations, hooks: {}, getTransport: () => transport} as never, msg as never, key, body);
    return cards.at(-1);
  };
  const tasks = () => readdirSync(join(pool, '规划中'));
  const save = (sessionId: string, desc: string) => {
    assert.ok(drafts.writePoolDraft(cwd, {desc, doc: `正文：${desc}`}, sessionId).ok);
    return drafts.readPoolDraft(cwd, sessionId)!;
  };
  return {cwd, pool, cards, sessions, command, submit, handle, tasks, save, text};
}

function button(card: any) {
  const submit = card.body.elements.find((e: any) => e.tag === 'form').elements.find((e: any) => e.tag === 'button');
  assert.deepEqual(submit.value, submit.behaviors[0].value);
  assert.ok(submit.value.draftId);
  assert.equal(submit.value.cwd, undefined, '不能从回调指定文件路径');
  assert.ok(Buffer.byteLength(JSON.stringify(card)) < 30000);
  return submit.value;
}

test('同工作区不同会话各自读写，旧全局文件永不认领；无会话或越界输入不读写', (t) => {
  const {cwd, save} = client(t);
  const legacy = join(cwd, '.pi', 'feishu', 'pool-draft.json');
  writeFileSync(legacy, JSON.stringify({desc:'无主旧记录'}));
  assert.equal(drafts.readPoolDraft(cwd), undefined);
  save('pi-a', '私聊');
  assert.ok(detectSetWithoutDraft('/set', cwd, 'pi-b'));
  save('pi-b', '另一话题');
  assert.equal(drafts.readPoolDraft(cwd, 'pi-a')?.desc, '私聊');
  for (const invalid of [undefined, '', '../bad', 'hi/there']) {
    assert.equal(drafts.writePoolDraft(cwd, {desc:'拒绝落地'}, invalid).ok, false);
    assert.equal(drafts.readPoolDraft(cwd, invalid), undefined);
    drafts.clearPoolDraft(cwd, invalid);
  }
  assert.ok(existsSync(legacy));
  assert.equal(drafts.readPoolDraft(cwd, 'pi-b')?.desc, '另一话题');
});

test('私聊新建会话、跨群、换操作人、伪造版本、旧卡串用都拒绝，不把新草稿错当旧正文', async (t) => {
  const {save, command, submit, sessions, tasks, text, cwd} = client(t);
  const first = save('pi-a', '最初的草稿');
  const value = button(await command('/set'));
  assert.equal(value.draftId, first.draftId);
  await submit('om_1', value, 'oc_wrong');
  await submit('om_1', value, 'oc_private', 'ou_wrong');
  await submit('om_1', {...value, draftId:'fake'});
  await submit('om_wrong', value);
  sessions.set('p2p:ou_test', 'pi-new');
  await submit('om_1', value);
  sessions.set('p2p:ou_test', 'pi-a');
  const revised = save('pi-a', '刚改的版本');
  await submit('om_1', value);
  assert.deepEqual(tasks(), []);
  assert.equal(drafts.readPoolDraft(cwd,'pi-a')?.draftId, revised.draftId);
  assert.equal(text.length, 6);
  assert.ok(text.every(line => line.includes('/set')));
});

test('话题内 /pool 面板重绘保留路由，/set 同稿并发只有一次建单；不影响私聊', async (t) => {
  const {save, command, submit, handle, tasks, pool, cwd} = client(t);
  const topic = save('pi-b', '群话题');
  save('pi-a', '私聊');
  await command('/pool', true);
  const click = (op: string) => handle({messageId:'om_1', chatId:'oc_group', operatorOpenId:'ou_colleague', value:{op}});
  await click('list');
  const opened = await click('draft-open');
  assert.match(JSON.stringify(opened), /群话题/);
  assert.doesNotMatch(JSON.stringify(opened), /私聊/);
  const fromPanel = button(opened);
  const fromSet = button(await command('/set', true));
  assert.equal(fromPanel.draftId, topic.draftId);
  await Promise.all([submit('om_1', fromPanel, 'oc_group'), submit('om_2', fromSet, 'oc_group')]);
  assert.equal(tasks().length, 1);
  assert.match(readFileSync(join(pool, '规划中', tasks()[0], '01-需求.md'), 'utf8'), /正文：群话题/);
  assert.equal(drafts.readPoolDraft(cwd,'pi-b'), undefined);
  assert.equal(drafts.readPoolDraft(cwd,'pi-a')?.desc, '私聊');
  await submit('om_2', fromSet, 'oc_group');
  assert.equal(tasks().length, 1);
});

test('归集前关闭任务集：创建失败保留草稿，可在原卡改选重试', async (t) => {
  const {save, command, submit, tasks, cwd, pool} = client(t);
  save('pi-a', '待分配');
  const value = button(await command('/set'));
  const file = join(pool, '任务集.json');
  writeFileSync(file, JSON.stringify([{name:'测试集', state:'已关闭', created_at:'2025-10-01'}]));
  await submit('om_1', value);
  assert.equal(tasks().length, 0);
  assert.equal(drafts.readPoolDraft(cwd,'pi-a')?.desc,'待分配');
  writeFileSync(file, '[]');
  await submit('om_1', value);
  assert.equal(tasks().length, 1);
  assert.equal(drafts.readPoolDraft(cwd,'pi-a'), undefined);
});

test('只读已绑定会话：内存优先、重启读首行、/new 和损坏档案不创建新会话', async (t) => {
  const {cwd} = client(t);
  const runtime = new PiConversationRuntime(cwd);
  const key = 'p2p:ou_test';
  const state = (runtime as any).state;
  const cache = (runtime as any).sessions;
  const file = join(cwd, 'saved.jsonl');
  state.sessions[key] = file;
  writeFileSync(file, JSON.stringify({type:'session', id:'pi-history'})+'\n{');
  assert.equal(await runtime.getSessionId(key), 'pi-history');
  assert.equal(cache.size, 0);
  cache.set(key, Promise.resolve({sessionId:'pi-memory', dispose(){}}));
  assert.equal(await runtime.getSessionId(key), 'pi-memory');
  await runtime.newConversation(key, async () => {});
  assert.equal(await runtime.getSessionId(key), undefined);
  (runtime as any).state.sessions[key] = file;
  writeFileSync(file, '{');
  assert.equal(await runtime.getSessionId(key), undefined);
  assert.equal(readFileSync(file, 'utf8'), '{');
  assert.equal(cache.size, 0);
});

test('成功、失败或抛错时只处理已领取的版本，不能覆盖稍后保存的新稿', (t) => {
  const {cwd, save} = client(t);
  const id = 'pi-a';
  const first = save(id, '初稿');
  assert.throws(() => drafts.consumePoolDraft(cwd, id, first.draftId, () => { throw new Error('建单异常'); }), /建单异常/);
  assert.equal(drafts.readPoolDraft(cwd, id)?.draftId, first.draftId);
  for (const success of [true, false]) {
    const old = drafts.readPoolDraft(cwd, id)!;
    let replacement: string | undefined;
    assert.equal(drafts.consumePoolDraft(cwd, id, old.draftId, () => {
      assert.equal(drafts.readPoolDraft(cwd, id), undefined);
      replacement = save(id, '并发改稿').draftId;
      return success;
    }), success);
    assert.equal(drafts.readPoolDraft(cwd, id)?.draftId, replacement);
    assert.equal(drafts.consumePoolDraft(cwd, id, old.draftId, () => assert.fail('不能二次消费')), false);
  }
  assert.equal(readdirSync(join(cwd, '.pi', 'feishu')).length, 1);
});

test('草稿不匹配、过期、坏文件和无归属旧稿都不读取，清扫只删可核对版本的过期稿', (t) => {
  const {cwd, save} = client(t);
  const expired = new Date(Date.now() - 8 * 86400_000).toISOString();
  const other = save('pi-b', '其他话题');
  const misplaced = drafts.poolDraftPath(cwd, 'pi-a')!;
  writeFileSync(misplaced, JSON.stringify({...other, createdAt: expired}));
  assert.equal(drafts.readPoolDraft(cwd, 'pi-a'), undefined);
  drafts.writePoolDraft(cwd, {desc:'过期', createdAt: expired}, 'pi-c');
  assert.equal(drafts.readPoolDraft(cwd, 'pi-c'), undefined);
  const legacy = join(cwd, '.pi', 'feishu', 'pool-draft.json');
  writeFileSync(legacy, JSON.stringify({createdAt:expired, desc:'无主'}));
  const broken = drafts.poolDraftPath(cwd, 'pi-d')!;
  writeFileSync(broken, '{');
  assert.ok(drafts.pruneExpiredDraft(cwd));
  assert.ok(!existsSync(drafts.poolDraftPath(cwd, 'pi-c')!));
  for (const file of [misplaced, legacy, broken]) assert.ok(existsSync(file));
  assert.equal(drafts.readPoolDraft(cwd, 'pi-b')?.draftId, other.draftId);
});

test('旧面板或无绑定回调不能读取当前会话，重启后重新发卡才可提交', async (t) => {
  const {save, command, handle, sessions, tasks, cwd, text} = client(t);
  save('pi-a', '私聊原稿');
  save('pi-new', '另一个会话的正文');
  await command('/pool');
  sessions.set('p2p:ou_test', 'pi-new');
  const action = {messageId:'om_1', chatId:'oc_private', operatorOpenId:'ou_test', value:{op:'draft-open'}};
  const card = JSON.stringify(await handle(action));
  assert.doesNotMatch(card, /另一个会话的正文|私聊原稿/);
  assert.match(card, /\/set/);
  sessions.set('p2p:ou_test', 'pi-a');
  const payload = button(await command('/set'));
  const restarted = createCardActionHandler({ getSessionId: async () => 'pi-a', getStatus: () => ({cwd}) } as never,
    () => ({sendText: async (_: string, reply: string) => text.push(reply)}) as never);
  await restarted({...action, messageId:'om_2', value:payload, formValue:{set_desc:'私聊原稿', set_collection:'测试集'}});
  assert.deepEqual(tasks(), []);
  assert.match(text.at(-1)!, /\/set/);
  assert.ok(drafts.readPoolDraft(cwd, 'pi-a'));
});

test('入集卡按字段上限预填，草稿正文完整保留，不把会话标识或工作区发到客户端', async (t) => {
  const {save, command, cwd} = client(t);
  const long = '核对'.repeat(600);
  const draft = save('pi-a', long);
  const card = await command('/set');
  assert.equal(button(card).draftId, draft.draftId);
  const form = card.body.elements.find((item: any) => item.tag === 'form');
  const field = form.elements.find((item: any) => item.name === 'set_desc');
  assert.equal(field.default_value.length, field.max_length);
  assert.equal(field.max_length, 200);
  assert.equal(JSON.stringify(card).includes(cwd), false);
  assert.equal(JSON.stringify(card).includes('pi-a'), false);
  assert.equal(drafts.readPoolDraft(cwd, 'pi-a')?.doc, `正文：${long}`);
});
