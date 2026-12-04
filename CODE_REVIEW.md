# 「移出会话」插件代码审查

> 2026-11-22 修复记录：v1.1.0 已修 P0（活会话改为 409 拒绝）、P1（id 白名单、`$DSH_HOME`），以及 P2 中的清单语义、软链接、v0 文件名、客户端收尾、元数据与 `engines.dsh`。
> 本报告保留为修复前的审查快照；改动说明与回滚见 [README.md](README.md)。

- 日期：2026-11-22
- 审查对象：`dsh-session-move-out/`（`index.js` 251 行 host、`client.js` 209 行 web client、`package.json`、`cordis.patch.yml`）
- 对照版本：DSH `0.2.2-rc.1`（`/opt/homebrew/lib/node_modules/@deepseek-ai/dsh`）
- 方式：四路并行审查（host 正确性 / client 契约 / 打包加载与版本漂移 / 假 HOME 实测），交叉复核证据后汇总。**未修改任何插件文件。**
- 结论一句话：**插件是活的、主通路可靠，但「对活会话也能移出」是一个会打断持久化并丢消息的 blocker；其次是 id 白名单钉死和硬编码 `~/.dsh`。**

## 严重度总表

| # | 级别 | 问题 | 位置 |
|---|---|---|---|
| 1 | **P0 blocker** | 活会话照搬：下一次落盘 ENOENT，后续消息丢失 | `index.js:206-212,233-241` |
| 2 | P1 high | id 白名单只认 `session-<uuid>`：本机 22/150 会话点了必 400 | `index.js:26,103` |
| 3 | P1 high（当前未触发） | 硬编码 `~/.dsh`，忽略 `$DSH_HOME` / 配置的持久化根 | `index.js:30-31` |
| 4 | P2 medium | 清单：时间是无标记 UTC；写失败仍返回成功；公式注入 | `index.js:75-77,86-93,123,125` |
| 5 | P2 medium | 成功收尾押在两次 refresh 后才关菜单；迟到 dismiss 会关掉别的菜单 | `client.js:53-66,135-136` |
| 6 | P2 medium | 错误文本塞进菜单 label，被 ellipsis；`warning` 被丢弃 | `client.js:97-100,143-148` |
| 7 | P2 medium | 软链接会话目录“移出成功”，真实数据原地不动 | `index.js:50,117` |
| 8 | P2 medium | host 缺 `connection.fetch` 时静默降级，client 照旧装菜单 → 点两次 404 | `index.js:219-223` |
| 9 | P2 medium | 不识别规范 v0 文件名 `session.jsonl`；接受 `.v0`/前导零 | `index.js:28` |
| 10 | P2 low | `package.json.meta` 无人读 + `exports` 挡住 `package.json`/`locale` → 列表只显示包名 | `package.json:7-14` |
| 11 | P2 low | 无 `engines.dsh` / peer 依赖，升级无任何预警闸门 | `package.json:15-22` |
| 12 | P3 | 见下方清单（空目录残留、EXDEV、幂等、权限误报等 12 条） | — |

## P0：活会话被移走 = 当场打断持久化，后续消息丢失

`isLive()` 的结果只用于给前端换一句文案，**移动照做**（`index.js:233-241`）。而框架侧：

1. 活会话的事件由 JSONL 后端**每次按 root+cwd+id 重新拼路径、`open(path,'a')` 追加**，追加路径**不 mkdir**：
   `dsh-session-persistence-jsonl/lib/index.js:3307-3310`；`mkdir` 只出现在 `materialize`（:3215-3226）和拿锁（:672-674）。
2. 目录被 `rename` 走后，下一次 drain 就是 **ENOENT**，事件按注释回退进内存缓冲并 `drainPaused = true`（:207-222）；
   不会写进 trash，也不会在原位重建目录。
3. 落盘检查点在模型请求前 `await ctx.sessions.flush(session)`，失败 **fail-closed**：
   `dsh-session-checkpoint-policy/lib/index.js:26-31` + `dsh-session/lib/index.js:1967-1985`。

