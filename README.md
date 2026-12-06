# 衣间 Studio · 虚拟试衣间

上传一张本人正面照片，从精选列表选一件圆领 T 恤，或上传自己的商品图，查看单张正面试穿预览。支持原照对照、放大、换款复用本人照、反馈和清除本次资料。页面适配手机与桌面。

## 本地启动

需要 Node.js 24 和 npm。在仓库根目录运行：

```sh
npm ci
npm start
```

打开 [本地试衣间](http://127.0.0.1:4173)。首次启动会创建本地 SQLite 数据库及私有图片目录。未配置密钥时，可以选择与预览自己的图片，也可以点“查看示例效果”查看固定模特的原照和三色对照。此模式下，选择的图片留在浏览器内存中。停止服务使用 Ctrl+C。

## 接通真实试穿

复制 `.env.example` 为 `.env`，在本机设置下列值后重启服务。账号需要有可用余额。每次真实生成请求一张图片。

| 变量 | 用途 |
|---|---|
| `FASHN_API_KEY` | 自己账号的 FASHN API 密钥，仅保存在服务端 |
| `TRYON_PROVIDER` | 默认 `fashn`。使用火山引擎时填 `volcengine` |
| `VOLC_ACCESS_KEY_ID`、`VOLC_SECRET_ACCESS_KEY` | 火山引擎账号的服务端凭据，须具备已开通的图片换装能力 |
| `TRYON_ENABLED` | 设为 `true` 开放提交 |
| `DAILY_LIMIT` | 全站每日名额，按 UTC 日统计。示例文件设为 0；按自己的预算填写正整数 |
| `SESSION_DAILY_LIMIT` | 每个访客会话的每日名额，默认 3 |
| `DATA_DIR` | 默认 `./data`。保存数据库和私有图片，运行账户需有读写权限 |
| `HOST`、`PORT` | 默认 `127.0.0.1` 和 `4173` |

应用将已校验、去元数据并缩放的两张图片作为 data URI 提交给 FASHN Try-On v1.6。轮询已有任务、加载图片和提交反馈均不重新发起生成。接单状态不明时保留原操作；重新生成可能消耗新名额。处理方和保留规则见应用的“图片处理说明”。[FASHN 接口文档](https://docs.fashn.ai/api-reference/tryon-v1-6)

部署目标是带持久磁盘的单实例 Node 服务。公开使用前配置 HTTPS 反向代理、`NODE_ENV=production` 和明确的全站名额；生产会话使用 Secure Cookie。私有数据目录必须位于静态目录之外。清除操作立即撤销会话访问；后台每 15 分钟及启动时清理过期文件。仅在进程运行期间执行定时清理。

选择火山引擎时，服务端以签名请求提交人物图和上衣图，按原任务 ID 获取图片。切换服务商后请重启应用并刷新页面，以读取当前处理方的说明。原任务仍需原服务商的凭据才能继续查询。[火山引擎图片换装 V2 接口](https://docs.volcengine.com/docs/large-model-of-image-generation/image-change-v2-interface-documentation?lang=zh)

## 维护商品与素材

编辑 [精选商品清单](catalog/garments.json)，按现有条目新增稳定款色 ID、款号、名称、颜色、图片路径、版本、来源及使用环境。更换图片时增加版本号；下架设 `enabled: false`，重启后生效。清单为空时仍可从上传入口试穿。

- `scope: local` 仅供本地演示。三张基础款商品图来源为优衣库；模特原图来源为 OOTDiffusion；三色示例为预生成对照。这些素材不会由生产服务对外提供。[商品来源](https://www.uniqlo.com/us/en/products/E422992-000/00) · [模特来源](https://huggingface.co/spaces/levihsu/OOTDiffusion/blob/main/run/examples/model/049205_0.jpg)
- `scope: release` 允许在生产清单展示。仓库提供工作室生成的花影印花 T 恤，用于检查图案表现。新增外部素材前确认其公开使用权限。

## 测试与验收

```sh
npm test
npm run test:ui
```

浏览器测试使用已安装的 Chromium、Chrome 或 Edge；未自动识别时将 `BROWSER_PATH` 设置为浏览器可执行文件路径。两组测试启动隔离的临时数据库与本机 HTTP 供应商替身，结束后清除测试资料。浏览器测试可用 `SCREENSHOT_DIR` 指定截图输出目录。

[产品需求](PRD.md) · [V1 验收记录](ACCEPTANCE.md)
