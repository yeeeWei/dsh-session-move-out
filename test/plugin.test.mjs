import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// 假 HOME：插件的 sessions/trash 根在调用时解析，所以先改环境再导入。
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'session-move-out-'));
process.env.HOME = sandbox;
delete process.env.DSH_HOME;

const { apply } = await import('../index.js');

const BUCKET = '--test-workspace--';
const sessionsRoot = path.join(sandbox, '.dsh', 'sessions');
const trashRoot = path.join(sandbox, '.dsh', 'sessions-trash');
const manifestPath = path.join(trashRoot, 'manifest.csv');

/** 注册一次路由；liveIds 模拟宿主进程内还活着的会话。 */
function makeRoute(liveIds = []) {
  const live = new Set(liveIds);
  let route;
  apply({
    effect: (run) => run(),
    logger: { info() {}, warn() {} },
    emit() {},
    sessions: { get: (id) => (live.has(id) ? { id } : undefined) },
    connection: {
      fetch: {
        register(registered) {
          route = registered;
          return async () => {};
        },
      },
    },
  });
  return route;
}

const route = makeRoute();

function seed(id, { bucket = BUCKET, files = ['session.v4.jsonl'], root = sessionsRoot } = {}) {
  const dir = path.join(root, bucket, id);
  fs.mkdirSync(dir, { recursive: true });
  for (const name of files) fs.writeFileSync(path.join(dir, name), '{"seq":1}\n');
  return dir;
}

async function post(target, body, { raw = false } = {}) {
  const init = { method: 'POST' };
  if (raw) init.body = body;
  else if (body !== undefined) init.body = JSON.stringify(body);
  const response = await target.fetch(new Request('http://localhost/api/session.move-out', init));
  return { status: response.status, payload: await response.json() };
}

test.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));

test('路由契约：POST /api/session.move-out，buffered body', () => {
  assert.equal(route.path, '/api/session.move-out');
  assert.deepEqual(route.methods, ['POST']);
  assert.equal(route.requestBody, 'buffered');
});

test('拒绝路径不安全的 id', async () => {
  for (const id of ['../escape', 'a/b', '.hidden', '', 'x'.repeat(200), null, 42]) {
    const { status } = await post(route, { sessionId: id });
    assert.equal(status, 400, `id=${String(id)}`);
  }
});

test('拒绝非对象请求体', async () => {
  assert.equal((await post(route, null, { raw: true })).status, 400);
  assert.equal((await post(route, '[]', { raw: true })).status, 400);
  assert.equal((await post(route, 'abc', { raw: true })).status, 400);
  assert.equal((await post(route, undefined)).status, 400);
});

test('接受旧格式裸 uuid 并真的移走', async () => {
  const id = '387e0f19-a175-4840-a063-c6a5b7c5c73d';
  seed(id);
  const { status, payload } = await post(route, { sessionId: id, title: '旧会话' });
  assert.equal(status, 200);
  assert.equal(payload.ok, true);
  assert.equal(fs.existsSync(path.join(sessionsRoot, BUCKET, id)), false);
  assert.ok(fs.existsSync(path.join(trashRoot, BUCKET, id, 'session.v4.jsonl')));
  assert.equal((await post(route, { sessionId: id })).status, 404, '第二次应 404');
});

test('接受 session-<n> / <agent>-session-<uuid> 这类非 uuid 形状', async () => {
  for (const id of ['session-42', 'coder-session-0effc565-78c1-4f77-bea8-205335619fe4']) {
    seed(id);
    assert.equal((await post(route, { sessionId: id })).status, 200, id);
  }
});

test('规范 v0 文件名 session.jsonl 被识别', async () => {
  const id = 'v0-session';
  seed(id, { files: ['session.jsonl.zstd'] });
  assert.equal((await post(route, { sessionId: id })).status, 200);
});

test('非规范的 session.v0.jsonl 不算会话正文', async () => {
  const id = 'v0-noncanonical';
  seed(id, { files: ['session.v0.jsonl'] });
  assert.equal((await post(route, { sessionId: id })).status, 404);
});

test('没有正文文件的目录不算会话', async () => {
  const id = 'empty-dir';
  seed(id, { files: [] });
  assert.equal((await post(route, { sessionId: id })).status, 404);
});

test('活会话被拒绝，源目录不动', async () => {
  const id = 'live-session';
  seed(id);
  const liveRoute = makeRoute([id]);
  const { status, payload } = await post(liveRoute, { sessionId: id });
  assert.equal(status, 409);
  assert.match(payload.error, /活跃/);
  assert.ok(fs.existsSync(path.join(sessionsRoot, BUCKET, id, 'session.v4.jsonl')));
});

