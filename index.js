/**
 * Host half of「移出会话」.
 *
 * 注册一条 POST /api/session.move-out 路由，把指定会话的目录：
 *   $DSH_HOME/sessions/<工作区桶>/<session-id>/          （默认 $DSH_HOME = ~/.dsh）
 * 移动到：
 *   $DSH_HOME/sessions-trash/<工作区桶>/<session-id>/    （目录名保持不变）
 * 并往 sessions-trash/manifest.csv 追加一行（时间 / id / 标题 / 原路径），
 * 供手动管理时辨认。只移动、不删除，也没有恢复入口——想找回手动 mv 回去即可。
 *
 * 活会话（本进程里还开着的）一律拒绝：搬走目录会让它的持久化写入 ENOENT。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

/**
 * cordis 要求**先声明依赖**才能访问对应服务；
 * 不声明就 `ctx.connection` / `Reflect.get(ctx,'connection')` 会直接抛
 * "cannot get property ... without inject"（第一次就是这么挂的）。
 *
 * sessions 用来判断"这个会话在宿主进程里还是活的吗"——见下方 `isLive`。
 */
export const inject = ['connection', 'sessions'];

const ROUTE = '/api/session.move-out';
/**
 * 会话 id 只做"安全文件名"校验：真实 id 的形状不止一种
 * （裸 uuid、`session-<uuid>`、`session-<n>`、`<agent>-session-<uuid>`），
 * 拿 id 形状当业务白名单会把合法会话挡在外面。是否真实存在交给 findSessionDir。
 */
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** 会话正文文件名：v0 是 session.jsonl，v1+ 是 session.vN.jsonl，均可带 .zstd。 */
const SESSION_FILE = /^session(?:\.v[1-9]\d*)?\.jsonl(\.zstd)?$/;

/** 与 dsh 自身一致的 home 解析：$DSH_HOME 优先，其次 ~/.dsh。 */
const dshHome = () => {
  const configured = process.env.DSH_HOME?.trim();
  return configured ? path.resolve(configured) : path.join(os.homedir(), '.dsh');
};
const sessionsRoot = () => path.join(dshHome(), 'sessions');
const trashRoot = () => path.join(dshHome(), 'sessions-trash');

/**
 * 在会话根目录下按 id 找会话目录。
 * @param sessionId - 会话 id。
 * @returns 会话目录、所属工作区桶与是否为符号链接；找不到返回 null。
 */
function findSessionDir(sessionId) {
  let buckets;
  try {
    buckets = fs.readdirSync(sessionsRoot(), { withFileTypes: true });
  } catch {
    return null;
  }
  let symlinkHit = null;
  for (const bucket of buckets) {
    if (!bucket.isDirectory()) continue;
    const dir = path.join(sessionsRoot(), bucket.name, sessionId);
    let files;
    try {
      const stat = fs.lstatSync(dir);
      // 符号链接只搬链接本身、真实数据不动：记下来，若同一 id 另有真实目录则优先用真实的。
      if (stat.isSymbolicLink()) {
        symlinkHit ??= { dir, bucket: bucket.name, symlink: true };
        continue;
      }
      if (!stat.isDirectory()) continue;
      files = fs.readdirSync(dir);
    } catch {
      continue;
    }
    if (files.some((f) => SESSION_FILE.test(f))) return { dir, bucket: bucket.name, symlink: false };
  }
  return symlinkHit;
}

/**
 * 目录内普通文件的字节数。
 * 只算普通文件：软链接按目标大小算会虚报（实测 3KB 真实内容报成 8KB），
 * 而且会话目录将来可能放附件。统计失败按 0 处理，不影响移出。
 */
function dirSize(dir) {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const p = path.join(dir, entry.name);
    try {
      if (entry.isDirectory()) total += dirSize(p);
      else if (entry.isFile()) total += fs.statSync(p).size;
    } catch {
      /* 忽略统计失败 */
    }
  }
  return total;
}

