/* ============================================================
 * 复习系统 · 题库解析库（parsers.js）
 * 纯函数 + 少量异步（DOCX 解压），浏览器与 Node 均可加载。
 * 对外暴露 ParserLib：
 *   parseJson / parseCsv / parseTxt / parseDocxFile
 *   finalize / computeStatus / splitOptionsText / subjectFromFile
 *   parseDocxXml / unzipEntry / detectHeader / tableToDrafts
 * ============================================================ */
(function (global) {
  'use strict';

  /* ---------- 基础工具 ---------- */
  const trim = (s) => String(s == null ? '' : s).replace(/\u00a0/g, ' ').trim();
  const normText = (s) => trim(s).replace(/\s+/g, '').toLowerCase();
  const normKey = (s) => trim(s).toLowerCase().replace(/[\s_\-\.]/g, '');

  function decodeXml(s) {
    return s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, function (m, g) {
      if (g === 'amp') return '&';
      if (g === 'lt') return '<';
      if (g === 'gt') return '>';
      if (g === 'quot') return '"';
      if (g === 'apos') return "'";
      if (g[1] === 'x' || g[1] === 'X') return String.fromCodePoint(parseInt(g.slice(2), 16));
      return String.fromCodePoint(parseInt(g.slice(1), 10));
    });
  }

  /* ---------- 题型 / 状态 ---------- */
  const TYPE_ALIASES = [
    [/^(单选|单项选择|题|单项选择题|单选题|single|singlechoice|choice|radio)$/i, 'single'],
    [/^(多选|多项选择|多选题|multiple|multiplechoice|multi|checkbox)$/i, 'multi'],
    [/^(判断|是非|对错|判断题|judge|truefalse|boolean)$/i, 'judge'],
    [/^(填空|填空题|fill|blank|cloze)$/i, 'fill'],
    [/^(简答|简答题|问答|问答题|论述|论述题|名词解释|答疑|short|essay|qa)$/i, 'short'],
  ];
  function normType(t) {
    const s = normKey(t);
    if (!s) return '';
    for (const [re, v] of TYPE_ALIASES) if (re.test(s)) return v;
    if (s.indexOf('选择') >= 0) return s.indexOf('多') >= 0 ? 'multi' : 'single';
    if (s.indexOf('判断') >= 0) return 'judge';
    if (s.indexOf('填空') >= 0) return 'fill';
    if (s.indexOf('简答') >= 0 || s.indexOf('问答') >= 0 || s.indexOf('名词') >= 0) return 'short';
    return '';
  }
  const TYPE_LABEL = { single: '单选', multi: '多选', judge: '判断', fill: '填空', short: '简答' };

  /* 从答案字段里提取选项字母（兼容 "AB"、"A,B"、"A、B"、"C. xxx" 等） */
  function extractLetters(ans, options) {
    let s = trim(ans);
    if (!s) return '';
    if (Array.isArray(options) && options.length) {
      // 判断题中文答案
      if (s === '对' || s === '正确' || s === '是' || s === '√' || s === 'T' || s === 'true' || s === 'A') {
        if (options.length === 2 && /^(对|正确|是|√|T|true|A)$/i.test(s) && /^(正确|对|是|T|true)$/i.test(options[0])) return 'A';
      }
      if (s === '错' || s === '错误' || s === '否' || s === '×' || s === 'F' || s === 'false' || s === 'B') {
        if (options.length === 2 && /^(错|错误|否|×|F|false|B)$/i.test(s) && /^(正确|对|是|T|true)$/i.test(options[0])) return 'B';
      }
    }
    // 直接字母，可带分隔符
    let m = /^([A-Fa-f](?:[\s,，、\/]*[A-Fa-f])*)\s*[\.。:：\)）]?\s*$/.exec(s);
    if (m) return m[1].toUpperCase().replace(/[^A-F]/g, '');
    // "A. xxx" 或 "A、xxx" 形式，取开头字母
    m = /^([A-Fa-f](?:[\s,，、\/]*[A-Fa-f])*)\s*[\.。、:：\)）]/.exec(s);
    if (m) return m[1].toUpperCase().replace(/[^A-F]/g, '');
    // 按选项正文匹配
    if (Array.isArray(options) && options.length) {
      const n = normText(s);
      let idx = options.findIndex((o) => normText(o) === n);
      if (idx < 0) {
        const cands = options
          .map((o, i) => ({ i, t: normText(o) }))
          .filter((x) => x.t && (x.t.indexOf(n) >= 0 || n.indexOf(x.t) >= 0))
          .sort((a, b) => Math.abs(a.t.length - n.length) - Math.abs(b.t.length - n.length));
        if (cands.length && Math.abs(cands[0].t.length - n.length) <= 4) idx = cands[0].i;
        else if (cands.length === 1) idx = cands[0].i;
      }
      if (idx >= 0) return String.fromCharCode(65 + idx);
    }
    return '';
  }

  function splitOptionsText(text) {
    const s = String(text == null ? '' : text).replace(/\r/g, '').trim();
    if (!s) return [];
    let parts = s.split(/\n+/).map((x) => trim(x)).filter(Boolean);
    if (parts.length === 1 && /[|｜]/.test(s)) parts = s.split(/[|｜]/).map((x) => trim(x)).filter(Boolean);
    // 每个 part 开头都是 A. B. …（或 A、 / A) / A ）→ 按标记切
    const out = [];
    let allLetter = parts.length >= 2;
    for (const p of parts) {
      const m = /^([A-Fa-f])[\.．、:：\)）]\s*(.+)$/.exec(p) || /^([A-Fa-f])\s+(.+)$/.exec(p);
      if (m) out.push(trim(m[2]));
      else { allLetter = false; break; }
    }
    if (allLetter) return out;
    // 单行内联多个选项：A.xxx B.xxx C.xxx
    const re = /(?:^|\s)([A-Fa-f])[\.．、:：\)）]\s*/g;
    const ms = [];
    let mm;
    while ((mm = re.exec(s))) ms.push(mm);
    if (ms.length >= 2) {
      const res = [];
      for (let i = 0; i < ms.length; i++) {
        const st = ms[i].index + ms[i][0].length;
        const en = i + 1 < ms.length ? ms[i + 1].index : s.length;
        res.push(trim(s.slice(st, en)));
      }
      return res.map((x) => x.replace(/^[、，,;；\s]+/, '').trim());
    }
    // 没有字母标记的多行/多段
    if (parts.length >= 2) return parts;
    return [];
  }

  /* 把 "A. 甲 B. 乙 C. 丙" 这种一行多个选项拆开；返回 null 表示不是一行多选项 */
  function splitInlineOptions(firstLetter, rest) {
    const re = /(?:^|\s)([A-Fa-f])[\.．、:：\)）]\s*/g;
    const ms = [];
    let m;
    while ((m = re.exec(rest))) ms.push({ letter: m[1].toUpperCase(), index: m.index, len: m[0].length });
    if (!ms.length) return null;
    const out = [];
    const lead = trim(rest.slice(0, ms[0].index));
    if (lead) out.push({ letter: firstLetter.toUpperCase(), text: lead });
    for (let i = 0; i < ms.length; i++) {
      const st = ms[i].index + ms[i].len;
      const en = i + 1 < ms.length ? ms[i + 1].index : rest.length;
      out.push({ letter: ms[i].letter, text: trim(rest.slice(st, en)) });
    }
    return out.length >= 2 ? out : null;
  }

  function normOptions(v) {
    let arr = [];
    if (Array.isArray(v)) arr = v.map((x) => trim(x));
    else if (v && typeof v === 'object') arr = Object.keys(v).sort().map((k) => trim(v[k]));
    else if (typeof v === 'string') arr = splitOptionsText(v);
    // 去掉数组元素自带的 "A. " 前缀
    arr = arr.map((x) => x.replace(/^[A-Fa-f]\s*[\.．、:：\)）]\s*/, '').trim());
    return arr.filter((x) => x !== '');
  }

  function subjectFromFile(name) {
    let base = String(name || '').replace(/\.[^.]+$/, '').trim();
    base = base.replace(/[（(]\s*\d+\s*[）)]$/g, '');
    base = base.replace(/(非?选择题|复习提纲|复习题|练习题|练习|题库|试题|题目|整理)$/g, '').trim();
    return base || '未分类';
  }

  function inferType(q) {
    const options = Array.isArray(q.options) ? q.options.filter((x) => trim(x) !== '') : [];
    const letters = extractLetters(q.answer, options);
    if (options.length >= 2) return letters.length > 1 ? 'multi' : 'single';
    const stem = String(q.stem || '');
    if (/填空|（\s*）|\(\s*\)|_{2,}/.test(stem)) return 'fill';
    return 'short';
  }

  /* 最终统一题目字段（不含 id，id 由 app 层生成） */
  function finalize(raw, defaults) {
    defaults = defaults || {};
    const q = {
      subject: trim(raw.subject) || defaults.subject || '未分类',
      type: normType(raw.type),
      stem: trim(raw.stem),
      options: normOptions(raw.options),
      answer: '',
      analysis: trim(raw.analysis),
      source: raw.source || defaults.source || 'manual',
      chapter: trim(raw.chapter),
      analysisAI: !!raw.analysisAI,
      note: trim(raw.note),
    };
    if (!q.type) q.type = inferType({ ...q, answer: raw.answer });
    if (q.type === 'judge') {
      if (q.options.length < 2) q.options = ['正确', '错误'];
      const l = extractLetters(raw.answer, q.options);
      q.answer = l || '';
      if (q.answer && q.answer.length > 1) q.answer = q.answer[0];
    } else if (q.type === 'single' || q.type === 'multi') {
      q.answer = extractLetters(raw.answer, q.options);
      if (q.type === 'single' && q.answer.length > 1) q.type = 'multi';
    } else {
      q.answer = trim(raw.answer);
      delete q.options;
    }
    q.status = computeStatus(q);
    return q;
  }

  function computeStatus(q) {
    if (!q.stem || !trim(q.stem)) return 'incomplete';
    const t = q.type;
    if (t === 'single' || t === 'multi' || t === 'judge') {
      const opts = Array.isArray(q.options) ? q.options : [];
      if (opts.length < 2) return 'incomplete';
      if (!q.answer) return 'incomplete';
      const ls = String(q.answer).toUpperCase().replace(/[^A-F]/g, '');
      if (!ls) return 'incomplete';
      for (const ch of ls) if (ch.charCodeAt(0) - 65 >= opts.length) return 'incomplete';
      if (t === 'single' && ls.length !== 1) return 'incomplete';
      if (t === 'judge' && ls.length !== 1) return 'incomplete';
      return 'ok';
    }
    if (t === 'fill' || t === 'short') {
      return q.answer && trim(q.answer) ? 'ok' : 'incomplete';
    }
    return 'incomplete';
  }

  /* ---------- JSON / CSV / TXT ---------- */
  const FIELD_ALIASES = {
    stem: ['题干', '题目', '问题', '内容', 'question', 'stem', 'title', '题', 'questiontext'],
    answer: ['答案', '正确答案', 'answer', 'key', 'rightanswer'],
    analysis: ['解析', '答案解析', '说明', '答疑', '分析', 'explanation', 'analysis', 'answeranalysis'],
    type: ['题型', '类型', '题目类型', '类型题', 'type', 'questiontype'],
    subject: ['科目', '学科', '课程', '分类', 'subject', 'course', 'category'],
    options: ['选项', 'options', 'choices'],
  };

  function rowToRaw(obj) {
    if (obj == null) return { stem: '' };
    if (typeof obj === 'string') return { stem: trim(obj) };
    const keyMap = new Map();
    Object.keys(obj).forEach((k) => keyMap.set(normKey(k), k));
    const get = (names) => {
      for (const n of names) {
        const k = keyMap.get(normKey(n));
        if (k !== undefined && obj[k] !== undefined && obj[k] !== null && obj[k] !== '') return obj[k];
      }
      return undefined;
    };
    const raw = {
      stem: get(FIELD_ALIASES.stem),
      answer: get(FIELD_ALIASES.answer),
      analysis: get(FIELD_ALIASES.analysis),
      type: get(FIELD_ALIASES.type),
      subject: get(FIELD_ALIASES.subject),
      chapter: get(['章节', '章节名', 'chapter', '模块']),
    };
    const ov = get(FIELD_ALIASES.options);
    let options = [];
    if (Array.isArray(ov)) options = ov.map(trim);
    else if (ov && typeof ov === 'object') options = Object.keys(ov).sort().map((k) => trim(ov[k]));
    else if (typeof ov === 'string') options = splitOptionsText(ov);
    else {
      for (let i = 0; i < 6; i++) {
        const L = String.fromCharCode(65 + i);
        const v = get([L, '选项' + L, '选项' + (i + 1), 'option' + L.toLowerCase(), 'option' + (i + 1)]);
        if (v !== undefined) options[i] = trim(v);
      }
      options = options.map((x) => (x === undefined ? '' : x));
      while (options.length && !options[options.length - 1]) options.pop();
    }
    raw.options = options;
    return raw;
  }

  function parseJson(text, fileName) {
    let data;
    try { data = JSON.parse(String(text).replace(/^\uFEFF/, '')); }
    catch (e) { throw new Error('JSON 解析失败：' + e.message); }
    let arr = null;
    if (Array.isArray(data)) arr = data;
    else if (data && Array.isArray(data.questions)) arr = data.questions;
    else if (data && Array.isArray(data.data)) arr = data.data;
    else if (data && Array.isArray(data.items)) arr = data.items;
    else if (data && Array.isArray(data.list)) arr = data.list;
    if (!arr) throw new Error('JSON 需为题目数组，或 { "questions": [ ... ] }');
    const subject = subjectFromFile(fileName);
    return arr.map((o) => finalize(rowToRaw(o), { subject, source: 'json' }));
  }

  function parseCsvRows(text) {
    const s = String(text).replace(/^\uFEFF/, '');
    const rows = [];
    let row = [], cell = '', inQ = false;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (inQ) {
        if (c === '"') {
          if (s[i + 1] === '"') { cell += '"'; i++; }
          else inQ = false;
        } else cell += c;
      } else if (c === '"') inQ = true;
      else if (c === ',') { row.push(cell); cell = ''; }
      else if (c === '\r') { /* skip */ }
      else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
      else cell += c;
    }
    if (cell.length || row.length) { row.push(cell); rows.push(row); }
    return rows.filter((r) => r.some((c) => trim(c) !== ''));
  }

  function parseCsv(text, fileName) {
    const rows = parseCsvRows(text);
    if (!rows.length) throw new Error('CSV 为空');
    const headers = rows[0].map((h) => trim(h));
    const stemIdx = headers.findIndex((h) => FIELD_ALIASES.stem.includes(normKey(h)));
    const hasHeader = stemIdx >= 0;
    if (!hasHeader) throw new Error('CSV 首行需为列名，且至少包含「题干」列（如：题干,选项A,选项B,选项C,选项D,答案,解析,题型,科目）');
    const subject = subjectFromFile(fileName);
    const out = [];
    for (let r = 1; r < rows.length; r++) {
      const o = {};
      headers.forEach((h, i) => { if (h) o[h] = rows[r][i] === undefined ? '' : rows[r][i]; });
      if (!trim(o[headers[stemIdx]])) continue;
      out.push(finalize(rowToRaw(o), { subject, source: 'csv' }));
    }
    return out;
  }

  function parseTxt(text, fileName) {
    const lines = String(text).replace(/^\uFEFF/, '').replace(/\r/g, '').split('\n');
    const subject = subjectFromFile(fileName);
    const markerRe = /^[【\[]\s*(题干|题目|问题|选项|答案|解析|题型|类型|科目|学科)\s*[】\]]\s*(.*)$/;
    const raws = [];
    let cur = null, last = null, optLines = [];
    const flush = () => {
      if (!cur) return;
      const raw = {
        stem: cur.stem || '',
        options: optLines.length ? (splitOptionsText(optLines.join('\n')).length ? splitOptionsText(optLines.join('\n')) : optLines.slice()) : (cur.options || []),
        answer: cur.answer || '',
        analysis: cur.analysis || '',
        type: cur.type || '',
        subject: cur.subject || '',
      };
      raws.push(raw);
      cur = null; last = null; optLines = [];
    };
    for (const rawLine of lines) {
      const line = trim(rawLine);
      const m = markerRe.exec(line);
      if (m) {
        const key = m[1], val = trim(m[2]);
        if (key === '题干' || key === '题目' || key === '问题') {
          flush();
          cur = { stem: val };
          last = 'stem';
        } else {
          if (!cur) cur = {};
          if (key === '选项') { last = 'option'; if (val) optLines.push(val); }
          else if (key === '答案') { cur.answer = val; last = 'answer'; }
          else if (key === '解析') { cur.analysis = val; last = 'analysis'; }
          else if (key === '题型' || key === '类型') { cur.type = val; last = null; }
          else if (key === '科目' || key === '学科') { cur.subject = val; last = null; }
        }
        continue;
      }
      if (!cur) continue;
      if (last === 'option') { if (line) optLines.push(line); }
      else if (last === 'stem' || last === 'answer' || last === 'analysis') {
        if (line) cur[last] = (cur[last] ? cur[last] + '\n' : '') + line;
      }
    }
    flush();
    if (!raws.length) throw new Error('TXT 未识别到题目：请使用【题干】【选项】【答案】【解析】【题型】【科目】标记格式');
    return raws.map((r) => finalize(r, { subject, source: 'txt' }));
  }

  /* ---------- 纯 JS inflate（RFC1951 raw deflate），不依赖 DecompressionStream ---------- */
  function inflateRaw(data) {
    const src = data instanceof Uint8Array ? data : new Uint8Array(data);
    let pos = 0, bitbuf = 0, bitcnt = 0;
    let outBuf = new Uint8Array(Math.max(1024, src.length * 3));
    let outLen = 0;
    function ensure(n) {
      if (outLen + n <= outBuf.length) return;
      let cap = outBuf.length;
      while (cap < outLen + n) cap *= 2;
      const nb = new Uint8Array(cap); nb.set(outBuf.subarray(0, outLen)); outBuf = nb;
    }
    function pushByte(b) { ensure(1); outBuf[outLen++] = b; }
    function bits(n) {
      while (bitcnt < n) {
        if (pos >= src.length) throw new Error('压缩数据不完整');
        bitbuf |= src[pos++] << bitcnt;
        bitcnt += 8;
      }
      const v = bitbuf & ((1 << n) - 1);
      bitbuf >>>= n; bitcnt -= n;
      return v;
    }
    function buildHuffman(lengths) {
      let maxLen = 0;
      for (let i = 0; i < lengths.length; i++) if (lengths[i] > maxLen) maxLen = lengths[i];
      const counts = new Array(maxLen + 1).fill(0);
      for (const l of lengths) if (l) counts[l]++;
      const offs = new Array(maxLen + 1).fill(0);
      for (let len = 1; len <= maxLen; len++) offs[len] = offs[len - 1] + counts[len - 1];
      const symbols = new Array(lengths.length).fill(0);
      const off = offs.slice();
      for (let sym = 0; sym < lengths.length; sym++) { const l = lengths[sym]; if (l) symbols[off[l]++] = sym; }
      return { counts, symbols, maxLen };
    }
    function decode(h) {
      let code = 0, first = 0, index = 0;
      for (let len = 1; len <= h.maxLen; len++) {
        code |= bits(1);
        const count = h.counts[len] || 0;
        if (code - count < first) return h.symbols[index + (code - first)];
        index += count;
        first += count; first <<= 1; code <<= 1;
      }
      throw new Error('Huffman 解码失败');
    }
    const lenBase = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
    const lenExtra = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
    const distBase = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
    const distExtra = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
    const order = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
    let fixedLit = null, fixedDist = null;
    let finalBlock = false;
    while (!finalBlock) {
      finalBlock = bits(1) === 1;
      const type = bits(2);
      if (type === 0) {
        bitbuf = 0; bitcnt = 0; // 丢弃当前字节剩余位，对齐到字节
        if (pos + 4 > src.length) throw new Error('存储块数据不完整');
        const len = src[pos] | (src[pos + 1] << 8);
        const nlen = src[pos + 2] | (src[pos + 3] << 8);
        pos += 4;
        if ((len ^ 0xffff) !== nlen) throw new Error('存储块长度校验失败');
        if (pos + len > src.length) throw new Error('存储块数据不完整');
        ensure(len);
        outBuf.set(src.subarray(pos, pos + len), outLen);
        outLen += len; pos += len;
        continue;
      }
      let litH, distH;
      if (type === 1) {
        if (!fixedLit) {
          const ll = new Array(288);
          for (let i = 0; i < 144; i++) ll[i] = 8;
          for (let i = 144; i < 256; i++) ll[i] = 9;
          for (let i = 256; i < 280; i++) ll[i] = 7;
          for (let i = 280; i < 288; i++) ll[i] = 8;
          fixedLit = buildHuffman(ll);
          fixedDist = buildHuffman(new Array(32).fill(5));
        }
        litH = fixedLit; distH = fixedDist;
      } else if (type === 2) {
        const hlit = bits(5) + 257, hdist = bits(5) + 1, hclen = bits(4) + 4;
        const codeLens = new Array(19).fill(0);
        for (let i = 0; i < hclen; i++) codeLens[order[i]] = bits(3);
        const codeH = buildHuffman(codeLens);
        const lengths = new Array(hlit + hdist).fill(0);
        let i = 0;
        while (i < hlit + hdist) {
          const sym = decode(codeH);
          if (sym < 16) lengths[i++] = sym;
          else if (sym === 16) {
            if (i === 0) throw new Error('码长重复错误');
            const prev = lengths[i - 1]; const rep = bits(2) + 3;
            for (let k = 0; k < rep; k++) { if (i >= lengths.length) throw new Error('码长表越界'); lengths[i++] = prev; }
          } else if (sym === 17) {
            const rep = bits(3) + 3;
            for (let k = 0; k < rep; k++) { if (i >= lengths.length) throw new Error('码长表越界'); lengths[i++] = 0; }
          } else if (sym === 18) {
            const rep = bits(7) + 11;
            for (let k = 0; k < rep; k++) { if (i >= lengths.length) throw new Error('码长表越界'); lengths[i++] = 0; }
          } else throw new Error('非法码长符号');
        }
        litH = buildHuffman(lengths.slice(0, hlit));
        distH = buildHuffman(lengths.slice(hlit));
      } else throw new Error('不支持的压缩块类型');
      while (true) {
        const sym = decode(litH);
        if (sym < 256) pushByte(sym);
        else if (sym === 256) break;
        else {
          const li = sym - 257;
          if (li >= lenBase.length) throw new Error('非法长度码');
          const len = lenBase[li] + (lenExtra[li] ? bits(lenExtra[li]) : 0);
          const ds = decode(distH);
          if (ds >= distBase.length) throw new Error('非法距离码');
          const dist = distBase[ds] + (distExtra[ds] ? bits(distExtra[ds]) : 0);
          if (dist > outLen) throw new Error('非法回溯距离');
          ensure(len);
          for (let k = 0; k < len; k++) { outBuf[outLen] = outBuf[outLen - dist]; outLen++; }
        }
      }
    }
    return outBuf.subarray(0, outLen);
  }

  /* ---------- DOCX：ZIP 读取 ---------- */
  async function unzipEntry(arrayBuffer, entryName) {
    const buf = arrayBuffer instanceof ArrayBuffer ? arrayBuffer : arrayBuffer.buffer;
    const view = new DataView(buf);
    const bytes = new Uint8Array(buf);
    // 找 EOCD
    let eocd = -1;
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65535); i--) {
      if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('文件不是有效的 DOCX（找不到 ZIP 目录）');
    const count = view.getUint16(eocd + 10, true);
    let p = view.getUint32(eocd + 16, true);
    const dec = new TextDecoder('utf-8');
    for (let k = 0; k < count; k++) {
      if (p + 46 > bytes.length || view.getUint32(p, true) !== 0x02014b50) break;
      const method = view.getUint16(p + 10, true);
      const compSize = view.getUint32(p + 20, true);
      const nameLen = view.getUint16(p + 28, true);
      const extraLen = view.getUint16(p + 30, true);
      const cmtLen = view.getUint16(p + 32, true);
      const localOff = view.getUint32(p + 42, true);
      const name = dec.decode(bytes.subarray(p + 46, p + 46 + nameLen));
      if (name === entryName) {
        if (localOff + 30 > bytes.length || view.getUint32(localOff, true) !== 0x04034b50) throw new Error('ZIP 本地头损坏');
        const lNameLen = view.getUint16(localOff + 26, true);
        const lExtraLen = view.getUint16(localOff + 28, true);
        const start = localOff + 30 + lNameLen + lExtraLen;
        const data = bytes.subarray(start, start + compSize);
        if (method === 0) return data;
        if (method === 8) {
          // 优先用纯 JS inflate，兼容没有 DecompressionStream 的 WebView；失败时再尝试浏览器原生解压
          try { return inflateRaw(data); }
          catch (e) {
            if (typeof DecompressionStream !== 'undefined' && typeof Blob !== 'undefined' && typeof Response !== 'undefined') {
              try {
                const ds = new DecompressionStream('deflate-raw');
                const stream = new Blob([data]).stream().pipeThrough(ds);
                const ab = await new Response(stream).arrayBuffer();
                return new Uint8Array(ab);
              } catch (e2) { /* 继续抛出原错误 */ }
            }
            throw new Error('DOCX 解压失败：' + e.message);
          }
        }
        throw new Error('DOCX 使用了不支持的压缩方式(' + method + ')');
      }
      p += 46 + nameLen + extraLen + cmtLen;
    }
    throw new Error('DOCX 内找不到 ' + entryName);
  }

  /* ---------- DOCX：XML → blocks ---------- */
  function paragraphText(pXml) {
    let out = '';
    const re = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\b[^>]*\/>|<w:(?:br|cr)\b[^>]*\/>/g;
    let m;
    while ((m = re.exec(pXml))) {
      if (m[1] !== undefined) out += decodeXml(m[1]);
      else if (m[0].indexOf('<w:tab') === 0) out += '\t';
      else out += '\n';
    }
    return out;
  }

  function findBlockClose(xml, startPos, tag) {
    const re = new RegExp('<(/?)' + tag + '\\b[^>]*>', 'g');
    re.lastIndex = startPos;
    let depth = 0, m;
    while ((m = re.exec(xml))) {
      if (m[1] === '/') {
        depth--;
        if (depth === 0) return re.lastIndex;
      } else if (!/\/>$/.test(m[0])) {
        depth++;
      }
    }
    return -1;
  }

  function parseTableXml(tXml) {
    const rows = [];
    let prev = [];
    const trRe = /<w:tr\b[\s\S]*?<\/w:tr>/g;
    let tm;
    while ((tm = trRe.exec(tXml))) {
      const rowXml = tm[0];
      const cells = [];
      let col = 0;
      const rowsBefore = /<w:gridBefore\b[^>]*w:val="(\d+)"/.exec(rowXml);
      if (rowsBefore) { for (let i = 0; i < +rowsBefore[1]; i++) cells[col++] = ''; }
      const tcRe = /<w:tc\b[\s\S]*?<\/w:tc>/g;
      let cm;
      while ((cm = tcRe.exec(rowXml))) {
        const tc = cm[0];
        const spanM = /<w:gridSpan\b[^>]*w:val="(\d+)"/.exec(tc);
        const span = spanM ? Math.max(1, parseInt(spanM[1], 10)) : 1;
        const vM = /<w:vMerge\b([^>]*)\/>/.exec(tc);
        let val = '';
        if (vM && !/w:val="restart"/.test(vM[1])) {
          val = prev[col] || '';
        } else {
          const parts = [];
          const pRe = /<w:p\b[\s\S]*?<\/w:p>/g;
          let pm;
          while ((pm = pRe.exec(tc))) {
            const s = paragraphText(pm[0]).trim();
            if (s) parts.push(s);
          }
          val = parts.join('\n');
        }
        cells[col] = val;
        for (let k = 1; k < span; k++) cells[col + k] = '';
        col += span;
      }
      for (let i = 0; i < col; i++) if (cells[i] === undefined) cells[i] = '';
      if (col > 0) { rows.push(cells); prev = cells; }
    }
    return rows;
  }

  function parseDocxXml(xml) {
    const s = String(xml);
    const bodyStart = s.indexOf('<w:body');
    let body = s;
    if (bodyStart >= 0) {
      const bodyEnd = s.indexOf('</w:body>', bodyStart);
      body = bodyEnd >= 0 ? s.slice(bodyStart, bodyEnd + 9) : s.slice(bodyStart);
    }
    const blocks = [];
    let pos = 0;
    const re = /<w:tbl\b|<w:p\b/g;
    while (true) {
      re.lastIndex = pos;
      const m = re.exec(body);
      if (!m) break;
      const start = m.index;
      if (m[0].indexOf('<w:tbl') === 0) {
        const end = findBlockClose(body, start, 'w:tbl');
        if (end < 0) break;
        blocks.push({ t: 'table', rows: parseTableXml(body.slice(start, end)) });
        pos = end;
      } else {
        const openEnd = body.indexOf('>', start);
        if (openEnd < 0) break;
        if (body[openEnd - 1] === '/') { blocks.push({ t: 'p', text: '' }); pos = openEnd + 1; continue; }
        const close = body.indexOf('</w:p>', openEnd);
        if (close < 0) break;
        blocks.push({ t: 'p', text: paragraphText(body.slice(start, close + 6)) });
        pos = close + 6;
      }
    }
    return blocks;
  }

  /* ---------- 表格 → 题目 ---------- */
  function classifyHeaderCell(h) {
    if (/^(题干|题目|问题|question|stem|title)$/.test(h)) return { f: 'stem' };
    if (/^(答案|正确答案|参考答案|answer|key)$/.test(h)) return { f: 'answer' };
    if (/^(解析|答案解析|答疑|说明|analysis|explanation)$/.test(h)) return { f: 'analysis' };
    if (/^(题型|类型|题目类型|type|questiontype)$/.test(h)) return { f: 'type' };
    if (/^(科目|学科|课程|subject|course)$/.test(h)) return { f: 'subject' };
    let m = /^(?:选项|option)?([a-f])$/.exec(h);
    if (m) return { f: 'option', letter: m[1].toUpperCase() };
    m = /^(?:选项|option)([1-6])$/.exec(h);
    if (m) return { f: 'option', letter: String.fromCharCode(64 + Number(m[1])) };
    if (/^(选项|options?|choices?)$/.test(h)) return { f: 'options' };
    if (/^(章节|模块|chapter)$/.test(h)) return { f: 'chapter' };
    return null;
  }

  function detectHeader(rows) {
    if (!Array.isArray(rows) || !rows.length) return { ok: false };
    const limit = Math.min(rows.length, 3);
    for (let r = 0; r < limit; r++) {
      const map = { optionCols: [], headerRow: r, ok: false };
      rows[r].forEach((cell, i) => {
        const h = normKey(cell);
        if (!h) return;
        const c = classifyHeaderCell(h);
        if (!c) return;
        if (c.f === 'option') map.optionCols.push({ col: i, letter: c.letter });
        else if (map[c.f] === undefined) map[c.f] = i;
      });
      if (map.stem !== undefined && (map.answer !== undefined || map.optionsCol !== undefined || map.optionCols.length)) {
        map.ok = true;
        return map;
      }
    }
    return { ok: false };
  }

  function tableToDrafts(rows, map, defaults) {
    const out = [];
    const dataStart = (map.headerRow === undefined || map.headerRow < 0) ? 0 : map.headerRow + 1;
    const data = rows.slice(dataStart);
    for (const row of data) {
      if (!row || !row.some((c) => trim(c) !== '')) continue;
      const raw = {};
      raw.stem = map.stem !== undefined ? row[map.stem] : '';
      if (map.answer !== undefined) raw.answer = row[map.answer];
      if (map.analysis !== undefined) raw.analysis = row[map.analysis];
      if (map.type !== undefined) raw.type = row[map.type];
      if (map.subject !== undefined) raw.subject = row[map.subject];
      if (map.chapter !== undefined) raw.chapter = row[map.chapter];
      let options = [];
      if (map.optionCols && map.optionCols.length) {
        const sorted = [...map.optionCols].sort((a, b) => a.letter.localeCompare(b.letter));
        options = sorted.map((o) => trim(row[o.col])).filter((x) => x !== '');
      }
      if (!options.length && map.optionsCol !== undefined) options = splitOptionsText(row[map.optionsCol]);
      raw.options = options;
      out.push(finalize(raw, { subject: defaults && defaults.subject, source: (defaults && defaults.source) || 'docx' }));
    }
    return out;
  }

  function tableToText(rows) {
    return rows.map((r) => r.map((c) => trim(c)).join(' | ')).join('\n');
  }

  /* ---------- DOCX：两种正文版式 ---------- */
  function finalizeChoiceCur(cur, subject) {
    const options = [];
    cur.options.forEach((x) => { if (x !== undefined && trim(x) !== '') options.push(trim(x)); });
    const q = finalize(
      {
        stem: cur.stem,
        options,
        answer: cur.answer,
        analysis: cur.analysis,
        type: cur.type || 'single',
        subject,
        source: 'docx',
        chapter: cur.chapter,
      },
      { subject }
    );
    // 答案字母对应到选项正文的校验
    if (options.length && cur.answerText) {
      const L = String(cur.answer || '').trim().toUpperCase().replace(/[^A-F]/g, '')[0];
      const idx = L ? L.charCodeAt(0) - 65 : -1;
      if (idx >= 0 && options[idx] !== undefined && normText(options[idx]) !== normText(cur.answerText)) {
        q.note = '答案字母与选项正文不一致，请核对';
      }
    }
    if (!options.length) q.note = '缺少选项（原题可能含图片或格式丢失）';
    else if (!q.answer) q.note = q.note || '缺少答案';
    return q;
  }

  function parseChoiceEls(els, subject) {
    const qs = [], tables = [], warnings = [];
    let cur = null, lastQ = null, chapter = '';
    const flush = () => {
      if (!cur) return;
      const q = finalizeChoiceCur(cur, subject);
      if (q.stem) { qs.push(q); lastQ = q; }
      cur = null;
    };
    const headingRe = /^ER\s+\d+/;
    for (const e of els) {
      if (e.k === 't') {
        const hdr = detectHeader(e.rows);
        if (hdr.ok) qs.push(...tableToDrafts(e.rows, hdr, { subject, source: 'docx' }));
        else if (cur) { cur.analysis = (cur.analysis ? cur.analysis + '\n' : '') + tableToText(e.rows); }
        else if (lastQ) { lastQ.analysis = (lastQ.analysis ? lastQ.analysis + '\n' : '') + tableToText(e.rows); }
        else { tables.push(e.rows); warnings.push('表格未识别为题目表，已保留待手动映射'); }
        continue;
      }
      const line = e.v;
      if (headingRe.test(line)) { flush(); chapter = line; continue; }
      const mNum = /^(\d{1,3})[\.、．]\s*(.*)$/.exec(line);
      if (mNum) {
        flush();
        cur = { num: mNum[1], stem: trim(mNum[2]), options: [], answer: '', answerText: '', analysis: '', chapter, type: 'single', _phase: 'stem' };
        continue;
      }
      if (!cur) continue; // 标题 / 目录 / 页眉等
      // 答案行
      let mAns = /^[【\[]?\s*(?:参考答案|正确答案|答案)\s*[】\]]?\s*[:：]?\s*([A-Fa-f](?:\s*[,，、\/]?\s*[A-Fa-f])*)\s*(?:[：:]\s*(.*))?$/.exec(line);
      if (mAns && (cur._phase === 'stem' || cur._phase === 'opt')) {
        cur.answer = mAns[1].toUpperCase().replace(/[^A-F]/g, '');
        cur.answerText = trim(mAns[2] || '');
        cur._phase = 'ans';
        continue;
      }
      const mJx = /^(?:[【\[]\s*(?:解析|答案解析)\s*[】\]]\s*[:：]?\s*|(?:解析|答案解析)\s*[:：]\s*)(.*)$/.exec(line);
      if (mJx) { cur.analysis = trim(mJx[1]); cur._phase = 'analysis'; continue; }
      if (cur._phase === 'stem' || cur._phase === 'opt') {
        const mOpt = /^([A-Fa-f])[\s\.．、:：\)）]+(.+)$/.exec(line);
        if (mOpt) {
          const L = mOpt[1].toUpperCase();
          const inline = splitInlineOptions(L, trim(mOpt[2]));
          if (inline) {
            inline.forEach((o) => { const k = o.letter.charCodeAt(0) - 65; if (k >= 0 && k < 6) cur.options[k] = o.text; });
            cur._phase = 'opt';
            continue;
          }
          const li = L.charCodeAt(0) - 65;
          if (cur.options[li] === undefined) { cur.options[li] = trim(mOpt[2]); cur._phase = 'opt'; }
          else { // 重复字母 → 视为上一选项的续行
            let lastIdx = -1;
            for (let i = 0; i < 6; i++) if (cur.options[i] !== undefined) lastIdx = i;
            if (lastIdx >= 0) cur.options[lastIdx] += '\n' + line;
          }
          continue;
        }
      }
      if (cur._phase === 'stem') cur.stem += '\n' + line;
      else if (cur._phase === 'opt') {
        let lastIdx = -1;
        for (let i = 0; i < 6; i++) if (cur.options[i] !== undefined) lastIdx = i;
        if (lastIdx >= 0) cur.options[lastIdx] += '\n' + line;
      } else if (cur._phase === 'ans') cur.answerText += (cur.answerText ? '\n' : '') + line;
      else if (cur._phase === 'analysis') cur.analysis += (cur.analysis ? '\n' : '') + line;
    }
    flush();
    return { questions: qs, tables, warnings };
  }

  function finalizeShortCur(cur, subject) {
    const raw = cur.raw;
    let stem = raw, answer = '';
    const qw = /^(简述|试述|论述|叙述|说明|描述|列举|列出|比较|鉴别|分析|何|什么|为什么|如何|怎样|请|试|案例|病例)/.test(raw);
    const m = /^(.{1,30}?)[：:]\s*(.+)$/.exec(raw);
    if (m && !qw && !/[？?]/.test(raw) && m[1].length <= 22 && m[2].length >= 6) {
      stem = '名词解释：' + trim(m[1]);
      answer = trim(m[2]);
      if (cur.lines.length) answer += '\n' + cur.lines.join('\n');
      if (cur.attachments.length) answer += '\n' + cur.attachments.join('\n');
    } else {
      const parts = cur.lines.slice();
      if (cur.attachments.length) parts.push(...cur.attachments);
      answer = parts.join('\n');
    }
    const q = finalize({ stem, answer, type: 'short', subject, source: 'docx', chapter: cur.section }, { subject });
    if (q.status !== 'ok') q.note = q.note || '缺少答案';
    return q;
  }

  function parseShortEls(els, subject) {
    const qs = [], tables = [], warnings = [];
    let cur = null, section = '';
    const headingRe = /^(?:[一二三四五六七八九十百]+、|（[一二三四五六七八九十]+）|\([一二三四五六七八九十]+\))\s*\S/;
    const flush = () => {
      if (!cur) return;
      const q = finalizeShortCur(cur, subject);
      if (q.stem) qs.push(q);
      cur = null;
    };
    for (let i = 0; i < els.length; i++) {
      const e = els[i];
      if (e.k === 't') {
        if (cur) cur.attachments.push(tableToText(e.rows));
        else {
          const hdr = detectHeader(e.rows);
          if (hdr.ok) qs.push(...tableToDrafts(e.rows, hdr, { subject, source: 'docx' }));
          else tables.push(e.rows);
        }
        continue;
      }
      const line = e.v;
      if (headingRe.test(line) && line.length <= 40) {
        let j = i + 1;
        while (j < els.length && els[j].k !== 'l') j++;
        const next = j < els.length ? els[j].v : '';
        const nextIsStart = /^\d{1,3}[\.、．]\s*\S/.test(next) || (headingRe.test(next) && next.length <= 40);
        if (nextIsStart || !cur) {
          flush();
          section = line;
          continue;
        }
        // 嵌套小标题（答案内）：并入上一题答案
        cur.lines.push(line);
        continue;
      }
      const mNum = /^(\d{1,3})[\.、．]\s*(.*)$/.exec(line);
      if (mNum) {
        flush();
        cur = { num: mNum[1], raw: trim(mNum[2]), lines: [], attachments: [], section };
        continue;
      }
      if (!cur) continue;
      cur.lines.push(line);
    }
    flush();
    return { questions: qs, tables, warnings };
  }

  function parseDocxBlocks(blocks, fileName) {
    const subject = subjectFromFile(fileName);
    const els = [];
    for (const b of blocks) {
      if (b.t === 'p') {
        const parts = String(b.text || '').replace(/\r/g, '').split('\n');
        for (const v of parts) { const s = trim(v); if (s) els.push({ k: 'l', v: s }); }
      } else if (b.t === 'table') {
        if (b.rows.some((r) => r.some((c) => trim(c) !== ''))) els.push({ k: 't', rows: b.rows });
      }
    }
    const answerCount = els.filter((e) => e.k === 'l' && /^答案\s*[:：]?\s*[A-Fa-f]/.test(e.v)).length;
    const qCount = els.filter((e) => e.k === 'l' && /^\d{1,3}[\.、．]\s*\S/.test(e.v)).length;
    const choice = answerCount >= 3 || (answerCount > 0 && qCount > 0 && answerCount >= qCount * 0.5);
    const res = choice ? parseChoiceEls(els, subject) : parseShortEls(els, subject);
    res.questions.forEach((q) => { q.subject = q.subject || subject; });
    const lineEls = els.filter((e) => e.k === 'l');
    const stats = {
      paragraphs: lineEls.length,
      tables: els.filter((e) => e.k === 't').length,
      answers: answerCount,
      numbered: qCount,
      firstLines: lineEls.slice(0, 4).map((e) => e.v.slice(0, 50)),
    };
    return { questions: res.questions, tables: res.tables, warnings: res.warnings, subject, format: choice ? 'choice' : 'short', stats };
  }

  async function parseDocxFile(arrayBuffer, fileName) {
    const data = await unzipEntry(arrayBuffer, 'word/document.xml');
    const xml = new TextDecoder('utf-8').decode(data);
    const blocks = parseDocxXml(xml);
    return parseDocxBlocks(blocks, fileName);
  }

  const ParserLib = {
    trim, normText, normKey, decodeXml, inflateRaw, splitInlineOptions,
    normType, TYPE_LABEL, extractLetters, splitOptionsText, normOptions,
    subjectFromFile, inferType, finalize, computeStatus,
    parseJson, parseCsv, parseCsvRows, parseTxt,
    unzipEntry, parseDocxXml, parseDocxBlocks, parseDocxFile,
    paragraphText, parseTableXml, detectHeader, classifyHeaderCell, tableToDrafts, tableToText,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = ParserLib;
  global.ParserLib = ParserLib;
})(typeof globalThis !== 'undefined' ? globalThis : this);
