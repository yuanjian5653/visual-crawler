# 八爪鱼采集器 10.2.1 · 编辑器交互与智能识别 —— REA 定向逆向分析

> 目标：在 `八爪鱼工作模式分析.md`（动作/循环模型）基础上，深入**编辑器交互层、选点逻辑、智能识别/自动识别**，作为新项目设计的依据。
> 样本：`C:\Program Files\Octopus\resources\app.asar`（434 MB，12286 个文件，sha256 `20912b13…b540cf`）。
> 辅助：`tools/asar_reader.py`（自写 ASAR 读取器，支持 unpacked）抽取源码到 `.tmp/octo-src/` 阅读。

## 0. REA 运行记录（REA 7.2.0 / rea-agents）

| 批次 | 分析对象（source_paths） | 结果 |
|---|---|---|
| 全量（此前） | 整个 app.asar，structure-only | 在 `daemon.js` 处 provider 中断，只得到结构清单 |
| A · 智能识别库 | `@octopus/oss-zh/dist/*`（8 个 JS，73 KB） | 69.5s；8 个源全部解析；AST 8916；findings 64；摘要 `rea-oss-summary.json` |
| B · 编辑器层 | `task-editor/content-scripts/content.js`、`chunks/flow-panel-*.js`、`chunks/smart-hint-*.js`、`analysis/SmartProxy.min.mjs`、`background.js`（4.37 MB） | 304.8s；5/5 语法完整；AST 184138；findings 284；摘要 `rea-editor-summary.json` |

说明：REA MCP 会话此前已耗尽 retained-representation 预算（1.04 GB），本次用同一 REA 引擎的 CLI 完成；`source_paths` 定向选择绕开了 `daemon.js` 的中断。产出的是**静态证据 + 源码交叉核对**，不等于运行验证。

## 1. 形态：编辑器是注入真实网页的浏览器扩展

`@octopus/browser-runtime/extensions/task-editor/manifest.json`（MV3，名称「Octoparse 任务编辑器」1.0.27）：

- 权限：`tabs / cookies / scripting / webRequest / webNavigation / downloads / nativeMessaging…`，`<all_urls>`，`all_frames: true`
- content script：`content.js`（约 2.1 MB，选点/高亮/浮层全部在这里）、`dom-protection.js`（`world: MAIN`）、`task-flow-runtime.js`（读取地址栏 `sessionId/wsUrl/taskId`，桥接 WebSocket 与页面）
- 页面浮层（`web_accessible_resources`）：`flow-panel.html`（流程图面板）、`smart-hint.html`（智能识别/提示面板）、`preview.html`（数据预览）、`toolbar.html`、`modal.html`、`login-prompt.html`、`analysis/*`（`SmartProxy.min.mjs` + `odc.json`）
- `background.js`：页面加载完成触发智能识别（日志原文「页面加载完成，开始执行智能识别」「页面正在加载，将智能识别任务加入队列」），按 tabId 维护 `smartHintStore` 并广播

→ 即：**八爪鱼没有单独任务编辑器页面，全部交互是叠加在目标网页上的**；流程面板/智能提示/预览都是页面内的浮层。

## 2. 智能识别（自动识别网页内容）

### 2.1 枚举（SmartProxy.min.mjs）

| 枚举 | 取值 |
|---|---|
| `SmartType` | `List=0`、`Content=2`、`ListClick=3`、`NextPageClick=4` |
| `PagingType` | `NextPage=0`（下一页按钮）、`LoadMore=1`（加载更多）、`LocalScroll=2`（局部滚动） |
| `DetailType` | `Article=0`、`Form=1`、`List=3` |
| `ScrollType` | `ScrollToBottom=0`、`ScrollOneScreen=1` |
| `FormatType` | `ReplaceHtmlSpace=0`、`Replace=1`、`AddPrefix=2`、`AddSuffix=3`、`RegReplace=4`、`RegMatch=5`、`FormatDateTime=6`、`Trim=7`、`HtmlDecode=8` |

SmartProxy 的识别结果数据模型（静态字段名）：`DataRegion / Fields / RowXPath / Items / IsCrossRegion / IsSiblingCombineRegion / Score`，打分相关：`TreeSizeScore / AreaSizeScore / DataReginWidthWeight / DataReginDeepWeight / TextLength / SimilarityThreshold / ArticleTreshold / UseLoop`；还有 `IsAjax / IsVisiable / Operations` 等。→ 按**区域树大小、面积、文本长度、视觉几何**给候选数据区打分，区分列表 / 文章 / 表单。

### 2.2 相似元素算法（@octopus/oss-zh，源码注释「智能推荐识别算法」）

`SmartCoreStore.js` 的 `SmartCore` 静态方法（节选）：