/**
 * CSV 单元格转义。
 * 除了引号/换行，还要挡住以 `= + - @` 开头的公式：引号并不能阻止 Excel 求值。
 */
function cell(value) {
  let text = String(value ?? '').replace(/[\r\n]+/g, ' ');
  if (/^[=+\-@\t]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

/** 本地时间 + 时区偏移，例如 2026-11-22T16:42:09+08:00（清单是给人看的）。 */
function localStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const abs = Math.abs(offset);
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

/**
 * 追加一行清单；首次创建时写表头。
 * @param row - 清单字段。
 */
function appendManifest(row) {
  const file = path.join(trashRoot(), 'manifest.csv');
  const exists = fs.existsSync(file);
  const line = [row.time, row.sessionId, row.title, row.bucket, row.sizeKB, row.movedTo]
    .map(cell)
    .join(',');
  if (!exists) {
    fs.writeFileSync(file, 'time,sessionId,title,bucket,sizeKB,movedTo\n' + line + '\n');
    return;
  }
  fs.appendFileSync(file, line + '\n');
}

/**
 * 执行一次移出。
 * @param sessionId - 目标会话 id。
 * @param title - 界面上的标题，仅用于清单。
 * @returns 结果对象，失败带原因。
 */
function moveOut(sessionId, title) {
  if (typeof sessionId !== 'string' || !SAFE_SEGMENT.test(sessionId)) {
    return { ok: false, status: 400, error: `会话 id 不合法：${String(sessionId).slice(0, 60)}` };
  }
  const found = findSessionDir(sessionId);
  if (!found) return { ok: false, status: 404, error: `在 ${sessionsRoot()} 下找不到这个会话（可能已被移走）` };
  if (found.symlink) {
    return { ok: false, status: 400, error: '这个会话是符号链接，拒绝移动（真实数据不在会话目录里）' };
  }

  const dest = path.join(trashRoot(), found.bucket, sessionId);
  if (fs.existsSync(dest)) {
    return { ok: false, status: 409, error: '目标已存在，未覆盖（可先把 trash 里的旧副本挪走再试）' };
  }
  let sizeKB = 0;
  try {
    sizeKB = Math.round(dirSize(found.dir) / 1024);
  } catch {
    /* 统计失败不影响移出 */
  }

  const parent = path.dirname(dest);
  const createdParent = !fs.existsSync(parent);
  try {
    fs.mkdirSync(parent, { recursive: true });
    fs.renameSync(found.dir, dest);
  } catch (error) {
    // 失败时回收本次新建的空 bucket，避免 trash 里留下空目录。
    if (createdParent) {
      try {
        fs.rmdirSync(parent);
      } catch {
        /* 非空或已被别人用掉，留着即可 */
      }
    }
    return { ok: false, status: 500, error: `移动失败：${error?.message ?? error}` };
  }
  try {
    appendManifest({
      time: localStamp(),
      // 按码点截断：slice 按 UTF-16 码元切会切坏 emoji。
      title: typeof title === 'string' ? Array.from(title).slice(0, 120).join('') : '',
      sessionId,
      bucket: found.bucket,
      sizeKB,
      movedTo: dest,
    });
  } catch (error) {
    // 移动已完成，清单失败不算失败，但要如实报告
    return { ok: true, movedTo: dest, bucket: found.bucket, sizeKB, warning: `清单写入失败：${error?.message ?? error}` };
  }
  return { ok: true, movedTo: dest, bucket: found.bucket, sizeKB };
}

/** 从请求体读 JSON（容错）。 */
async function readBody(request) {
  try {
    const text = await request.text();
    if (!text) return {};
    return JSON.parse(text);
  } catch {
    return {};
  }
}

const json = (status, payload) =>
  new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });

/** 取 connection 服务：优先属性访问（第一方写法），失败再退回 ctx.get。 */
function connectionOf(ctx) {
  try {
    const direct = Reflect.get(ctx, 'connection');
    if (direct) return direct;
  } catch {
    /* 未注入时属性访问会抛，走下面的退路 */
  }
  try {
    return typeof ctx.get === 'function' ? ctx.get('connection') : undefined;
  } catch {
    return undefined;
  }
}

