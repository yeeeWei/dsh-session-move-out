# 移出会话 · `@local/dsh-session-move-out`

在侧边栏会话行的 `…` 菜单里加一项「移出会话」：把该会话目录从
`$DSH_HOME/sessions/<工作区桶>/<id>/` 挪到 `$DSH_HOME/sessions-trash/<工作区桶>/<id>/`，
并往 `sessions-trash/manifest.csv` 追加一行。**只移动、不删除**，没有恢复入口——想找回手动 `mv` 回去即可。

## 行为与边界

- **点两次确认**：第一次点变「再点一次确认移出」，第二次才发请求；失败时菜单不关，可以直接重试。
- **活会话一律拒绝（409）**：本进程里还开着的会话不搬。持久化写入是每次按路径重新打开文件的，
  目录被搬走后下一次落盘 ENOENT，模型请求前的检查点会 fail-closed，后续消息只留在内存里。
  要移出当前会话，先关掉它（或重启 dsh web）再点。
- **符号链接拒绝（400）**：`rename` 只会搬链接本身，真实数据不会跟着走。
- **跨卷会失败**：只有 `rename`，没有复制回退；`sessions-trash` 要和 `sessions` 在同一个卷。
- **id 不按形状过滤**：裸 uuid、`session-<uuid>`、`session-<n>`、`<agent>-session-<uuid>` 都接受，
  只做路径安全校验（`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`），是否存在交给磁盘。
- **清单时间**：本地时间 + 时区偏移（如 `2026-11-22T16:42:09+08:00`）。v1.0.0 写下的旧行是无标记 UTC。
- **清单失败**：文件已经搬走，返回 200 + `warning`，客户端把原因打到控制台；不会假装失败。

## 安装与生效

web profile 已用 `link:` 引用本目录（见 `~/.dsh/profiles/web/package.json`），**不要移动/改名/删除本目录**。

- 改 `client.js`：由 client HMR 推送，刷新页面即可。
- 改 `index.js` / `package.json` / `locale`：需要重启 `dsh web` 才生效。
- 新增了 `engines.dsh`（`>=0.2.0-rc.1 <0.3.0-0`）：DSH 升到 0.3 时插件管理器会先拦一下，而不是运行时静默失效。

## 测试

```sh
node --test test/*.test.mjs
```

测试用假 `HOME` + 假 `DSH_HOME` 跑真实路由，覆盖：路径穿越、裸 uuid、`session-<n>`、v0 文件名、
活会话 409、目标已存在、符号链接、CSV 公式/引号/换行、本地时间偏移、大小统计跳过软链接。

## 回滚

改动前的四个文件（`index.js` / `client.js` / `package.json` / `cordis.patch.yml`）在
`_scratch/session-move-out-backup-<时间戳>/`。拷回本目录后重启 `dsh web` 即可回到 v1.0.0。