- `findSimilarElements(elm, isUseMostSimilar, iframeXPath)`、`computeSimilarRatio / computeSimilarRatioInGroup`、`filterElementsFamily`、`getChildrenSimilarElement`、`computeSiblingElements`、`findAllChild`、`computeCommonParent`
- 阈值：`SIMILAR_RATIO_THRESHOLD = 0.65`，`SIMILAR_GROUP_RATIO_THRESHOLD = 0.7`
- `hasTableTitleRow / checkTableFirstRow`（表头行识别）、`isSimilarValid / overlapChildNodes`（相似子树重叠度）、`reviewSimilarElements`（噪声剔除/整理）
- `getDynamicXpath(elements, isSampling)`、`HtmlHelper.getDynamicXPathByPosition(id) / getDynamicXPathByStyle(id)`（动态 XPath，避免 index 过期）
- 支持 iframe（`iframeXPath`）、只取可见元素，`stopTags = /table /ul /ol`
- 模型：`SmartElement{absoluteXPath, relativeXPath, backupRelativeXPath, isNoise}`、`SimilarCollection{xPath, rowXPath, elements[], removedIndexs[]}`、`SimilarElementTree{similar, subtrees, fullestSubtreeElements, fullestChildren}`

### 2.3 翻页 / 加载更多识别词典（`analysis/odc.json`）

`nextPageTextDict` 74 项（下一页 / Next / 次へ…多语言）、`prevPageTextDict` 30 项、`nextPageClassDict` 67 项、`activeClassTags` 48 项、`moreTextDict` 48 项（加载更多/查看更多…）、`excludedMoreClassDict` 23 项、`pageSectionClassDict` 16 项（pagination/pager…）、`moreXPath / specialXPath` 正则模板；另有 `excludedAdDomain` 16、`headerTextDict` 83、`buttonTextDist` 223、`commonLableTitleSuffixDict` 77、`headerStyles`、`semanticDetail*`（详情页噪声处理）等 → 支持**字段名/表头/详情类型**的推断。

### 2.4 编辑器里的智能识别文案（语言包）

- 识别中：「正在打开网页……」「正在识别网页数据」「正在识别下一页网页数据」「识别到页面中有 {{listLength}} 个列表，当前选择了第 {{listIndex}} 个列表」→ 可「切换识别结果」
- 识别到列表：「当前列表中有 {{rows}} 条数据，{{cols}} 个字段」「已识别到列表数据，可进行以下操作」；识别到文章/详情：「识别到一篇文章，共 N 个字段」「建议采集设置如下」
- 结果动作：「生成采集设置」「生成采集流程和步骤」「根据勾选的选项生成采集流程和步骤」；「已生成上一级页面的采集设置，正在打开下一级页面…」
- 单项识别：识别 Iframe、识别页面滚动会加载更多数据、识别网页类型、识别列表数据、识别翻页按钮（「已识别翻页按钮，如识别有误请在网页中点击选中翻页按钮」）
- 设置项：「自动识别网页内容」开关（可全局关闭）、「重新自动识别」「取消自动识别」

## 3. 页面内选点交互（语言包）

点击元素后弹出的操作卡片（标题 + 描述）：

| 操作 | 说明 |
|---|---|
| 提取元素的数据 | 文本内容 / 链接地址 / 文本+链接（自动生成两个字段：文本 + 链接） |
| 点击元素 | 模拟人工点击一次（进下一级页面、翻页、按钮选项） |
| 循环点击 | 模拟人工循环点击选中元素（循环点击多个列表链接/多个 Tab/翻页） |
| 鼠标悬停 | 悬停显示下拉选项的场景 |
| 相似元素 | 「虚线框的内容为选中内容相似的元素内容，操作后自动标记为选中，一般常用于循环采集列表内容」 |

批量选择：`选中全部相似元素`、`选中全部`、`选中全部子元素`、`选中元素包含子元素`、`选中多个类型元素`（`SelectedMultipleTypes`）、`选中全部相似组`、`删除全部`；提示「已选中全部子元素 N 个字段。识别到 M 个相似元素组」。

字段操作：`字段名 / 字段内容 / 自定义字段 / 常用字段（网址、图片地址、采集时间…）/ 删除字段`；下方「数据预览」（绿色区域）可改字段。

流程面板（flow-panel）：`查看采集流程`可展开流程图，「可以逐个点击采集步骤测试配置是否正确，也可在流程图中修改配置」；`wfGuideNode = 将要执行的流程拖放在此`、`wfGuideLine = 添加流程`；节点标签：`navigate 打开网页 / enterText 输入文本 / groupEnterText 组合输入文本 / click* / loop 循环 / extractData 提取数据 / breakActivity 结束循环 / complete 结束流程 / switchCombo 切换下拉选项 / backPreWebPage 返回上一级网页 / enterCapacha 识别验证码`。

## 4. 动作配置项（从语言包归纳，对设计直接有用）

