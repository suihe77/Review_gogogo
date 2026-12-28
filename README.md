# Review_gogogo
题库复习法

---

# 复习系统（单文件网页）

<<<<<<< HEAD
# Review_gogogo
题库复习法
=======
# 复习系统（单文件网页）

可直接用浏览器打开的本地复习系统：题库导入（JSON / CSV / TXT / DOCX）、科目分类、复习答题、错题库、可选 API、备份与重置。

## 文件

- `index.html`：可直接双击 / 浏览器打开的单文件应用（由下方源码构建）
- `template.html`、`style.css`、`parsers.js`、`app.js`、`seed.json`：可维护的源码
- `build.mjs`：构建脚本，把源码内联成 `index.html`
- `docs/提示词.md`：生成需求 / 最终提示词
- `examples/示例题库.*`：示例题库文件

## 构建

```bash
node build.mjs index.html
```

## 使用

1. 浏览器打开 `index.html`
2. 在「题库管理」导入题库，或在首页直接开始复习
3. 数据保存在浏览器本地（IndexedDB，失败回退 localStorage）；换设备或清缓存前请在首页「备份与重置」导出 JSON 或含数据 HTML

## 历史与备份

- Git 只跟踪代码、源码、文档和示例文件，不包含你在浏览器里的题库 / 错题 / 进度；这些请用应用内导出备份。
- 想用 Git 管理版本：在本目录 `git add -A && git commit -m "..."`；关联远端后 `git push`。
>>>>>>> a26c3cd (chore: initial version of review system)