/** 日志容错：logger 走代理，取不到时静默（不影响主流程）。 */
function log(ctx, level, message) {
  try {
    ctx.logger?.[level]?.(message);
  } catch {
    /* 没有 logger 就算了 */
  }
}

/**
 * 通知所有客户端：这个会话已经不在列表里了。
 *
 * 用的是官方在会话被销毁时发的同一个事件——客户端侧由
 * `ctx.remote.$on("api-session/removed", …)` 接住并调用 `handleSessionRemoved`，
 * 于是侧边栏那一行立刻消失，不用等下一次列表拉取。
 *
 * 即使恰有一次列表拉取在途，客户端也会把 remove mutation 重放到旧基线之上
 * （`mutations.reduce(applyMutation, baseline)`），所以不需要客户端补拉。
 */
function announceRemoved(ctx, sessionId) {
  try {
    if (typeof ctx.emit === 'function') ctx.emit('api-session/removed', sessionId);
  } catch {
    /* 事件通道不可用：客户端那边的 refresh 兜底 */
  }
}

/**
 * 这个会话在宿主进程里还"活着"吗？
 *
 * 为什么要问：活会话（这次进程里被打开/创建过的）的持久化写入是**按路径重新打开**的
 * （`appendLines` → `open(path, "a")`，只有 materialize 才 mkdir）。目录被搬走之后，
 * 下一次落盘直接 ENOENT，而模型请求前的检查点是 fail-closed —— 用户的下一条消息发不出去，
 * 之后的写入只在内存里，重启即丢。
 *
 * 框架也没给第三方插件"驱逐活会话"的公开接口（`dispose()` 挂在创建者独占的 `AgentHandle` 上，
 * `detach(id)` 是 session store 私有的），所以这里只能**拒绝**，不能"先搬再提示重启"。
 *
 * 注意：`ctx.sessions` 只覆盖本进程。同一会话若在另一个 dsh 进程里开着，这里会返回 false，
 * 跨进程的情况无法在此判定，只能靠文档提醒"别在多个 dsh 里同时打开同一会话"。
 */
function isLive(ctx, sessionId) {
  try {
    return ctx.sessions?.get?.(sessionId) !== undefined;
  } catch {
    return false;
  }
}

/**
 * Host 半包入口：注册路由。
 * @param ctx - Host 上下文。
 */
export function apply(ctx) {
  const connection = connectionOf(ctx);
  if (!connection?.fetch?.register) {
    log(ctx, 'warn', '[session-move-out] 没有 connection.fetch，路由未注册');
    return;
  }
  ctx.effect(
    () =>
      connection.fetch.register({
        path: ROUTE,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          const body = await readBody(request);
          if (body === null || typeof body !== 'object' || Array.isArray(body)) {
            return json(400, { ok: false, error: '请求体必须是 JSON 对象' });
          }
          try {
            // 活会话必须先停：搬走目录会打断它按路径重开的持久化写入（见 isLive 注释）。
            if (isLive(ctx, body.sessionId)) {
              return json(409, { ok: false, error: '会话仍活跃，先关掉它或重启 dsh web 再移出' });
            }
            const result = moveOut(body.sessionId, body.title);
            if (!result.ok) {
              log(ctx, 'warn', `[session-move-out] 未移出 ${String(body.sessionId)}：${result.error}`);
              return json(result.status ?? 500, { ok: false, error: result.error });
            }
            log(ctx, 'info', `[session-move-out] 已移出 ${body.sessionId} -> ${result.movedTo}`);
            announceRemoved(ctx, body.sessionId);
            return json(200, result);
          } catch (error) {
            return json(500, { ok: false, error: `未预期错误：${error?.message ?? error}` });
          }
        },
      }),
    'session-move-out: route',
  );
}
