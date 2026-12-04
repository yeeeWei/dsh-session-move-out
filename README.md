# dsh-session-move-out

把 DSH（DeepSeek Harness）的会话从列表里「移出」到回收目录，而不是删掉。

在会话行的 `…` 菜单里加一项「移出会话」：点两次确认后，会话目录从
`$DSH_HOME/sessions/<工作区桶>/<id>/` 移动到 `$DSH_HOME/sessions-trash/<工作区桶>/<id>/`，
并在 `sessions-trash/manifest.csv` 里追加一行记录。**只移动、不删除**，插件本身不提供恢复入口，
想拿回来手动 `mv` 回去即可。

## 安装

目前还没有发布到 npm，从源码安装：

```sh
git clone https://github.com/yeeeWei/dsh-session-move-out.git
cd dsh-session-move-out
dsh plugin --profile web add link:"$PWD"
```

装完重启 `dsh web` 生效。`--profile` 换成你实际在用的 profile 名字（默认 `web`）。

## 行为与限制

- **点两次确认**：第一次点变成「再点一次确认移出」，第二次才发请求；失败时菜单不关，可以直接重试。
- **活会话一律拒绝（409）**：当前进程里还开着的会话不会被移走。原因是持久化写入每次都按路径重新打开文件，目录被挪走后下一次落盘会 `ENOENT`，后续消息只留在内存里。要移出当前会话，先关掉它（或重启 `dsh web`）。
- **符号链接拒绝（400）**：`rename` 只会搬链接本身，真实数据不会跟着走。
- **跨卷会失败**：只用 `rename`，没有复制回退；`sessions-trash` 必须和 `sessions` 在同一个卷上。
- **id 不做形状过滤**：裸 uuid、`session-<uuid>`、`session-<n>`、`<agent>-session-<uuid>` 都接受，只做路径安全校验（`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`），是否存在交给磁盘判断。
- **清单时间**：本地时间带时区偏移（如 `2026-11-22T16:42:09+08:00`）。v1.0.0 写下的旧行是未标记的 UTC。
- **清单写失败**：文件已经移动，返回 200 + `warning`，失败原因打到浏览器控制台；不会假装失败。

## 兼容性

- DSH `>= 0.2.0-rc.1 < 0.3.0`（写在 `engines.dsh` 里，版本不符时插件管理器会先拦一下）。
- Node.js `>= 20`。
- 目前只在 macOS 上实测过，Windows 与 Linux 未验证。已知的跨平台风险：`rename` 跨卷失败、大小写敏感文件系统上的 id 冲突、Windows 保留名目录。

## 开发

```sh
node --test test/*.test.mjs
```

测试用假的 `HOME` + `DSH_HOME` 跑真实路由，覆盖路径穿越、裸 uuid、`session-<n>`、v0 文件名、活会话 409、目标已存在、符号链接、CSV 公式/引号/换行、本地时间偏移、大小统计跳过软链接。

改 `client.js` 由 client HMR 推送，刷新页面即可；改 `index.js` / `package.json` / `locale` 需要重启 `dsh web`。

## 许可

[MIT](LICENSE)
