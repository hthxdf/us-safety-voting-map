# 美国安全投票地图 — 独立部署版

Muse 里做的投票站带后端保存，没法直接分享出公开链接，所以这里是
从零重建的独立版：同样的行为（美国地图投票、每平台账号两票、投完
锁定、Facebook 登录核对），可以部署到 Railway 拿公开域名，再回 Meta
后台填域名接通 Facebook 登录。

- 前端：`public/index.html`（美国地图 + 州列表兜底 + 投票 + 榜单）
- 后端：`server.js`（Node.js + Express，`PORT` 环境变量）
- 数据库：`DATABASE_URL` 存在时用 Postgres（Railway 一键 Postgres），
  不存在时用本地 SQLite 文件（`./data/votes.db`，用 Node 内置
  `node:sqlite`，没有才用 `data/votes.json` 兜底；`better-sqlite3` 已于
  2026-12-09 从依赖中移除，因为它的原生构建在 Railway 上编不过）
- 一票锁定：数据库 `UNIQUE(platform, account_key, choice)` 约束——每平台
  账号可投两票，一票最安全、一票最危险，可以一次投完，也可以先投一票、
  以后再补另一票；每类票各锁一次，**没有**修改、撤回接口；同一个州不能
  同时被同一账号投最安全又最危险。旧的一票规则下已投的票（如加州最安全）
  迁移后保留，仍可补投另一类。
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
- `POST /api/vote` — 单票 `{ platform, state, choice, accountName?, accessToken? }`，
  或一对 `{ platform, votes: [{ state, choice }, { state, choice }], … }`，
  或 `{ platform, safeState, dangerState, … }`（一次投完或只投其中一类都行）
  Facebook 必须带 `accessToken`，否则 401；同一类重复投票 409 `already_voted`；
  同一州两类都投 400 `same_state`
- `GET /api/my-ballot?platform=…&accountName=…`（Facebook 用 `accessToken`）
  → `{ ballots: […], ballot: … }`，最多两票
- `POST /api/verify-facebook` — `{ accessToken }` → `{ id, name }`

## 公开版更新（2026-12-09）：三语界面 + Google 登录

- 界面语言：中文 / English / Español 三语，按浏览器语言自动判断
  （中文浏览器 → 中文，西班牙语 → 西班牙语，其他 → 英文），右上角
  可手动切换，选择存在 localStorage。
- Google 登录（公开版）：YouTube 那一路改成 Google 登录（YouTube 账号
  就是 Google 账号）。Facebook 那路保持不变（开发模式，仅应用管理
  员可用）。
- Google 登录不需要公司：只用 openid / email / profile 三个非敏感
  权限，个人 Gmail 就能建 OAuth 应用，点 Publish App 后立即对外开
  放，没有人数上限（100 人上限只在 Testing 模式）。
- 环境变量新增：`GOOGLE_CLIENT_ID`（OAuth 客户端 ID，是公开值，只填
  Railway 变量；这个流程不用配客户端密钥）。

### 接 Google 登录（站长操作）

1. 打开 Google Cloud Console（console.cloud.google.com），新建项目。
2. APIs & Services → OAuth consent screen：User type 选 External；填
   应用名、支持邮箱；Scopes 只加 openid、email、profile（都是非敏感
   权限）；点 Publish App 切到 In production。
3. APIs & Services → Credentials → Create Credentials → OAuth client
   ID → 应用类型 Web application → Authorized JavaScript origins 加
   `https://us-safety-voting-map-production.up.railway.app` → 创建，
   复制 Client ID。
4. Railway 应用服务 Variables 里加
   `GOOGLE_CLIENT_ID=<复制的 Client ID>`，服务自动重部署。
5. 打开投票站，切到 YouTube，点 Sign in with Google，用自己的 Google
   号投一票验证。

### API 补充

- `GET /api/auth-config` — 增加 `googleClientId`、`googleReady`
- `POST /api/verify-google` — `{ idToken }` → `{ id, name }`（服务端用
  Google tokeninfo 核对 aud / iss / exp）
- `POST /api/vote` — YouTube 必须带 `idToken`，否则 401；TikTok / X
  仍为 `accountName`
- `GET /api/my-ballot` — YouTube 用 `idToken`

## 成对投票更新（2026-12-09）：同时投 + 分开投都可以

- 规则：每平台账号两票，一票最安全、一票最危险。页面先点「✅ 最安全」
  选州，选完自动切到「⚠️ 最危险」再选一州，点「同时投出两票」一次投完；
  也可以只选一类、点「投出这一票」，以后回来再补另一类。
- 每类票各锁一次：投过最安全后不能改最安全，但仍能补投最危险，反之亦然；
  两类都投完投票卡才收起，只投一类时投票卡和已锁定票同时显示。
- 同一个州不能同时是最安全又是最危险，前后端都拦（400 `same_state`）。
- 数据库约束从 `UNIQUE(platform, account_key)` 改为
  `UNIQUE(platform, account_key, choice)`；Postgres 用 `DO` 块迁移、
  SQLite 重建表迁移，旧票保留。本地实测：同时投 CA 安全 + TX 危险成功；
  分开投先 CA 安全、后补 FL 危险成功；同类重投 409、原票不变；同州两类
  400 拒绝。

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