**用户看到什么**：点两次 → 菜单变成“已移出 · 该会话仍活跃，重启 dsh web 后消失”，行还在。下一条消息发不出去（报 ENOENT），
之后写过的内容只存在于内存，重启 dsh 即消失。trash 里只有移出前的历史，违反“只移动、不删除”的承诺。

**加重项**：`ctx.sessions.get()` 只查本进程。若同时开着第二个 dsh（web/electron/acp）在用同一会话，这里得到 `undefined`，
会被当冷会话移走、还会广播 `api-session/removed`，另一个进程随后写盘同样 ENOENT，而界面上没有任何提示。

**修法**：`live` 时直接拒绝（409 + 明确文案），client 不再有“成功但仍在”的第三态；跨进程无法判定时，至少在文档/提示里说明
“同一会话不要在多个 dsh 里同时打开”。若将来真要支持移出活会话，得先有公开的停用/驱逐接口，并在移动前 drain+close。

## P1：id 白名单把真实会话挡在外面

`SESSION_ID = /^session-[0-9a-fA-F-]{36}$/`（`index.js:26`）假设 id 恒为 `session-` + 36 字符。

- 本机 `~/.dsh/sessions` 150 个会话里 **22 个是裸 uuid**（如 `387e0f19-a175-4840-a063-c6a5b7c5c73d`，11 月还在写）；
  `listSessionDirs()` 不过滤名字（`dsh-session-persistence-jsonl/lib/index.js:3528-3536`），所以它们会出现在侧栏。
- id 生成还在分化：`session-${counter}`（`dsh-session/lib/types/index.js:968`）、`${id}-session-<uuid>`
  （`dsh-agent-loop/lib/index.js:1350`）都不匹配。
- 后果：这些会话点两次只得到 `400 会话 id 不合法：…`，永远移不出去，且把内部 id 甩在界面上。

**修法**：形状校验只做**路径安全**（如 `/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/`，拒绝 `.`/`..`），
“这个 id 是否真实存在/属于当前桶”交给已有的 `findSessionDir()` 或 `sessionPersistence` 解析。

## P1：路径写死 `~/.dsh`

`index.js:30-31` 用 `os.homedir()` 拼 `~/.dsh/sessions`；框架的会话根是 `dshHomePath('sessions')`
（`dsh-base/cordis.patch.yml:141`），`$DSH_HOME` 优先级高于 `~/.dsh`（`dsh-home-paths/lib/index.js:100-138`）。

后果：一旦设置 `DSH_HOME`（或配置覆盖持久化 root），所有操作都报“找不到这个会话”，trash 还会落到另一个 home 下，目录分裂。
当前部署未触发，属于潜在雷。

**修法**：根路径按 `process.env.DSH_HOME || join(homedir(), '.dsh')` 解析；更稳的是从 `ctx.sessionPersistence` 解析出的会话位置反推，
trash 放在同一 home 下。

## P2：清单（manifest.csv）的三种失真

1. **时间**：`toISOString().slice(0,19)` 是 UTC 但无 `Z`/偏移（`index.js:123`）。实测本机 `2026-11-22 08:42` 对应本地 16:42。
   事后按“我记得几点移的”找会对不上。
2. **失败仍算成功**：清单写失败返回 `{ok:true, warning}`（`index.js:130-133`），HTTP 200；客户端只读 `ok`，`warning` 丢弃
   （`client.js:97-100`）。结果是文件搬走了、清单少一行，用户完全无感。
3. **CSV 公式注入 + 截断**：`cell()` 只转义引号/换行，`=cmd|...` 开头仍会被 Excel 当公式；`title.slice(0,120)` 是 UTF-16 码元，
   正好切在 emoji 代理对中间会写出 U+FFFD。首次建文件用 `writeFileSync`（截断写），`existsSync` 与写之间有覆盖窗口。

**修法**：时间写 `new Date().toISOString()`（带 Z）或本地时间 + offset；公式首字符 `= + - @ \t \r` 前加 `'`；
标题用 `Array.from(title).slice(0,120).join('')`；统一 `appendFile`/`open('a')` 并处理表头。

