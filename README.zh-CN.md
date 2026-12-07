# 深度检索插件（中文说明）

<img src="icon.svg" width="72" align="right" alt="Deep research icon">

给 DeepSeek Harness（DSH）加三个检索工具，能力比"一屏搜索结果"走得远：多引擎融合搜索、正文提取、站点结构发现，以及四个垂直索引。

English: [README.md](README.md)

> 所有请求都**从你的机器直接发往公开端点**。不上传任何本地内容、不经过 DeepSeek、不需要任何 API key。

## 三个工具

| 工具 | 作用 |
|---|---|
| **`deep_search`** | 一次调用最多 6 个查询 × 多个引擎，用倒数排名融合（RRF）合并。支持深翻页（10 页）、时效过滤、`site:` 限定，以及四个垂直索引。 |
| **`deep_fetch`** | 一次读最多 5 个 URL：跟随重定向、解 GBK 等旧编码、剥掉导航和广告，输出干净的 Markdown / 纯文本 / HTML，带标题、作者、发布日期。长页可用 `nextOffset` 续读。 |
| **`deep_crawl`** | `discover` 模式报告站点如何发布内容（robots.txt、sitemap 数量与样例、RSS/Atom 最新条目、内外链统计）。`crawl` 模式最多广度优先爬 30 个同站页面，支持 URL 过滤和按关键词排序，遵守 robots.txt。 |

### 网页引擎

用倒数排名融合合并，再按 URL 和归一化标题去重：

- **Bing** — 中英文覆盖广，支持深翻页、时效过滤、`site:` 限定
- **Marginalia** — 独立长文网页：技术博客、论文、个人站点（仅拉丁文语种，中文查询会跳过）
- **360 搜索** — 中文网页

某个引擎如果把查询悄悄改写成了无关内容，而另一个引擎仍然切题，那条结果会被**针对该查询**丢弃——避免冷门短语被替换成热门但无关的页面。

### 垂直索引

`source` 参数可以切到专门的索引：

| `source` | 索引 | 覆盖 |
|---|---|---|
| `academic` | arXiv、Crossref、PubMed | 论文，带作者、发表场所、日期。PubMed 仅在生物医学查询时加入。 |
| `discussions` | Hacker News | 从业者讨论帖，带 points 和评论数 |
| `packages` | npm | 包，带版本号、月下载量、最近发布时间 |
| `qa` | Stack Overflow | 编程问答（受 Stack Exchange 匿名配额限制） |

## 安装

1. 把仓库克隆到本机任意位置。
2. 打开 DSH → **插件** → **添加插件**，选择刚克隆的目录（含 `package.json` 那一层）。
3. 插件立即生效，三个工具随即可用。

### 依赖

DSH 构建需包含 `@deepseek-ai/dsh-web` 和 Cordis 工具注册表。已验证版本：`@deepseek-ai/dsh` **0.2.2-rc.5**。

## 配置

插件行接受可选的 `engines` 数组，用来调整或限制默认的网页引擎集合：

```yaml
- insert:
    - id: deep-research
      name: '@local/deep-research'
      config:
        engines: ["bing", "so"]
```

默认三个引擎全部启用。

## 行为与上限

- **上限**：每次搜索 40 条结果、每次抓取 40,000 字符、每次爬取 30 页。
- **信任边界**：抓回来的文本是**外部不可信数据**。工具不会执行它，页面内容只当数据、不当指令。
- **不跑 JavaScript**：`deep_fetch` 不执行页面脚本，所以纯浏览器渲染的内容取不到。

## 限制

- Bing 和 360 走的是公开结果页。页面结构改版或出现反爬响应时，该引擎会降级；工具会报告哪些引擎给出了结果。
- Stack Overflow 的匿名配额可能被耗尽，此时 `qa` 索引会是空的，直到配额重置。
- 纯 JS 渲染或撞上验证码墙的页面会返回很薄或空白的内容——这类站点优先用它自己的 API。
- `site:` 过滤依赖上游引擎配合；上游不配合时，工具会丢掉站外结果，答案可能是空的。

## 开发

```bash
node --check index.js
for f in lib/*.js; do node --check "$f"; done
```

改完 `index.js` 或 `lib/` 后，重启 DeepSeek Harness，或者在**插件**页面把这一行关掉再打开，才会加载新代码。

## 许可证

MIT，见 [LICENSE](LICENSE)。