test('目标已存在时 409，源目录不动', async () => {
  const id = 'dest-exists';
  seed(id);
  fs.mkdirSync(path.join(trashRoot, BUCKET, id), { recursive: true });
  const { status } = await post(route, { sessionId: id });
  assert.equal(status, 409);
  assert.ok(fs.existsSync(path.join(sessionsRoot, BUCKET, id, 'session.v4.jsonl')));
});

test('同一 id 同时有软链与真实目录时，真实目录优先', async () => {
  const id = 'both-session';
  const real = path.join(sandbox, 'outside-both', id);
  fs.mkdirSync(real, { recursive: true });
  fs.writeFileSync(path.join(real, 'session.v4.jsonl'), '{"seq":1}\n');
  const linkBucket = path.join(sessionsRoot, 'aaa-bucket', id);
  fs.mkdirSync(path.dirname(linkBucket), { recursive: true });
  fs.symlinkSync(real, linkBucket, 'dir');
  seed(id, { bucket: 'zzz-bucket' });

  const { status } = await post(route, { sessionId: id });
  assert.equal(status, 200);
  assert.ok(fs.existsSync(path.join(trashRoot, 'zzz-bucket', id, 'session.v4.jsonl')));
  assert.ok(fs.lstatSync(linkBucket).isSymbolicLink(), '软链不动');
  assert.ok(fs.existsSync(path.join(real, 'session.v4.jsonl')), '真实数据不动');
});

test('符号链接会话目录被拒绝，真实数据不动', async () => {
  const id = 'linked-session';
  const real = path.join(sandbox, 'outside', id);
  fs.mkdirSync(real, { recursive: true });
  fs.writeFileSync(path.join(real, 'session.v4.jsonl'), '{"seq":1}\n');
  const link = path.join(sessionsRoot, BUCKET, id);
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(real, link, 'dir');

  const { status } = await post(route, { sessionId: id });
  assert.equal(status, 400);
  assert.ok(fs.lstatSync(link).isSymbolicLink(), '链接还在');
  assert.ok(fs.existsSync(path.join(real, 'session.v4.jsonl')), '真实数据还在');
});

test('清单：公式前缀、CSV 转义、本地时间带偏移', async () => {
  const id = 'manifest-row';
  seed(id);
  const title = `=cmd|' /C calc'!A0,"x"\ny`;
  const { status } = await post(route, { sessionId: id, title });
  assert.equal(status, 200);

  const lines = fs.readFileSync(manifestPath, 'utf8').trimEnd().split('\n');
  assert.equal(lines[0], 'time,sessionId,title,bucket,sizeKB,movedTo');
  const row = lines.find((line) => line.includes(id));
  assert.ok(row, '清单里应有这一行');
  assert.match(row, /^"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}",/, '本地时间 + 偏移');
  assert.ok(row.includes(`"'=cmd|' /C calc'!A0,""x"" y"`), '公式被加 \' 前缀，引号与换行被转义');
});

test('遵守 $DSH_HOME 而不是写死 ~/.dsh', async () => {
  const alt = path.join(sandbox, 'alt-home');
  const id = 'dsh-home-session';
  process.env.DSH_HOME = alt;
  try {
    seed(id, { root: path.join(alt, 'sessions') });
    const { status } = await post(route, { sessionId: id });
    assert.equal(status, 200);
    assert.ok(fs.existsSync(path.join(alt, 'sessions-trash', BUCKET, id)));
    assert.equal(fs.existsSync(path.join(sessionsRoot, BUCKET, id)), false);
  } finally {
    delete process.env.DSH_HOME;
  }
});

test('统计大小跳过符号链接，不虚报', async () => {
  const id = 'size-session';
  const dir = seed(id);
  fs.writeFileSync(path.join(dir, 'payload.bin'), Buffer.alloc(2048));
  const outside = path.join(sandbox, 'outside-blob.bin');
  fs.writeFileSync(outside, Buffer.alloc(4096));
  try {
    fs.symlinkSync(outside, path.join(dir, 'big-link.bin'));
  } catch {
    /* 不支持软链接的环境跳过 */
  }
  const { payload } = await post(route, { sessionId: id });
  assert.equal(payload.ok, true);
  assert.ok(payload.sizeKB <= 4, `sizeKB=${payload.sizeKB} 应只算真实文件`);
});