## P2：client 的收尾与错误呈现

- **关菜单被 refresh 拖住**：`await refreshBaseline()`（两次 `session.list`，无超时）排在 `openState[1](false)` 前面
  （`client.js:135-136`）。列表慢时菜单长时间停在“正在移出…”，项是 disabled 的。行其实早被 `api-session/removed` 删掉了。
- **两次 refresh 是无效功**：`handleSessionRemoved` 会 `recordMutation({kind:'remove'})`，在途拉取的结果会经过
  `mutations.reduce(applyMutation, baseline)` 重放（`dsh-api-session-controller/lib/client.js:3269-3309,3432-3437`），
  旧基线带回来的行会被再次删掉。refreshed 一次都非必需，两次纯属多两次全量 list。
- **迟到的 dismiss 会关掉别的菜单**：`openState[1]` 最终是浮层单例的全局 close；组件卸载后 promise 才落定，就会关掉用户
  之后打开的另一个会话菜单。应在 await 前关、或用 ref 确认实例仍挂着。
- **错误塞进 label**：`.itemLabel` 是 `nowrap + ellipsis`，409 的完整目标路径必然被截断；`HTTP 200` 但非 JSON 时只显示
  `HTTP 200`（误导）；`Failed to fetch` 原样显示；`warning` 不展示。建议改 toast/通知通道，菜单行只留短标签。

## P2：其他

- **软链接会话目录**：`statSync` 跟随链接（`index.js:50`），`renameSync` 只搬链接本身。结果是返回成功、清单记“已移动”、
  会话从列表消失，但真实数据原地不动（实测：`200 sizeKB:0`，trash 项是 symlink，源文件仍在）。应 `lstat` 并拒绝链接。
- **静默降级**：拿不到 `connection.fetch` 时只 `warn` 后 `return`（`index.js:219-223`），client 仍无条件注册菜单；
  将来契约漂移会变成“按钮在、点了 404”。应让插件加载失败（进入启动审计）。
- **v0 文件名**：规范里 v0 就是 `session.jsonl`（`dsh-session-format/lib/index.js:467-474`），当前正则只认 `session.vN.jsonl`；
  本机 150 个都是 v4，暂无实例，但属于潜在 404。
- **显示元数据**：`package.json.meta` 不被读取，展示名走 `locale/<lang>.json` 的 `meta.*`；而 `exports` 只有 `.` 和 `./client`，
  `readPluginMeta` 解析 `<pkg>/package.json` 会 `ERR_PACKAGE_PATH_NOT_EXPORTED`。净效果：插件列表显示 `@local/dsh-session-move-out`。
  修法：加 `locale/zh.json`、`locale/en.json`，`exports` 补 `"./package.json"` 与 `"./locale/*.json"`。
- **升级无闸门**：没有 `engines.dsh` / `peerDependencies`，`unmetRequirements()` 直接放行（`dsh-app-boot/lib/index.js:1097-1129`）。
  下次 breaking change 只会在运行时静默失效。

## P3 清单

