# dsh-concierge 计划书（修订版 v2）

> 2026-12-01 19:20 · 基于社区调研（5 个插件完整源码）
>
> **这份计划是接下来做事的依据。每做完一项就更新这里的状态。**

---

## 零、现在在哪

```
已发布    v0.34.0（npm latest 当前被 beta 覆盖，需要修）
已发 beta v0.35.0-beta.1（38 个提交）
当前 main c5aef44（比 beta 多 1 个提交：workflow 修复 + 撤销隐藏）
工作区    干净
```

### ⚠️ 两个待处理

**① npm 的 `latest` 指向 beta**

```
现在  latest = 0.35.0-beta.1   ← 装正式版的用户会拿到测试版
应该  latest = 0.34.0
      beta   = 0.35.0-beta.1

修法（需要本地 npm login）：
  npm dist-tag add dsh-concierge@0.34.0 latest
  npm dist-tag add dsh-concierge@0.35.0-beta.1 beta
```

**根因已修**：workflow 现在会按版本号选 dist-tag，不会再犯。

**② beta tag 和 main 有差异**

```
tag v0.35.0-beta.1  里路由和自动记忆是隐藏的
main 分支           已经恢复显示
```

**下次发版会把 main 的状态带过去。**

---

## 一、v0.35.0-beta.1 里有什么（38 个提交）

### 1.1 Claude 接入聊天框

```
模型选择器里能选到 Claude
回答逐字流出
工具调用显示成正常的工具卡片
能用 Concierge 的记忆和知识库工具
内容存本地，和 DeepSeek 同一份
系统提示词接进来
蒸馏用独立会话，不污染对话
```

### 1.2 性能

| 项 | 之前 | 现在 |
|---|---|---|
| 提示词缓存 TTL | 5 分钟 | **1 小时** |
| token 和花费显示 | 底栏空白 | 能显示 |
| 缓存命中率 | 显示 66%（算错） | **98.3%**（正确） |

**实测：冷启动 11-17 秒，热会话 1-2 秒。**

### 1.3 自动记忆（测试中）

```
静默 30 分钟 → 归档原文 → 蒸馏 → 入知识库
```

**状态**：后端全通、前端全通、链路验证 7 项通过。
**未验证**：静默到期自动触发。

### 1.4 知识库检索质量

```
BM25 + 向量融合检索
同文档不重复存/检索
删掉的文档不会复活
写盘 fsync，断电不丢
格式版本号
健康检查
上传预算按条目分配
保存只更新提到的字段
```

### 1.5 修掉的 bug

```
模型列表为空 / 保存静默失败 / 切换模型必失败
路由标签不出现 / 进程启动失败 / 黑底黑字
```

---

## 二、社区调研结论

读了 5 个插件的完整源码。

### 2.1 `lcestou/dsh-oh-my-claude`（★55，最成熟）

**不用 Agent SDK，直接 spawn `claude -p`。**

```
maxProcesses     4
processIdleMs    30min
进程复用          spec 指纹（cwd/model/effort/system hash/tool digest）
工具集指纹        排除描述
flag 能力探测     跑 claude --help，不认识的 flag 不传
```

**它踩过的坑**

```
并发启动 → cap 淘汰刚启动的进程 → claude exited 143
切模型时 API 慢确认 → 5 秒放弃，Claude Code 要等 15 秒
热重载 → 新实例把正在跑的会话全杀了
```

### 2.2 `zhangjunjesse/dsh-claude-driver`（★3，唯一做预热）

```
一轮成功结束 → resume + 开放式输入预起下个进程
实测：冷 9.7s → 领养 4.5s
```

**⚠️ 严重事故**：TTL 定时器创建时就武装，领养时没清 → 回合转圈 50 分钟。

**三条必须抄的防护**

```
① 出池即 clearTimeout
② 双向死亡传播
③ 关闭走 stdin EOF + abort，绝不用 iterator.return()
```

### 2.3 `clioo/dsh-claude-agent`（★0，缓存数据最扎实）

**95.4% 缓存命中率。两个 usage bug：**

```
① totalTokens 缺失 → DSH 算命中率得 NaN
② 整轮累计 → cache read 算两遍（6.54M vs 3.35M）
```

**✅ 这两个我们都已经修了。**

### 2.4 其余

```
NGdust/dsh-claude-code-local  ★0  每请求 spawn，无缓存复用（反面教材）
tianxia--/dsh-llm-local-token ★2  不跑 CLI，读 OAuth token 直连
```

---

## 三、任务清单

### P0 — 稳定性

#### P0-① 进程销毁双保险 ✅ 已改，待验证

```
close()：
  ① 推 null 让生成器返回（stdin EOF）
  ② 唤醒所有 waiters
  ③ 让 pending 立刻结算
绝不调 iterator.return()
```

