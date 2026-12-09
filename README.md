# 美国安全投票地图 — 独立部署版

Muse 里做的投票站带后端保存，没法直接分享出公开链接，所以这里是
从零重建的独立版：同样的行为（美国地图投票、一平台账号一票、投完
锁定、Facebook 登录核对），可以部署到 Railway 拿公开域名，再回 Meta
后台填域名接通 Facebook 登录。

- 前端：`public/index.html`（美国地图 + 州列表兜底 + 投票 + 榜单）
- 后端：`server.js`（Node.js + Express，`PORT` 环境变量）
- 数据库：`DATABASE_URL` 存在时用 Postgres（Railway 一键 Postgres），
  不存在时用本地 SQLite 文件（`./data/votes.db`，先试 better-sqlite3，
  再试 Node 内置 `node:sqlite`，都没有才用 `data/votes.json` 兜底）
- 一票锁定：数据库 `UNIQUE(platform, account_key)` 约束；**没有**
  修改、撤回接口
- Facebook App ID：`1177882588071498`（默认写在代码里，可用环境变量
  `FACEBOOK_APP_ID` 覆盖）；App Secret 只从环境变量
  `FACEBOOK_APP_SECRET` 读，**绝不写进代码、绝不打印进日志**

## 本地试跑

```bash
cd deploy
npm install
npm start          # 打开 http://localhost:3000
```

本地用 SQLite 文件，不用配数据库。想测 Facebook 真实登录，需要先在
Meta 后台把 `localhost` 加进允许的网域（仅开发调试用），并设置
`FACEBOOK_APP_SECRET`。

## 部署到 Railway 免费版（不用绑卡）

Railway 免费版：$0/月、每月 $5 额度、不用信用卡，服务闲置 5–10 分钟
后休眠、下次请求时唤醒；一个项目最多 3 个服务。投票站这种偶尔有人
投的站够用。

1. **把代码推到 GitHub**：新建一个仓库，把本目录（`deploy/` 里的全部
   文件）推上去。不要提交 `node_modules/` 和 `data/`（已有
   `.gitignore`）；不要提交任何 `.env` 和 App Secret。
2. **Railway 新建项目**：登录 railway.app → New Project → Deploy from
   GitHub repo → 选这个仓库。Railway 会自动识别 Node，`npm install`
   后跑 `npm start`（`railway.json` 已配好健康检查 `/health`）。
3. **加数据库**：项目里 New → Database → Add PostgreSQL。Railway 会
   自动把 `DATABASE_URL` 注入到应用服务里，不用手动填。
4. **设环境变量**：在应用服务的 Variables 里加：
   - `FACEBOOK_APP_ID=1177882588071498`
   - `FACEBOOK_APP_SECRET=` ← 从 Meta 应用「应用设置 → 基本设置」里
     复制，**只贴进 Railway 的变量框，绝不要发进聊天、不要写进代码**
5. **生成公开域名**：应用服务 → Settings → Networking → Generate
   Domain，得到类似这样的地址：

   `https://us-safety-voting-xxxx.up.railway.app`

   把 `xxxx` 那串记下来，域名就是 `us-safety-voting-xxxx.up.railway.app`
   （只取主机名，不带 `https://`、不带路径）。
6. 打开这个地址试一票：TikTok 填账号名投一次，再用同名换个大小写
   重投，应被拒绝、原票不变。

## 回 Meta 后台填域名（拿上面那个域名，假设叫 YOUR-DOMAIN）

在 developers.facebook.com 打开应用「美国安全投票」：

| 位置 | 填什么 |
| --- | --- |
| 应用设置 → 基本设置 → 应用域名 | `YOUR-DOMAIN` |
| 用例 → Facebook 登录 → 定制 → 设置 → JavaScript SDK 允许使用的网域 | `YOUR-DOMAIN` |
| 同一页 → 有效 OAuth 跳转 URI | `https://YOUR-DOMAIN/`（JS SDK 弹窗登录主要用上面两项；跳转 URI 填首页即可） |
| 同一页 → 使用 JavaScript SDK 登录 | 切成「是」，再点右下角「保存更改」 |

例如域名是 `us-safety-voting-xxxx.up.railway.app`，上面三处就填这个
（跳转 URI 填 `https://us-safety-voting-xxxx.up.railway.app/`）。

填好保存后，用能打开 Facebook 的网络打开投票站，点「用 Facebook
登录」试一票。注意两点限制：

- **开发模式只能你自己登**：应用现在是开发模式，只有应用里有角色
  的人能用 Facebook 登录。给陌生人公开投票，还要过「公司验证」和
  「应用审核」——公司验证要的是注册过的公司，个人身份证过不了；
  没有公司的话，公开版要改走 Google 登录那条路。
- **网络要能打开 Facebook**：页面要从 `connect.facebook.net` 加载
  登录组件，中国大陆直连打不开时按钮会等 20 秒后报错提示，不会再
  无限转圈。

## API（一览）

- `GET /health` — `{ ok: true, db: "postgres" | "sqlite (...)" | "json-file" }`
- `GET /api/auth-config` — `{ facebookAppId, facebookReady }`
- `GET /api/results?view=all|tiktok|x|facebook|youtube` — 每州 safe/danger
  票数 + 各平台票数合计
- `POST /api/vote` — `{ platform, state, choice, accountName?, accessToken? }`
  Facebook 必须带 `accessToken`，否则 401；重复投票 409 `already_voted`
- `GET /api/my-ballot?platform=…&accountName=…`（Facebook 用 `accessToken`）
- `POST /api/verify-facebook` — `{ accessToken }` → `{ id, name }`

## 本地实测结果（2026-12-09，SQLite）

- 首票成功：TikTok `@TestUser` 投 CA「最安全」→ 200
- 同账号换大小写/空格重投 → 409 `already_voted`，原票仍是 CA「最安全」
- 同名在 X 上投票 → 成功（各平台各算各的，不跨平台去重）
- YouTube 填名投票 → 成功，`verified=false`
- Facebook 不带 token 投票 → 401 拒绝；带假 token → 拒绝（本地未配
  `FACEBOOK_APP_SECRET`，服务端直接报未配置）
- `GET /api/results?view=all` → 合计 3 票：CA 安全 1、TX 危险 1、NY 危险 1
- `view=tiktok` 只统计 TikTok 的票
- 无效州 / 无效选项 → 400
- 地图边界数据源（GitHub raw 的 us-states.json）实测可达，52 个州级图形

未测到的部分：

- **Postgres 路径**：本地没有 Postgres，只测了 SQLite；Railway 上加了
  Postgres 后，首次打开 `/health` 应显示 `db: "postgres"`，再按上面
  第 6 步重测一遍一票锁定。
- **真实 Facebook 登录全程**：需要真实 token + `FACEBOOK_APP_SECRET`，
  本地没有配，沙盒也连不上 Facebook；部署后按上面 Meta 步骤填好域名
  再用自己的 Facebook 号实测。