| 问题 | 位置 | 影响 |
|---|---|---|
| `mkdirSync` 在 `rename` 的 try 之外，失败留空 bucket | `index.js:115-120` | trash 里多空目录 |
| 只有 `renameSync`，跨卷 `EXDEV` 直接 500 | `index.js:116-119` | trash 在别的卷时功能全灭 |
| 手动还原后再移出永久 409（dest 存在即拒） | `index.js:110-111` | 只能手动删 trash 副本 |
| 双 bucket 同名 id 会连移两份（第二次仍 200） | `index.js:38-58` | 误移 |
| 权限错误（EACCES）被报成 404“可能已被移走” | `index.js:41-44,107` | 误导排查 |
| JSON `null` body → 500 `Cannot read properties of null` | `index.js:138-146,233` | 状态码语义 |
| `dirSize` 计入软链目标、静默吞不可读目录、同步递归阻塞 host | `index.js:61-72` | 统计失真；当前数据下影响小 |
| 条件调用 `useMenuOpenState()`（Hooks 规则违例，今天不炸） | `client.js:114-115` | 未来契约变化时以 hooks 数量错误爆掉 |
| 降级按钮是死代码（primitives 是前端 seed 模块，恒可 require），且没声明依赖 | `client.js:23-28,163-184` | 维护误导；若真走到则缺 role/aria/disabled |
| 图标候选 3/4 不存在，最终用的是 Archive 同款图标（又配 danger 红） | `client.js:69-82` | 与“归档”混淆 |
| 注释说“排在归档之后”，实际外部 slot 行永远在 Archive(footer) 之前；order 只决定外部行间顺序 | `client.js:5,201` | 注释误导；实际位置在 copy-id 之后、归档之前 |
| 只对成功记日志，400/404/409 静默；无 README/测试 | `index.js:235` 等 | 排查/回归成本 |

## 已核实无问题（不用改）

- **安装是活的**：今天 16:42 还成功移出过两个会话（`manifest.csv` 最后两行，UTC 08:42），说明 host 路由、client 菜单、
  “点两次确认”、slot `sidebar.workspaces.session.menu.item` 全部在 `0.2.2-rc.1` 上正常。
- **接口未漂移**：`connection.fetch.register({path,methods,requestBody,fetch})`、`'buffered'`、`ctx.effect`、`inject`、
  `sessions.get/list`、`sessions.refresh()`、`api-session/removed` 转发白名单、`MenuItemButton` 的 props 都仍是当前契约。
- **安全边界**：exact fetch route 要求 owner principal，并做 Host/Origin/`Sec-Fetch-Site` 校验（`connection/lib/index.js:240-247,833`），
  跨站请求进不来；`../` 已被正则拦住（实测 400）。
- **`MenuItemButton` 参数逐字匹配**：`children/icon/danger/separatorBefore/disabled/onSelect` 全支持，内部渲染
  `type="button" role="menuitem"`；`primitives` 来自前端 `staticModules` seed，`require` 必中。
- **`api-session/removed` 用法可行**：在转发 allowlist 里，客户端绑到 `handleSessionRemoved`，只改内存态，无持久副作用；
  事件只对冷会话发，语义是“借用”，将来上游收紧转发策略时需要重看。
- **client 无需构建**：`exports['./client']` 直指源码，host 端 `readFileSync` 拼进 bundle；改 client 由 HMR 推送，改 host 才要重启。
- **manifest/trash 一致**：58 行数据 / 58 个目录，`movedTo` 都存在，无重复、无孤儿。
- **同卷 rename 原子**：不会出现“搬了一半的会话”。

## 建议修复顺序

1. **P0**：host 在 `isLive` 为真时返回 409 拒绝；client 删掉 `live` 成功态，改成错误提示；文档注明多进程共享会话的风险。
2. **P1**：id 校验改成安全文件名白名单；根路径改 `$DSH_HOME` 感知。
3. **P2**：清单时间/失败语义/公式转义；client 成功后立刻关菜单、refresh 改 fire-and-forget、错误走 toast、展示 `warning`。
4. **P2**：拒绝软链接；v0 文件名；加载失败要响；补 `engines.dsh` 与 `locale`。
5. **P3**：清理项，顺手改。
6. 加一条 `node --test`：`cell()` / id 校验 / manifest 追加（可脱离宿主跑）；这次实测用的假 HOME 桩可以直接改成测试。

## 未验证 / 需要你判断

- 22 个裸 uuid 会话是否真的显示在侧栏（代码上会，需肉眼确认一眼）。
- 是否会有第二个 dsh 进程共用 `~/.dsh`（沙箱里无法枚举进程）。
- 真实 GUI 里的菜单宽度/截断、活会话的实际报错文案（本次未启动服务，未做真机点击）。
- 修 P0 的产品选择：直接拒绝（推荐）／先停会话再移出／只允许“归档”而不移文件。
