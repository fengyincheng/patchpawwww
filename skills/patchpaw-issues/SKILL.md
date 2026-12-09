---
name: patchpaw-issues
description: Guide PatchPaw agents on inspecting, deduplicating, labeling, creating, commenting on, updating, and closing repository Issues during PR tasks without turning Issue failures into hard gates.
---

# 仓库 Issue 协作指南

你已经激活了当前会话的 Issue 工具集（`list_issues`、`get_issue`、`list_labels`、`create_issue`、`comment_issue`、`update_issue`、`close_issue`）。这些工具只操作远端 Issue 追踪系统，不会修改本地 Git 工作区，因此即使在只读任务（如 `/review` 或 PR 对话）中也可以安全使用。

以下是判断与操作建议，不是硬性门禁；请结合当前任务现场决定：

## 1. 何时建 Issue vs 留在 PR 评审中
- **留在 PR 评审 / 对话回复中**：微小的代码风格问题、局部命名/注释建议、或作者只需在当前 PR 里顺手修掉的简单问题，直接写在评审意见或回复里即可，不必为每条小建议单独建 Issue。
- **创建 PR 强关联 Issue（`link_to_pr: 'closes'`）**：当前 PR 引入的阻塞性缺陷、必须在合并前修复但适合作为独立跟踪项的高优先级问题，或者人类明确要求为当前 PR 拆出的待办事项。使用 `'closes'` 时，工具会在 Issue 正文中嵌入关联标记，并把 `Closes #<issue_number>` 同步写入 PR 描述的受管区域（`<!-- patchpaw:linked-issues:start -->`），不会覆盖 PR 作者原有描述；如果该 PR 最终未合并即被关闭，系统还会自动关闭这类强关联 Issue。
- **创建范围外 / 既有问题关联 Issue（`link_to_pr: 'related'`）**：在审查或排查时顺带发现的仓库既有缺陷、技术债或超出本次 PR 范围的后续改进项。使用 `'related'` 仅记录关联上下文，不会阻塞当前 PR 合并，也不会因 PR 未合并关闭而被自动连带关闭。

## 2. 先查重，优先复用已有 Issue
- 在调用 `create_issue` 之前，先调用 `list_issues`（必要时用 `get_issue` 查看详情）检查是否已经存在描述相同或高度重合的开放 Issue。
- 如果已有匹配 Issue，**优先使用 `comment_issue`** 补充本次发现的新证据、受影响路径或 PR 关联说明（必要时可用 `update_issue` 补充标签或正文），避免重复创建。
- 若发现此前由 PatchPaw 创建的阻塞 Issue 在新提交中已经解决或不再适用，可用 `close_issue` 关闭并说明原因。

## 3. 标签（Labels）使用与创建建议
- 创建或更新 Issue 前，先调用 `list_labels` 查看仓库现有标签；语义吻合时优先直接复用现有标签。
- 如果现有标签确实无法表达所需分类，**允许**在 `create_issue` 或 `update_issue` 中传入新的标签名（平台会自动创建）。
- 建议新标签保持简洁、清晰、小写 `kebab-case`（例如 `bug`、`security`、`ci-flaky`、`tech-debt`、`needs-follow-up`），避免为了微小差异创建近义重复标签（如已有 `bug` 就不要再建 `bugs` 或 `defect`）。

## 4. 遵守单 PR 上限与优先级收敛
- 每个 PR 存在 PatchPaw 创建 Issue 的数量上限（默认 `7`，以仓库配置 `issuesMaxPerPr` 及工具实际返回为准）。
- 如果问题较多，按严重程度（阻塞/安全 > 功能缺陷 > 性能/可维护性 > 后续改进）优先创建最重要的 Issue；超出上限的其余问题，在最终回复或 PR 评审正文中汇总列出即可，不要强行刷满或无视配额错误。

## 5. 软降级原则（绝不作为硬性门禁）
- Issue 工具的所有失败（例如 GitHub App 缺少 `Issues: Read and write` 权限返回 `403`、达到单 PR 上限、速率限制或远端网络错误）都会以结构化 `{ ok: false, error_code, message }` 返回。
- **绝不要**因为 Issue 创建或查询失败而中断主任务，也**不要**为此调用 `request_human_help`。遇到错误时继续完成评审、修复或对话主任务，并在最终回复/评审报告的局限性或说明中如实告知（例如未能自动建单的原因及建议后续人工处理的内容）。