- **打开网页**：`等待页面加载`、`Ajax 加载完成后执行（超时）`、`执行前等待 / 执行后等待`、随机等待 3-15s、等待指定元素出现（立即执行否则等 N 秒 / 强制下一步）、打开前清缓存、`在新标签页打开`、`使用当前循环里的 URL`、Iframe XPath
- **输入文本**：输入前清空、输入后回车、`使用当前循环里的文本 / 第 N 列` 填充
- **循环**：`循环方式`下拉——固定元素列表 / 不固定元素列表 / 网址列表 / 文本列表 / 滚动网页 / 列表循环 / 翻页循环；`循环次数`；`满足条件时退出循环`；`滚动循环列表不自动去重`；`无内容更新时结束循环`；循环项预览「总共 N 条，预览仅显示前 100 条」
- **翻页**：下一页按钮 / 加载更多按钮 / 滚动加载（滚动方式：向下滚动一屏 / 滚动到底部 / 滚动一次；循环次数；每次间隔）
- **登录**：进入「浏览模式」→ 用户手动输入账号/扫码登录 → 点击「已完成登录」→「将包含登录凭证的 Cookie 保存到采集设置中，采集数据时提交并登录到网站；不记录账号密码」
- **提取数据**：见 §5；数据预览、字段格式化
- **重试条件**：满足 URL 包含 / 页面变动重新加载慢 等条件时重试步骤

## 5. 数据模型（workflow-core）

### 5.1 ExtractDataConfig / ExtractItem（字段树）

- `extractTemplate`：树形结构，根为 `ExtractGroupItem(Root)`，子节点为字段（`ExtractTextItem`）或子组；每个节点 `id / parentId / header / name / type`
- 字段属性：`absXpath / relativeXpath / useRelativeXPath / backUp(Relative/Iframe)XPath / useBackup* / isIFrame / iFrameXpath / ExtractType / MatchAll / IsAppend / FixedValue / NullValue / AllowNull / AllowSkip / AlertWhenNotFound / IsUniqueGroup / CustomizeField`
- 字段操作 `operations[]`：`formatType（上表 FormatType）/ name / input / output / parameters`
- 触发器 `triggers[]`：Status / Priority / Name / LoopLevel / Enabled / 条件组（字段比较、文本匹配、时间等）
- `uniqueGroup`：去重字段清单

### 5.2 LoopConfig（cfg-loop.js）

`LoopType`（FixedItem / FixedList / VariableList / URLList / TextList / Scroll）、`URL`、`ExecutedTimesLimitation`、`ScrollDown / ScrollTime / ScrollInterval / ScrollType / ScrollScope / ScrollXPath`、`IfStopScroll`、`DisabledScrollAutoRemoveDuplication`、`CheckedJumpLoopClick`、`QuitLoopWhenExecutedTimesEqual`

### 5.3 WorkflowSetting（models/task.js）

`showJumpInvalidClickSetting / repeatPageLoopCount=50 / continuousJudgeCount=5`；`CookiesRule`；`UserAgentSwitchType`（None/Custom/FollowIP）；`CookieClearType`；`IpProxyFromType`（None/Strong/Custom/Fake）

## 6. 对我们新项目的映射（设计阶段用）

| 八爪鱼 | 我们的做法 |
|---|---|
| 扩展注入网页 + 页面浮层（flow-panel / smart-hint / preview） | 不做浏览器扩展：服务端 Playwright + CDP 投屏到前端画布，前端叠加「操作卡片 + 操作提示条」等效实现 |
| 点选后操作卡片（提取/点击/循环点击/悬停/相似元素） | 选点完成弹同样语义的操作菜单；「文本+链接」同样自动生成两个字段 |
| SmartCore 相似元素聚类 + 打分 + 动态 XPath | 启发式自动识别的蓝本：相似度阈值 0.65 / 组 0.7、噪声过滤、表头识别、动态 XPath |
| odc.json 词典（下一页/更多/分页 class/广告排除…） | 直接作为「自动定位下一页/加载更多」词典参考（可裁剪常用项） |
| SmartType / PagingType / DetailType / ScrollType | 自动识别输出：列表/内容、下一页/加载更多/滚动、文章/表单/列表 |
| 提取字段树 + 字段操作（9 种 FormatType）+ uniqueGroup 去重 | 字段定义 + 首期挑常用格式操作（Trim/Replace/RegReplace/RegMatch/AddPrefix/AddSuffix/ReplaceHtmlSpace） |
| 浏览模式登录→保存 Cookie | 登录节点：弹受控浏览器手动登录 → 保存 storage_state 到任务 |
| 触发器 / 分支 / 验证码 / IP 切换 | 首期不做（按已确认范围） |

## 7. 证据与局限

- `docs/octoparse-analysis/rea-oss-summary.json`、`rea-editor-summary.json`：两次 REA 定向分析的 summary（完整 Evidence 为临时文件，已删；可重跑复现）
- `docs/octoparse-analysis/evidence.json`：此前全量 structure-only Evidence（212 MB）
- `.tmp/octo-src/`：从 asar 抽出的 220 个源文件（临时阅读用，可用 `tools/asar_reader.py` 重新抽）
- 局限：bundle 是压缩后的产物，语义分析覆盖率有限（unknown 达到上限 100000，部分源 limited）；结论均已与源码字符串/结构交叉核对，但仍不等于运行时验证。
