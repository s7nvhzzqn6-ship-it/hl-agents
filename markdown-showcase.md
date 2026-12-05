# Markdown 全格式示例

> 本文档用于查看常见 Markdown 语法的实际效果。

---

## 目录

- [1. 标题](#1-标题)
- [2. 文本样式](#2-文本样式)
- [3. 列表](#3-列表)
- [4. 引用](#4-引用)
- [5. 代码](#5-代码)
- [6. 表格](#6-表格)
- [7. 链接与图片](#7-链接与图片)
- [8. 分隔线与转义](#8-分隔线与转义)
- [9. 脚注](#9-脚注)
- [10. 扩展语法](#10-扩展语法)

---

## 1. 标题

# 一级标题 H1
## 二级标题 H2
### 三级标题 H3
#### 四级标题 H4
##### 五级标题 H5
###### 六级标题 H6

另一种写法（Setext）：

一级标题（等号下划线）
===

二级标题（减号下划线）
---

## 2. 文本样式

**粗体**、*斜体*、***粗斜体***、~~删除线~~、`行内代码`

组合用法：**粗体里有 *斜体* 和 `代码`**。

下标示例：H~2~O；上标示例：X^2^（需要扩展，部分渲染器不支持）

快捷键写法：<kbd>Ctrl</kbd> + <kbd>S</kbd>

==高亮==（== 标记，部分渲染器支持，如 Obsidian）

换行测试：这一行结尾有两个空格  
所以这里是强制换行（行尾两个空格）。

这一行结尾是反斜杠\
同样产生强制换行。

---

## 3. 列表

### 无序列表

- 第一项
- 第二项
  - 嵌套项 A
  - 嵌套项 B
    - 更深一层
- 第三项

也可以用 `*` 或 `+`：

* 星号项
+ 加号项

### 有序列表

1. 第一步
2. 第二步
   1. 子步骤 2.1
   2. 子步骤 2.2
3. 第三步

从指定数字开始：

7. 从 7 开始
8. 接着 8

### 任务列表

- [x] 已完成项
- [ ] 未完成项
- [x] 另一项已完成
  - [ ] 子任务未完成

### 列表内多段落

1. 第一段内容

   这是同一项中的第二个段落，需要缩进对齐。

2. 第二项

   ```bash
   # 列表里也可以放代码块
   echo "hello"
   ```

---

## 4. 引用

> 单层引用
> 可以连续多行。

> 引用中可以包含 **粗体**、`代码`、列表：
>
> - 列表项一
> - 列表项二

> 第一层
>> 第二层
>>> 第三层

引用里的标题：

> ### 引用中的标题
> 正文内容。

---

## 5. 代码

行内代码：`const x = 1;`

围栏代码块（带语言高亮）：

```javascript
// JavaScript 示例
const users = [
  { id: 1, name: '张三', tags: ['admin', 'dev'] },
  { id: 2, name: '李四', tags: [] },
];

function findById(id) {
  return users.find((u) => u.id === id) ?? null;
}

console.log(findById(1));
```

```python
# Python 示例
from dataclasses import dataclass

@dataclass
class Packet:
    src: str
    dst: str
    vlan: list[int]

def summary(p: Packet) -> str:
    return f"{p.src} -> {p.dst} vlan={p.vlan}"

print(summary(Packet("10.0.0.1", "10.0.0.2", [100, 200, 300])))
```

```bash
#!/usr/bin/env bash
set -euo pipefail

IFS=$'\n\t'
for f in *.pcap; do
  echo "processing ${f}"
done
```

```json
{
  "name": "hl-agents",
  "private": true,
  "scripts": { "build": "tsc -b" }
}
```

```sql
SELECT id, name, COUNT(*) AS cnt
FROM users
WHERE created_at >= '2024-01-01'
GROUP BY id, name
ORDER BY cnt DESC
LIMIT 10;
```

```diff
- 旧的一行
+ 新的一行
  未变的一行
```

纯文本块（无语言）：

```
无高亮的等宽文本
  保留缩进
	保留制表符
```

缩进式代码块（四个空格）：

    indented code block
    line two

---

## 6. 表格

| 左对齐 | 居中对齐 | 右对齐 |
|:-------|:--------:|-------:|
| a      | b        | c      |
| 很长很长的一格 | 中 | 1 |
| `code` | **bold** | [link](#6-表格) |

无对齐标记的普通表：

| 层 | 字段 | 值 |
|---|---|---|
| 二层 | EtherType | 0x8100 |
| 三层 | IP | 10.88.32.101 |

表格内换行需要用 `<br>`：

| 列 A | 列 B |
|---|---|
| 第一行<br>第二行 | 单行 |

---

## 7. 链接与图片

行内链接：[OpenAI](https://openai.com)

带标题的链接：[Markdown 规范](https://spec.commonmark.org "CommonMark 规范")

自动链接：<https://example.com>

裸链接（部分渲染器自动识别）：https://example.com

邮箱自动链接：<someone@example.com>

引用式链接：[参考式链接][ref1]

[ref1]: https://example.com "参考式链接的标题"

锚点链接：[回到目录](#目录)

图片（远程，可能被网络拦截）：

![示例图片](https://via.placeholder.com/120x60.png "图片标题")

图片作为链接：

[![徽章](https://img.shields.io/badge/status-ok-green)](https://example.com)

---

## 8. 分隔线与转义

三条横线：

---

星号也能画：

***

下划线也可以：

___

转义字符：\*不是斜体\*、\`不是代码\`、\\ 反斜杠、\_不是斜体\_

HTML 实体：&copy; &amp; &lt;tag&gt; &nbsp;空格

---

## 9. 脚注

这里有一个脚注引用[^1]，还有另一个[^note]。

[^1]: 这是第一个脚注的内容。
[^note]: 这是命名脚注，可以写多行。
    第二行需要缩进。

---

## 10. 扩展语法

### 10.1 折叠块（HTML details）

<details>
<summary>点击展开更多内容</summary>

这里是被折叠的正文。

- 支持列表
- 支持 `代码`

</details>

### 10.2 提示块（GitHub Alerts 风格）

> [!NOTE]
> 普通提示信息。

> [!TIP]
> 小技巧。

> [!IMPORTANT]
> 重要信息。

> [!WARNING]
> 警告信息。

> [!CAUTION]
> 危险操作提示。

### 10.3 Mermaid 图表（需渲染器支持）

```mermaid
flowchart LR
    A[需求] --> B[PRD]
    B --> C[开发]
    C --> D[测试]
    D -->|不通过| C
    D -->|通过| E[发布]
```

```mermaid
sequenceDiagram
    participant U as 用户
    participant M as 主助手
    participant D as 开发
    U->>M: 提交需求
    M->>D: 派发任务
    D-->>M: 返回改动清单
    M-->>U: 汇总汇报
```

### 10.4 公式（需 MathJax/KaTeX 支持）

行内公式：$E = mc^2$

块级公式：

$$
\int_{0}^{\infty} e^{-x^2}\,dx = \frac{\sqrt{\pi}}{2}
$$

### 10.5 定义列表（部分渲染器支持）

术语一
: 术语一的解释。

术语二
: 术语二的解释。

### 10.6 YAML Front Matter

```yaml
---
title: 文档标题
tags: [markdown, demo]
date: 2024-01-01
---
```

### 10.7 目录占位符（部分工具支持）

[TOC]

---

## 附：语法速查表

| 效果 | 写法 |
|---|---|
| 粗体 | `**文本**` |
| 斜体 | `*文本*` |
| 删除线 | `~~文本~~` |
| 行内代码 | `` `code` `` |
| 代码块 | ` ```lang ` … ` ``` ` |
| 标题 | `# ` 到 `###### ` |
| 无序列表 | `- ` / `* ` / `+ ` |
| 有序列表 | `1. ` |
| 任务列表 | `- [ ]` / `- [x]` |
| 引用 | `> ` |
| 链接 | `[文字](url)` |
| 图片 | `![alt](url)` |
| 表格 | `\| a \| b \|` + 分隔行 |
| 分隔线 | `---` |
| 脚注 | `[^1]` + `[^1]: 内容` |
| 强制换行 | 行尾两个空格或 `\` |
| 转义 | `\*` `\`` `\_` |