**测试**：21 项通过（有 1 项是测试写法误报，已确认代码无问题）。

#### P0-② 回合看门狗 ✅ 已改，待验证

```
30 分钟无输出        → interrupt → 报错
工具调用进行中        → 2 倍时间
空闲超时            10 分钟 → 30 分钟
```

#### P0-③ 错误码映射 ⏳ 待做

```
错误码：AUTH / BILLING / RATE_LIMIT / OVERLOADED / PROVIDER_ERROR / MAX_TOKENS
providerRetryPolicy() 返回 maxRetries: 0
```

**理由**：Claude Code 自己会重试，DSH 再重试就是双倍烧配额。

### P1 — 性能

#### P1-① spec 指纹 ⏳ 待做

```js
// 现在
keyOf(model, cwd)

// 改成
spec = { cwd, model, effort, permissionMode, systemPromptHash, toolSetDigest }
```

**理由**：不该换进程时换了，就是一次全量缓存写。**这是命中率的根。**

#### P1-② 历史指纹 ⏳ 待做

```
每条消息算 hash，记「Claude 已看过哪些」
只发后面的
前缀断了 → 发一次 checkpoint 重建
```

**关键规则**

```
system 消息和注入内容不进指纹
assistant 按位置接受，不比内容
tool 消息要含 callId 和 isError
```

#### P1-③ 预热进程池 ⏳ 待做（风险最高）

```
收益：省 3.6 秒
做法：一轮结束后预起下个进程，精确匹配后领养
必须抄三条防护
```

**建议最后做**，等前面有基线。

### P2 — 记忆功能补齐

```
P2-① 自动记忆真机验证        ⏳
P2-② 归档保留策略（7天+30天摘要）⏳
P2-③ 健康检查界面            ⏳
P2-④ 知识库按来源筛选        ⏳
```

### P3 — 健壮性

```
P3-① flag 能力探测（用户版本参差）
P3-② --system-prompt-snapshot off（否则改提示词不生效）
P3-③ 压缩不跟 Claude 打架
```

---

## 四、执行顺序

```
✅ 第 0 批  Claude 接入 + 性能修复       已发 beta.1
🔄 第 1 批  P0 三项                      进行中
⏳ 第 2 批  P1 ①②                       待做
⏳ 第 3 批  P1 ③ 预热                    待做
⏳ 第 4 批  P2 记忆补齐                  待做
⏳ 第 5 批  P3 健壮性                    待做
⏳ 最后    0.35.0 正式版
```

---

## 五、发版门槛

### 下一版（beta.2 或正式版）

```
□ 重启 DSH，主插件正常
□ 路由标签出现
□ 聊天能选 Claude 并正常回复
□ 工具调用能通
□ 超时能正确报错
□ 自动记忆能保存设置
□ node --check 全过
□ 工作区干净
□ npm dist-tag 正确
```

### 0.35.0 正式版额外要求

```
□ 自动记忆真机触发过一次
□ 缓存命中率稳定 90% 以上
□ 连续用一天没有卡死
```

---

## 六、CHANGELOG 写法（人话，不写提交列表）

**不写路由插件、不写提交哈希、不写内部接口。**

好的写法：
> 选 Claude 之后的第二轮起明显变快。
> 底栏能看到 Claude 会话花了多少 token 了。

不好的写法：
> 修复 resolveModel 未返回 context.contextWindow 的问题。

---

## 七、风险与回退

| 风险 | 应对 |
|---|---|
| 预热池误杀回合 | 抄三条防护 + 默认关闭 + 小范围验证 |
| 历史指纹算错漏消息 | 先只在测试环境开 |
| 看门狗误杀长工具 | 2 倍系数 + 可配置 |
| 路由影响主插件 | 已隔离 + try/catch 兜底 |

**回退**：每批独立提交，出问题 `git revert` 单个提交。

---

## 八、经验教训（写给以后的自己）

**① YAML 文件必须纯 ASCII**

`cordis.patch.yml` 因为中文注释被搞坏过一次，路由标签因此消失，没有任何报错。

**② 发版前检查 workflow 的 dist-tag**

`npm publish` 不带 `--tag` 默认发 `latest`，一个 beta 把所有稳定用户推到测试版。

**③ 报错信息要能定位问题**

「Cannot read properties of undefined (reading 'code')」这种话，真实原因是「SDK 缺平台二进制包」。适配器应该自己把原因写清楚。

**④ 隐藏功能也要留恢复路径**

注释掉比删掉好，但要写清楚「怎么恢复」。

**⑤ 单测要跟得上结构变化**

路由从「独立模块」改成「独立函数」后，旧的隔离测试全部失效，要同步更新。
