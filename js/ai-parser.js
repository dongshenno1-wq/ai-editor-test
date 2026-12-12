/*
 * AI 私有数据解析器（测试版，自研）
 * 解析没勾「创建 PDF 兼容文件」的 .ai：提取 AIPrivateData 私有数据块，
 * 解压（ZStandard / Compressed / 纯 PostScript）后逐行解析 Illustrator
 * 的 PostScript 方言子集，生成编辑器可用的画板/图层 SVG 节点。
 * 参考原型：~/workspace/ai-parser/（Python 版已在真实文件上验证）。
 * 全程流式：解压分块喂给解析器，嵌入位图边读边降采样，
 * 不把整份解压程序（真实文件可达数百 MB）驻留内存。
 */
(function () {
  'use strict';

  var SVGNS = 'http://www.w3.org/2000/svg';
  var XLINK = 'http://www.w3.org/1999/xlink';
  var MAX_IMAGE_DIM = 1600;

  /* ---------------- 基础工具 ---------------- */
  function fmt(x) {
    if (typeof x === 'number') {
      if (!isFinite(x)) return '0';
      if (x === Math.round(x) && Math.abs(x) < 1e15) return String(Math.round(x));
      return String(Math.round(x * 10000) / 10000);
    }
    return String(x);
  }
  function clamp01(v) { return Math.min(1, Math.max(0, v)); }
  function hex2(v) {
    var s = Math.round(255 * clamp01(v)).toString(16);
    return s.length < 2 ? '0' + s : s;
  }
  // CMYK -> RGB 用印刷配置文件近似（Japan Color / FOGRA 类）三线性插值，
  // 而不是朴素 (1-c)(1-k) 公式：纯青 100% 在 Illustrator 里显示为
  // #00a1e9 蓝、纯红 (0,1,1,0) 为 #e60013，朴素公式会给出刺眼的
  // #00ffff / #ff0000，与原稿观感差很多。角点值取典型印刷配置文件。
  var CMYK_CORNERS = {
    // [c,m,y] 角点 -> RGB
    '000': [255, 255, 255], '100': [0, 161, 233], '010': [228, 0, 127],
    '001': [255, 237, 0], '110': [0, 0, 145], '101': [0, 166, 81],
    '011': [230, 0, 19], '111': [29, 29, 27]
  };
  function cmykToRgb(c, m, y, k) {
    c = clamp01(c); m = clamp01(m); y = clamp01(y); k = clamp01(k);
    var out = [0, 0, 0];
    for (var ci = 0; ci <= 1; ci++) for (var mi = 0; mi <= 1; mi++)
      for (var yi = 0; yi <= 1; yi++) {
        var w = (ci ? c : 1 - c) * (mi ? m : 1 - m) * (yi ? y : 1 - y);
        if (!w) continue;
        var corner = CMYK_CORNERS['' + ci + mi + yi];
        out[0] += w * corner[0]; out[1] += w * corner[1];
        out[2] += w * corner[2];
      }
    // K 向纯黑压暗（富黑近似：保留一点底色色相）
    var f = 1 - k;
    return [out[0] * f, out[1] * f, out[2] * f];
  }
  function cmykToHex(c, m, y, k) {
    var rgb = cmykToRgb(c, m, y, k);
    return '#' + hex2(rgb[0] / 255) + hex2(rgb[1] / 255) +
      hex2(rgb[2] / 255);
  }
  function grayToHex(g) { var v = hex2(1 - clamp01(g)); return '#' + v + v + v; }
  function rgbToHex(r, g, b) { return '#' + hex2(r) + hex2(g) + hex2(b); }

  // Uint8Array -> latin1 字符串（每字节一个码点，长度不变，可用下标定位字节）
  function latin1(u8, start, end) {
    start = start || 0;
    end = end === undefined ? u8.length : end;
    var out = '';
    for (var i = start; i < end; i += 32768) {
      out += String.fromCharCode.apply(null,
        u8.subarray(i, Math.min(end, i + 32768)));
    }
    return out;
  }
  function utf8Decode(bytes) {
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch (e) { return latin1(bytes); }
  }
  // PostScript 字面字符串解码（入参为 latin1 字符串，即原始字节）
  function decodePsString(raw) {
    var out = [];
    var i = 0;
    while (i < raw.length) {
      var ch = raw.charCodeAt(i);
      if (ch === 92 && i + 1 < raw.length) { // 反斜杠转义
        var nxt = raw[i + 1];
        var simple = { n: 10, r: 13, t: 9, b: 8, f: 12, '(': 40, ')': 41, '\\': 92 };
        if (nxt in simple) { out.push(simple[nxt]); i += 2; }
        else if (nxt >= '0' && nxt <= '7') {
          var j = i + 1, oct = '';
          while (j < raw.length && oct.length < 3 &&
                 raw[j] >= '0' && raw[j] <= '7') { oct += raw[j]; j++; }
          out.push(parseInt(oct, 8) & 0xFF);
          i = j;
        } else if (nxt === '\r' || nxt === '\n') {
          i += 2;
          if (nxt === '\r' && raw[i] === '\n') i++;
        } else { out.push(raw.charCodeAt(i + 1)); i += 2; }
      } else { out.push(ch); i++; }
    }
    var bytes = new Uint8Array(out);
    if (bytes.length >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF) {
      return new TextDecoder('utf-16be').decode(bytes.subarray(2));
    }
    if (bytes.length >= 4 && bytes[0] === 0 && bytes[2] === 0) {
      try { return new TextDecoder('utf-16be', { fatal: true }).decode(bytes); }
      catch (e) { /* 落到 UTF-8 */ }
    }
    return utf8Decode(bytes);
  }
  function basename(path) {
    return String(path || '').split(/[\\/]/).pop() || String(path || '');
  }
  function el(tag, attrs, text) {
    var node = document.createElementNS(SVGNS, tag);
    if (attrs) {
      for (var k in attrs) {
        if (attrs[k] !== null && attrs[k] !== undefined) {
          node.setAttribute(k, attrs[k]);
        }
      }
    }
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  /* ---------------- 私有数据提取 ---------------- */
  // 在 PDF 字节里定位 AIPrivateDataN 流，按编号顺序拼回完整私有数据
  function extractPrivateBlob(bytes) {
    var s = latin1(bytes);
    var marks = [], m;
    var re = /(\d+)\s+0\s+obj\b/g;
    while ((m = re.exec(s))) marks.push([+m[1], m.index + m[0].length, m.index]);
    var objs = {};
    for (var i = 0; i < marks.length; i++) {
      objs[marks[i][0]] = [marks[i][1],
        i + 1 < marks.length ? marks[i + 2 - 1][2] : bytes.length];
    }
    var mapping = {};
    var re2 = /AIPrivateData(\d+)\s+(\d+)\s+0\s+R/g;
    while ((m = re2.exec(s))) {
      if (!(+m[1] in mapping)) mapping[+m[1]] = +m[2];
    }
    var nums = Object.keys(mapping).map(Number).sort(function (a, b) { return a - b; });
    if (!nums.length) return null;
    var blocks = [], total = 0;
    nums.forEach(function (n) {
      var range = objs[mapping[n]];
      if (!range) return;
      var head = s.slice(range[0], Math.min(range[1], range[0] + 2000));
      var lm = /\/Length\s+(\d+)/.exec(head);
      var st = s.indexOf('stream', range[0]);
      if (st < 0 || st >= range[1]) return;
      st += 6;
      if (bytes[st] === 13 && bytes[st + 1] === 10) st += 2;
      else if (bytes[st] === 13 || bytes[st] === 10) st += 1;
      var end = lm ? st + (+lm[1]) : s.lastIndexOf('endstream', range[1]);
      if (end <= st) return;
      var block = bytes.subarray(st, Math.min(end, bytes.length));
      blocks.push(block);
      total += block.length;
    });
    if (!blocks.length) return null;
    var blob = new Uint8Array(total), off = 0;
    blocks.forEach(function (b) { blob.set(b, off); off += b.length; });
    return { blob: blob, blocks: blocks.length };
  }
  function hasPrivateData(buf) {
    var bytes = new Uint8Array(buf);
    var marker = 'AIPrivateData';
    outer:
    for (var j = 0; j <= bytes.length - marker.length; j++) {
      for (var k = 0; k < marker.length; k++) {
        if (bytes[j + k] !== marker.charCodeAt(k)) continue outer;
      }
      return true;
    }
    return false;
  }
  function ascii85Decode(u8) {
    var s = latin1(u8).trim();
    if (s.indexOf('<~') === 0) s = s.slice(2);
    if (s.slice(-2) === '~>') s = s.slice(0, -2);
    var out = [], group = [];
    for (var i = 0; i < s.length; i++) {
      var c = s[i];
      if (c === 'z' && !group.length) { out.push(0, 0, 0, 0); continue; }
      if (c <= ' ') continue;
      group.push(c.charCodeAt(0) - 33);
      if (group.length === 5) {
        var v = group[0] * 52200625 + group[1] * 614125 + group[2] * 7225 +
          group[3] * 85 + group[4];
        out.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255);
        group = [];
      }
    }
    if (group.length > 1) {
      while (group.length < 5) group.push(84);
      var v2 = group[0] * 52200625 + group[1] * 614125 + group[2] * 7225 +
        group[3] * 85 + group[4];
      var bytes = [(v2 >>> 24) & 255, (v2 >>> 16) & 255, (v2 >>> 8) & 255, v2 & 255];
      for (var j = 0; j < group.length - 1; j++) out.push(bytes[j]);
    }
    return new Uint8Array(out);
  }

  /* ---------------- 元数据（程序头部 2MB） ---------------- */
  function parseMetadata(headBytes, extraText) {
    var head = new TextDecoder('utf-8').decode(headBytes);
    var meta = {};
    function grab(pat, key, cast) {
      var m = pat.exec(head);
      if (m) meta[key] = cast ? cast(m[1].trim()) : m[1].trim();
    }
    grab(/%%Creator:\s*(.+)/, 'creator');
    grab(/%%AI8_CreatorVersion:\s*(.+)/, 'creatorVersion');
    grab(/%AI5_FileFormat\s+([\d.]+)/, 'fileFormat', parseFloat);
    grab(/%AI5_NumLayers:\s*(\d+)/, 'numLayers', parseInt);
    var m = /%%HiResBoundingBox:\s*([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)/.exec(head);
    if (m) meta.boundingBox = m.slice(1).map(Number);
    var header = head.split('%%EndComments')[0];
    var files = [], fm, fre = /%%(?:DocumentFiles:|\+)(.+)/g;
    while ((fm = fre.exec(header))) files.push(fm[1].trim());
    if (files.length) meta.documentFiles = files;
    meta.artboards = parseArtboards(head);
    if (extraText) {
      // 头部之外的画板元数据行（setup 超过 2MB 时），合并去重
      var seen = {};
      meta.artboards.forEach(function (b) {
        seen[b.name + '|' + b.position1 + '|' + b.position2] = true;
      });
      parseArtboards(extraText).forEach(function (b) {
        var key = b.name + '|' + b.position1 + '|' + b.position2;
        if (!seen[key]) { seen[key] = true; meta.artboards.push(b); }
      });
    }
    return meta;
  }
  function parseArtboards(head) {
    var boards = [], m, prevEnd = 0;
    var re = /ArtboardUUID/g;
    function lastMatch(pattern, text) {
      var found = null, mm;
      pattern.lastIndex = 0;
      while ((mm = pattern.exec(text))) found = mm;
      return found;
    }
    while ((m = re.exec(head))) {
      // 每个画板字典的字段都在其 ArtboardUUID 之前，字典只有几百字节；
      // 窗口若跨到前一个画板，必须取最后一个匹配，否则多画板会重复第一块。
      var win = head.slice(Math.max(prevEnd, m.index - 1500), m.index);
      prevEnd = m.index + m[0].length;
      var name = lastMatch(/%_?\(([^)]*)\)\s*\/UnicodeString \(Name\)/g, win);
      var p1 = lastMatch(/%_([-\d.]+)\s+([-\d.]+)\s*\/RealPointRelToROrigin\s*\n%_\s*\(PositionPoint1\)/g, win);
      var p2 = lastMatch(/%_([-\d.]+)\s+([-\d.]+)\s*\/RealPointRelToROrigin\s*\n%_\s*\(PositionPoint2\)/g, win);
      var ro = lastMatch(/%_([-\d.]+)\s+([-\d.]+)\s*\/RealPoint\s*\n%_\s*\(RulerOrigin\)/g, win);
      if (p1 && p2) {
        boards.push({
          name: name ? name[1] : '画板' + (boards.length + 1),
          position1: [+p1[1], +p1[2]],
          position2: [+p2[1], +p2[2]],
          rulerOrigin: ro ? [+ro[1], +ro[2]] : null,
          width: Math.abs(+p2[1] - +p1[1]),
          height: Math.abs(+p2[2] - +p1[2])
        });
      }
    }
    return boards;
  }

  /* ---------------- 嵌入位图：边读边降采样 ----------------
     数据布局：颜色平面（每像素 comp 字节交错）+ 可选 Alpha 平面。
     大图（如 7429×6901 CMYK+Alpha ≈ 256MB）只保留采样像素，
     不整份驻留。 */
  function RasterSink(w, h, comp, alpha) {
    this.w = w; this.h = h; this.comp = comp; this.alpha = !!alpha;
    this.stepX = Math.max(1, Math.ceil(w / MAX_IMAGE_DIM));
    this.stepY = Math.max(1, Math.ceil(h / MAX_IMAGE_DIM));
    this.outW = Math.max(1, Math.ceil(w / this.stepX));
    this.outH = Math.max(1, Math.ceil(h / this.stepY));
    this.chan = [];
    for (var c = 0; c < comp; c++) this.chan.push(new Uint8Array(this.outW * this.outH));
    this.alphaData = alpha ? new Uint8Array(this.outW * this.outH).fill(255) : null;
    this.pos = 0;                       // 已消费字节数（颜色+Alpha 平面）
    this.colorBytes = w * h * comp;
  }
  RasterSink.prototype.feed = function (u8) {
    var w = this.w, comp = this.comp, stepX = this.stepX, stepY = this.stepY;
    var outW = this.outW;
    var i = 0;
    while (i < u8.length) {
      var pos = this.pos;
      if (pos < this.colorBytes) {
        var pix = Math.floor(pos / comp);
        var y = Math.floor(pix / w), x = pix - y * w;
        if (y % stepY !== 0) {
          // 整行不采样：跳到下一行开头
          var skip = Math.min(u8.length - i, (w - x) * comp - (pos % comp));
          i += skip; this.pos += skip;
          continue;
        }
        if (x % stepX !== 0) {
          var skipX = Math.min(u8.length - i,
            (stepX - (x % stepX)) * comp - (pos % comp));
          i += skipX; this.pos += skipX;
          continue;
        }
        var outIdx = (y / stepY) * outW + (x / stepX);
        var ch = pos % comp;
        var take = Math.min(comp - ch, u8.length - i);
        for (var c = 0; c < take; c++) this.chan[ch + c][outIdx] = u8[i + c];
        i += take; this.pos += take;
      } else {
        // Alpha 平面
        var apos = pos - this.colorBytes;
        var ay = Math.floor(apos / w), ax = apos - ay * w;
        if (ay % stepY !== 0) {
          var askip = Math.min(u8.length - i, w - ax);
          i += askip; this.pos += askip;
          continue;
        }
        if (ax % stepX !== 0) {
          var askipX = Math.min(u8.length - i, stepX - (ax % stepX));
          i += askipX; this.pos += askipX;
          continue;
        }
        this.alphaData[(ay / stepY) * outW + (ax / stepX)] = u8[i];
        i++; this.pos++;
      }
    }
  };
  RasterSink.prototype.finish = function (colorspace) {
    var outW = this.outW, outH = this.outH, comp = this.comp;
    var canvas = document.createElement('canvas');
    canvas.width = outW; canvas.height = outH;
    var ctx = canvas.getContext('2d');
    var img = ctx.createImageData(outW, outH);
    var d = img.data, n = outW * outH;
    for (var i = 0; i < n; i++) {
      var r, g, b;
      if (comp === 4) {           // CMYK（Adobe 值，0=无墨）走配置文件近似
        var rgb = cmykToRgb(this.chan[0][i] / 255, this.chan[1][i] / 255,
          this.chan[2][i] / 255, this.chan[3][i] / 255);
        r = rgb[0]; g = rgb[1]; b = rgb[2];
      } else if (comp === 3) {
        r = this.chan[0][i]; g = this.chan[1][i]; b = this.chan[2][i];
      } else if (comp === 1) {
        r = g = b = this.chan[0][i];
      } else {
        throw new Error('不支持的位图通道数 ' + comp);
      }
      d[i * 4] = r; d[i * 4 + 1] = g; d[i * 4 + 2] = b;
      d[i * 4 + 3] = this.alphaData ? this.alphaData[i] : 255;
    }
    ctx.putImageData(img, 0, 0);
    var href = this.alphaData
      ? canvas.toDataURL('image/png')
      : canvas.toDataURL('image/jpeg', 0.88);
    return { href: href, outW: outW, outH: outH };
  };

  /* ---------------- 分词（单行，无二进制数据） ---------------- */
  var TOKEN_RE = /(\s+)|(%[^\r\n]*)|(\((?:\\.|[^()\\]|\((?:\\.|[^()\\])*\))*\))|(<[0-9A-Fa-f\s]*>)|(\[)|(\])|(<<)|(>>)|(\/[^\s\[\]<>()/{}%]*)|([+-]?(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?)|([^\s\[\]<>()/{}%]+)/gy;
  function tokenizeLine(line, cb) {
    TOKEN_RE.lastIndex = 0;
    var m;
    while ((m = TOKEN_RE.exec(line))) {
      if (m[1] !== undefined || m[2] !== undefined) continue;   // 空白/注释
      if (m[3] !== undefined) cb('str', decodePsString(m[3].slice(1, -1)));
      else if (m[4] !== undefined) cb('hexstr', m[4].slice(1, -1).replace(/\s/g, ''));
      else if (m[5] !== undefined) cb('[', null);
      else if (m[6] !== undefined) cb(']', null);
      else if (m[7] !== undefined) cb('op', '<<');
      else if (m[8] !== undefined) cb('op', '>>');
      else if (m[9] !== undefined) cb('name', m[9].slice(1));
      else if (m[10] !== undefined) {
        cb('num', /[.eE]/.test(m[10]) ? parseFloat(m[10]) : parseInt(m[10], 10));
      } else if (m[11] !== undefined) cb('op', m[11]);
      if (TOKEN_RE.lastIndex >= line.length) break;
    }
  }

  /* ---------------- 解析器状态机 ---------------- */
  var KNOWN_IGNORED = {};
  ('As Ae A XW Xd XR O R Np NP gs ri i M J j d w XP XG XN Xh XH N AE ' +
   'Bn Pg Pb PB E Ap Bh showpage annotatepage grestore gsave setoverprint ' +
   'Xw Xy Br Bs Bd BD').split(' ').forEach(function (op) {
    KNOWN_IGNORED[op] = true;
  });

  function GState() {
    this.fill = '#000000';
    this.stroke = 'none';
    this.fillOpacity = 1;
    this.strokeOpacity = 1;
    this.width = 1;
    this.dash = null;
    this.dashPhase = 0;
    this.cap = 0;
    this.join = 0;
    this.miter = 10;
    this.gradient = null;      // [name, x1, y1, x2, y2]
    this.clipDepth = 0;
  }
  GState.prototype.copy = function () {
    var g = new GState();
    for (var k in this) g[k] = this[k];
    return g;
  };

  function Parser() {
    this.stack = [];
    this.gs = new GState();
    this.gsStack = [];
    this.defs = el('defs');
    this.root = el('g', { id: 'artwork' });
    this.groupStack = [this.root];
    this.path = [];
    this.cur = null;
    this.subStart = null;
    this.gradients = {};
    this.gradientCounter = 0;
    this.clipCounter = 0;
    this.inSetup = true;
    this.inGradientDef = null;
    this.inGradientGeom = false;
    this.gradientGeom = [];
    this.pendingGradientName = null;
    this.pendingRaster = null;
    this.pendingPlace = null;
    this.rasterSink = null;
    this.pendingDataBytes = 0;
    this.beginDataDeclared = null;
    this.layerNames = [];
    this.currentLayerGroup = null;
    this.counts = {};
    this.unsupported = {};
    this.fonts = {};
    this.images = [];
    this.placed = [];
    this.warnings = [];
    this.extent = [Infinity, Infinity, -Infinity, -Infinity];
    this.textState = null;
    this.skipSymbolDepth = 0;
    this.compoundStack = [];   // *u 复合路径缓冲帧
    this.nextHole = false;     // D=1 标记下一条子路径为复合路径的洞
    // 增量喂入的字节队列
    this.queue = [];
    this.queueHeadOff = 0;
    this.queueLen = 0;
    this.headChunks = [];
    this.headLen = 0;
    this.artboardLines = [];   // 全程捕获画板元数据行（可能在 2MB 头之后）
    this.totalFed = 0;
  }
  Parser.prototype.count = function (key) {
    this.counts[key] = (this.counts[key] || 0) + 1;
  };
  Parser.prototype.track = function (x, y) {
    var e = this.extent;
    if (x < e[0]) e[0] = x;
    if (y < e[1]) e[1] = y;
    if (x > e[2]) e[2] = x;
    if (y > e[3]) e[3] = y;
  };
  Parser.prototype.pop = function () {
    return this.stack.length ? this.stack.pop() : { k: 'num', v: 0 };
  };
  Parser.prototype.popNums = function (n) {
    var vals = [];
    for (var i = 0; i < n; i++) {
      var v = this.pop();
      vals.push(typeof v.v === 'number' ? v.v : 0);
    }
    return vals.reverse();
  };

  /* ---- 增量字节队列：行提取 + 位图精确字节消费 ---- */
  Parser.prototype.feed = function (u8) {
    if (!u8 || !u8.length) return;
    this.totalFed += u8.length;
    if (this.headLen < 2000000) {
      var take = Math.min(u8.length, 2000000 - this.headLen);
      this.headChunks.push(u8.slice(0, take));
      this.headLen += take;
    }
    this.queue.push(u8);
    this.queueLen += u8.length;
    this.drain(false);
  };
  Parser.prototype.finishFeed = function () {
    this.drain(true);
  };
  Parser.prototype._take = function (n) {
    // 取走 n 字节，返回子数组片列表（不拷贝）
    var pieces = [];
    while (n > 0 && this.queue.length) {
      var head = this.queue[0];
      var avail = head.length - this.queueHeadOff;
      var take = Math.min(avail, n);
      pieces.push(head.subarray(this.queueHeadOff, this.queueHeadOff + take));
      this.queueHeadOff += take;
      this.queueLen -= take;
      n -= take;
      if (this.queueHeadOff >= head.length) {
        this.queue.shift();
        this.queueHeadOff = 0;
      }
    }
    return pieces;
  };
  Parser.prototype._takeLine = function (final) {
    // 找下一个 \n；找不到且非 final 返回 null（等更多数据）
    var scanned = 0;
    for (var i = 0; i < this.queue.length; i++) {
      var chunk = this.queue[i];
      var start = i === 0 ? this.queueHeadOff : 0;
      var idx = chunk.indexOf(10, start);
      if (idx >= 0) {
        var total = scanned + (idx - start);
        var pieces = this._take(total + 1);   // 含 \n 一并取走
        if (pieces.length === 1) {
          var line = pieces[0].subarray(0, pieces[0].length - 1);
          return line;
        }
        var out = new Uint8Array(total), off = 0;
        pieces.forEach(function (p) {
          var part = p;
          if (off + part.length > total) part = part.subarray(0, total - off);
          out.set(part, off);
          off += part.length;
        });
        return out;
      }
      scanned += chunk.length - start;
      if (scanned > 67108864) break;   // 超长无换行：当垃圾行刷掉
    }
    if (final && this.queueLen > 0) {
      var rest = this._take(this.queueLen);
      if (rest.length === 1) return rest[0];
      var all = new Uint8Array(this.queueLen), o = 0;
      rest.forEach(function (p) { all.set(p, o); o += p.length; });
      return all;
    }
    if (scanned > 67108864) {
      var junk = this._take(scanned);
      void junk;
      return new Uint8Array(0);
    }
    return null;
  };
  Parser.prototype.drain = function (final) {
    for (;;) {
      if (this.pendingDataBytes > 0) {
        if (!this.queueLen && !final) return;
        var take = Math.min(this.queueLen, this.pendingDataBytes);
        if (take > 0) {
          var pieces = this._take(take);
          if (this.rasterSink) {
            for (var i = 0; i < pieces.length; i++) {
              this.rasterSink.feed(pieces[i]);
            }
          }
          this.pendingDataBytes -= take;
        }
        if (this.pendingDataBytes > 0) {
          if (final) { this.pendingDataBytes = 0; this._finishRaster(); }
          else return;
        } else {
          this._finishRaster();
        }
        continue;
      }
      var line = this._takeLine(final);
      if (line === null) return;
      this.processLineBytes(line);
    }
  };

  /* ---- 行级处理（注释标记 + 分词执行） ---- */
  Parser.prototype.processLineBytes = function (line) {
    // 去掉行首空白后看前缀
    var s0 = 0;
    while (s0 < line.length && (line[s0] === 32 || line[s0] === 9 ||
           line[s0] === 13)) s0++;
    if (s0 >= line.length) return;
    if (line[s0] === 37) {   // '%' 注释行
      var head = latin1(line, s0, Math.min(line.length, s0 + 64));
      // 画板元数据在 setup 字典里，setup 可达数 MB（符号/笔刷/渐变），
      // 只看文件头 2MB 会漏掉多画板信息（花车.ai 整幅单画布即此因）。
      // 全程捕获相关 %_ 行，解析时与头部合并去重。
      if (head.indexOf('%_') === 0 && this.artboardLines.length < 4000) {
        var aline = latin1(line);
        if (aline.indexOf('PositionPoint') >= 0 ||
            aline.indexOf('RealPoint') >= 0 ||
            aline.indexOf('RulerOrigin') >= 0 ||
            aline.indexOf('ArtboardUUID') >= 0 ||
            aline.indexOf('/UnicodeString (Name)') >= 0) {
          this.artboardLines.push(utf8Decode(line));
        }
      }
      if (head.indexOf('%%BeginData:') === 0) {
        var declared = parseInt(head.split(':')[1], 10);
        this.beginDataDeclared = isNaN(declared) ? null : declared;
        return;
      }
      if (head.indexOf('%%EndData') === 0) return;
      if (head.indexOf('%%EndSetup') === 0) { this.inSetup = false; return; }
      if (head.indexOf('%AI5_BeginGradient:') === 0) {
        var gname = latin1(line, s0 + 19).trim();
        if (gname[0] === '(' && gname[gname.length - 1] === ')') {
          gname = decodePsString(gname.slice(1, -1));
        }
        this.inGradientDef = { name: gname, type: 0, stops: [] };
        return;
      }
      if (head.indexOf('%AI5_EndGradient') === 0) {
        if (this.inGradientDef) {
          this.gradients[this.inGradientDef.name] = this.inGradientDef;
          this.inGradientDef = null;
        }
        return;
      }
      if (this.inGradientDef) {
        this.parseGradientLine(latin1(line));
        return;
      }
      var full = null;
      if (head.indexOf('BeginSymbol') >= 0 || head.indexOf('BeginBrushPattern') >= 0 ||
          latin1(line).indexOf('BeginSymbol') >= 0 ||
          latin1(line).indexOf('BeginBrushPattern') >= 0) {
        this.skipSymbolDepth++;
        this.count('symbol_or_brush_defs_skipped');
        return;
      }
      full = latin1(line);
      if (full.indexOf('EndSymbol') >= 0 || full.indexOf('EndBrushPattern') >= 0) {
        this.skipSymbolDepth = Math.max(0, this.skipSymbolDepth - 1);
        return;
      }
      if (this.inSetup || this.skipSymbolDepth) return;
      if (head.indexOf('%AI5_BeginRaster') === 0) {
        this.pendingRaster = { colorspace: 'DeviceCMYK' };
        return;
      }
      if (head.indexOf('%AI5_EndRaster') === 0) {
        this.pendingRaster = null;
        return;
      }
      if (head.indexOf('%AI5_BeginPlace') === 0) {
        this.pendingPlace = {};
        return;
      }
      if (head.indexOf('%AI5_EndPlace') === 0) {
        this.pendingPlace = null;
        return;
      }
      if (head.indexOf('%%IncludeFile:') === 0) {
        if (this.pendingPlace) {
          this.pendingPlace.file =
            utf8Decode(line.subarray(s0 + 14)).trim();
        }
        return;
      }
      return;   // 其他注释忽略
    }
    if (this.inGradientDef) {
      this.parseGradientLine(latin1(line));
      return;
    }
    if (this.inSetup || this.skipSymbolDepth) return;
    var self = this;
    tokenizeLine(latin1(line), function (kind, value) {
      if (kind === 'op') self.execute(value);
      else if (kind === '[') self.stack.push({ k: '[', v: null });
      else if (kind === ']') {
        var arr = [];
        while (self.stack.length && self.stack[self.stack.length - 1].k !== '[') {
          arr.push(self.stack.pop());
        }
        if (self.stack.length) self.stack.pop();
        arr.reverse();
        self.stack.push({ k: 'arr', v: arr });
      } else {
        self.stack.push({ k: kind, v: value });
      }
    });
  };
  Parser.prototype.parseGradientLine = function (text) {
    var m = /\)\s+(\d+)\s+(\d+)\s+Bd/.exec(text);
    if (m) { this.inGradientDef.type = parseInt(m[1], 10); return; }
    if (text.indexOf('%_BS') >= 0 || /\bBs\b/.test(text)) {
      var nums = (text.split('%')[0].match(/-?\d+\.\d+|-?\d+/g) || []).map(Number);
      if (nums.length >= 4) {
        this.inGradientDef.stops.push({
          color: cmykToHex(nums[0], nums[1], nums[2], nums[3]),
          opacity: nums.length > 4 ? nums[4] : 1
        });
      }
    }
  };

  /* ---- 操作符执行 ---- */
  Parser.prototype.execute = function (op) {
    if (op === '~') { this._handlePlaced(); return; }
    if (op === '`') return;
    var handler = OPS[op];
    if (handler) {
      try { handler.call(this); }
      catch (e) {
        this.warnings.push(op + ': ' + (e && e.message));
        this.stack.length = 0;
      }
      return;
    }
    if (KNOWN_IGNORED[op]) {
      this.count('ignored:' + op);
      this._ignoredOperands(op);
      return;
    }
    if (/^[A-Za-z*]{1,5}$/.test(op)) {
      this.unsupported[op] = (this.unsupported[op] || 0) + 1;
    } else {
      this.unsupported['<binary-garbage>'] =
        (this.unsupported['<binary-garbage>'] || 0) + 1;
    }
    this.stack.length = 0;
  };
  Parser.prototype._ignoredOperands = function (op) {
    if (['As', 'Ae', 'A', 'O', 'R', 'Xw', 'AE', 'XR', 'Bn', 'E',
         'gs', 'ri', 'i'].indexOf(op) >= 0) {
      this.pop();
    } else if (['XW', 'Xd', 'XG'].indexOf(op) >= 0) {
      this.pop(); this.pop();
    } else if (op === 'Xy') {
      var vals = this.popNums(5);
      if (vals.length === 5 && vals[1] >= 0 && vals[1] <= 1) {
        this.gs.fillOpacity = vals[1];
        this.gs.strokeOpacity = vals[1];
      }
    } else if (['J', 'j', 'w', 'M'].indexOf(op) >= 0) {
      var v = this.popNums(1)[0];
      if (op === 'w') this.gs.width = v;
      else if (op === 'J') this.gs.cap = Math.floor(v);
      else if (op === 'j') this.gs.join = Math.floor(v);
      else if (op === 'M') this.gs.miter = v;
    } else if (op === 'd') {
      var phase = this.popNums(1)[0];
      var arr = this.pop();
      if (arr.k === 'arr' && arr.v.length) {
        this.gs.dash = arr.v.map(function (x) { return fmt(x.v); }).join(' ');
        this.gs.dashPhase = phase;
      } else this.gs.dash = null;
    } else if (op === 'XN') {
      var name = this.pop();
      if (this.pendingRaster && name.k === 'name') {
        this.pendingRaster.colorspace = name.v;
      }
    } else if (op === 'Xh') {
      this.popNums(3);
      var m = this.pop();
      if (this.pendingRaster && m.k === 'arr') {
        this.pendingRaster.matrix = m.v.map(function (x) { return x.v; });
      }
    }
  };
  Parser.prototype._pt = function () {
    var p = this.popNums(2);
    this.track(p[0], p[1]);
    return p;
  };
  Parser.prototype._emitPath = function (fill, stroke, close, evenodd) {
    if (!this.path.length) return;
    var d = this.path.join('');
    if (close && d[d.length - 1] !== 'Z') d += 'Z';
    var attrs = { d: d };
    if (fill) {
      attrs.fill = this.gs.gradient ? this._gradientUrl() : this.gs.fill;
      if (this.gs.fillOpacity < 1) attrs['fill-opacity'] = fmt(this.gs.fillOpacity);
      if (evenodd) attrs['fill-rule'] = 'evenodd';
    } else attrs.fill = 'none';
    if (stroke) {
      attrs.stroke = this.gs.stroke;
      attrs['stroke-width'] = fmt(this.gs.width);
      if (this.gs.strokeOpacity < 1) {
        attrs['stroke-opacity'] = fmt(this.gs.strokeOpacity);
      }
      if (this.gs.cap) attrs['stroke-linecap'] = { 1: 'round', 2: 'square' }[this.gs.cap];
      if (this.gs.join) attrs['stroke-linejoin'] = { 1: 'round', 2: 'bevel' }[this.gs.join];
      if (this.gs.dash) attrs['stroke-dasharray'] = this.gs.dash;
    }
    // 复合路径（*u...*U）内的填充先缓冲：子路径中带 D=1 的是「洞」
    // （如描边环的内圈、字母的计数器孔），逐条实填会把洞填成黑块。
    // 在 *U 时把同色子路径合并成一条 even-odd 路径，洞自然镂空。
    var frame = this.compoundStack[this.compoundStack.length - 1];
    if (frame && fill &&
        this.groupStack[this.groupStack.length - 1] === frame.group) {
      frame.items.push({ d: d, attrs: attrs, hole: this.nextHole,
        stroke: !!stroke });
      if (this.nextHole) frame.hasHole = true;
    } else {
      if (fill && this.nextHole) attrs['fill-rule'] = 'evenodd';
      this.groupStack[this.groupStack.length - 1]
        .appendChild(el('path', attrs));
    }
    this.nextHole = false;
    this.count('paths');
    this.path = [];
    this.cur = this.subStart = null;
  };
  Parser.prototype._flushCompound = function (frame) {
    if (!frame.items.length) return;
    if (!frame.hasHole) {
      frame.items.forEach(function (it) {
        frame.group.appendChild(el('path', it.attrs));
      });
      return;
    }
    // 按填充色/不透明度合并（保持首次出现顺序）；描边单独保留
    var order = [], byKey = {};
    frame.items.forEach(function (it) {
      var key = it.attrs.fill + '|' + (it.attrs['fill-opacity'] || '');
      if (!byKey[key]) {
        byKey[key] = { ds: [], attrs: it.attrs };
        order.push(key);
      }
      byKey[key].ds.push(it.d);
      if (it.stroke) {
        var sa = { d: it.d, fill: 'none', stroke: it.attrs.stroke,
          'stroke-width': it.attrs['stroke-width'] };
        ['stroke-opacity', 'stroke-linecap', 'stroke-linejoin',
         'stroke-dasharray'].forEach(function (k) {
          if (it.attrs[k] !== undefined) sa[k] = it.attrs[k];
        });
        frame.group.appendChild(el('path', sa));
      }
    });
    order.forEach(function (key) {
      var g = byKey[key];
      var attrs = { d: g.ds.join(''), fill: g.attrs.fill,
        'fill-rule': 'evenodd' };
      if (g.attrs['fill-opacity'] !== undefined) {
        attrs['fill-opacity'] = g.attrs['fill-opacity'];
      }
      frame.group.appendChild(el('path', attrs));
    });
    this.count('compound_holes_merged');
  };
  Parser.prototype._pushGroup = function (attrs) {
    var g = el('g', attrs || {});
    this.groupStack[this.groupStack.length - 1].appendChild(g);
    this.groupStack.push(g);
    return g;
  };
  Parser.prototype._popGroup = function () {
    // 裁剪组（W 压入）是所属 u 组的属性：U 应连同裁剪组一起弹出，
    // 否则后续兄弟内容会被吞进该组（图层 bbox 跨板、归属误判）。
    while (this.groupStack.length > 1 &&
           this.groupStack[this.groupStack.length - 1]
             .getAttribute('clip-path')) {
      this.groupStack.pop();
      if (this.gs.clipDepth > 0) this.gs.clipDepth--;
    }
    if (this.groupStack.length > 1) this.groupStack.pop();
  };
  Parser.prototype._gradientUrl = function () {
    var grad = this.gs.gradient;
    var name = grad[0], x1 = grad[1], y1 = grad[2], x2 = grad[3], y2 = grad[4];
    this.gradientCounter++;
    var gid = 'aigrad' + this.gradientCounter;
    var def = this.gradients[name] || {};
    var stops = def.stops && def.stops.length
      ? def.stops : [{ color: '#888888', opacity: 1 }];
    var node;
    if (def.type === 1) {
      var r = Math.hypot(x2 - x1, y2 - y1) || 1;
      node = el('radialGradient', {
        id: gid, gradientUnits: 'userSpaceOnUse',
        cx: fmt(x1), cy: fmt(y1), r: fmt(r)
      });
    } else {
      node = el('linearGradient', {
        id: gid, gradientUnits: 'userSpaceOnUse',
        x1: fmt(x1), y1: fmt(y1), x2: fmt(x2), y2: fmt(y2)
      });
    }
    stops.forEach(function (stop, i) {
      var attrs = {
        offset: fmt(stops.length === 1 ? 0 : i / (stops.length - 1)),
        'stop-color': stop.color
      };
      if (stop.opacity < 1) attrs['stop-opacity'] = fmt(stop.opacity);
      node.appendChild(el('stop', attrs));
    });
    this.defs.appendChild(node);
    return 'url(#' + gid + ')';
  };
  Parser.prototype._emitText = function (text) {
    if (!text) return;
    var st = this.textState || {
      font: null, size: 12, matrix: [1, 0, 0, 1, 0, 0], x: 0, y: 0
    };
    var m = st.matrix;
    var e = m[4] + st.x, f = m[5] + st.y;
    this.track(e, f);
    var attrs = {
      transform: 'matrix(' + [m[0], m[1], m[2], m[3], e, f].map(fmt).join(' ') +
        ') scale(1 -1)',
      'font-size': fmt(st.size),
      fill: this.gs.fill
    };
    if (st.font) attrs['font-family'] = st.font;
    this.groupStack[this.groupStack.length - 1]
      .appendChild(el('text', attrs, text));
    this.count('text_runs');
  };
  Parser.prototype._finishRaster = function () {
    var info = this.pendingRaster || {};
    var w = info.w || 0, h = info.h || 0;
    var comp = info.components || 4;
    var matrix = info.matrix || [1, 0, 0, 1, 0, 0];
    var record = {
      width: w, height: h, components: comp, alpha: !!info.alpha,
      colorspace: info.colorspace, matrix: matrix
    };
    try {
      if (!this.rasterSink) throw new Error('位图数据缺失');
      var out = this.rasterSink.finish(info.colorspace);
      record.outputWidth = out.outW;
      record.outputHeight = out.outH;
      var a = matrix[0], b = matrix[1], c = matrix[2],
          d = matrix[3], e = matrix[4], f = matrix[5];
      // AI 位图矩阵约定：(e,f) 是图片左上角在 PS 坐标中的位置，
      // 数据首行是图片顶行，像素行向下对应 PS 的 -(c,d) 方向。
      // 直接套矩阵会把照片上下翻转并错位一个图高（花车.ai 模特照
      // 倒置溢出画框；hello-kitty 的粉色光晕图翻了也看不出来）。
      // 正确变换 = M ∘ S(1,-1)，即 c、d 取反；笔刷瓦片矩阵
      // [0.24 0 0 -0.24 x y] 取反后正好落回瓦片矩形，可交叉验证。
      var disp = [a, b, -c, -d, e, f];
      [[0, 0], [w, 0], [0, h], [w, h]].forEach(function (p) {
        this.track(e + a * p[0] - c * p[1], f + b * p[0] - d * p[1]);
      }, this);
      var img = el('image', {
        href: out.href, width: w, height: h,
        transform: 'matrix(' + disp.map(fmt).join(' ') + ')',
        preserveAspectRatio: 'none'
      });
      img.setAttributeNS(XLINK, 'xlink:href', out.href);
      this.groupStack[this.groupStack.length - 1].appendChild(img);
    } catch (err) {
      record.error = String(err && err.message || err);
      this.warnings.push('raster ' + w + 'x' + h + ': ' + record.error);
    }
    this.images.push(record);
    this.rasterSink = null;
  };
  Parser.prototype._handlePlaced = function () {
    var arr = null, nums = [], name = null;
    while (this.stack.length) {
      var item = this.stack.pop();
      if (item.k === 'arr' && arr === null) {
        arr = item.v.map(function (x) { return x.v; });
      } else if (item.k === 'num') nums.push(item.v);
      else if (item.k === 'str' && name === null) name = item.v;
    }
    nums.reverse();
    var info = this.pendingPlace || {};
    var file = info.file || name || '';
    this.placed.push({ kind: 'placed-file', file: file, matrix: arr, operands: nums });
    this.count('placed_files');
    if (!arr || arr.length !== 6 || nums.length < 4) return;
    // 操作数尾部固定为 x0 y0 x1 y1 4 4 0（前面可能有额外参数）
    var bb = nums.length >= 7 ? nums.slice(-7, -3) : nums.slice(0, 4);
    var x0 = Math.min(bb[0], bb[2]), y0 = Math.min(bb[1], bb[3]);
    var w = Math.abs(bb[2] - bb[0]), h = Math.abs(bb[3] - bb[1]);
    var a = arr[0], b = arr[1], c = arr[2], d = arr[3], e = arr[4], f = arr[5];
    [[x0, y0], [x0 + w, y0], [x0 + w, y0 + h], [x0, y0 + h]].forEach(function (p) {
      this.track(a * p[0] + c * p[1] + e, b * p[0] + d * p[1] + f);
    }, this);
    var base = basename(file);
    var g = el('g', {
      transform: 'matrix(' + arr.map(fmt).join(' ') + ')',
      'data-name': '链接图：' + base,
      'data-relink': file
    });
    g.appendChild(el('rect', {
      x: fmt(x0), y: fmt(y0), width: fmt(w), height: fmt(h),
      fill: 'rgba(255,0,255,0.08)', stroke: '#ff00ff', 'stroke-width': 2,
      'vector-effect': 'non-scaling-stroke'
    }));
    // 占位组矩阵与图层翻转两次抵消，本地坐标文字在画布上正向显示
    var fs = Math.max(10, Math.min(w, h) * 0.055);
    g.appendChild(el('text', {
      x: fmt(x0 + w * 0.03), y: fmt(y0 + fs * 1.5),
      'font-size': fmt(fs), fill: '#d400aa',
      'font-family': "'Noto Sans SC',sans-serif"
    }, base));
    g.appendChild(el('text', {
      x: fmt(x0 + w * 0.03), y: fmt(y0 + fs * 2.9),
      'font-size': fmt(fs * 0.72), fill: '#d400aa',
      'font-family': 'sans-serif'
    }, 'Linked image missing - click to relink'));
    this.groupStack[this.groupStack.length - 1].appendChild(g);
  };

  var OPS = {
    m: function () {
      var p = this._pt();
      this.path.push('M' + fmt(p[0]) + ' ' + fmt(p[1]));
      this.cur = this.subStart = p;
    },
    l: function () {
      var p = this._pt();
      this.path.push('L' + fmt(p[0]) + ' ' + fmt(p[1]));
      this.cur = p;
    },
    c: function () {
      var v = this.popNums(6);
      this.track(v[0], v[1]); this.track(v[2], v[3]); this.track(v[4], v[5]);
      this.path.push('C' + v.map(fmt).join(' '));
      this.cur = [v[4], v[5]];
    },
    v: function () {
      var v = this.popNums(4);
      var cur = this.cur || [v[0], v[1]];
      this.track(v[2], v[3]);
      this.path.push('C' + fmt(cur[0]) + ' ' + fmt(cur[1]) + ' ' +
        v.map(fmt).join(' '));
      this.cur = [v[2], v[3]];
    },
    y: function () {
      var v = this.popNums(4);
      this.track(v[2], v[3]);
      this.path.push('C' + fmt(v[0]) + ' ' + fmt(v[1]) + ' ' +
        fmt(v[2]) + ' ' + fmt(v[3]) + ' ' + fmt(v[2]) + ' ' + fmt(v[3]));
      this.cur = [v[2], v[3]];
    },
    h: function () {
      this.path.push('Z');
      this.cur = this.subStart;
    },
    re: function () {
      var v = this.popNums(4);
      this.track(v[0], v[1]);
      this.track(v[0] + v[2], v[1] + v[3]);
      this.path.push('M' + fmt(v[0]) + ' ' + fmt(v[1]) + 'h' + fmt(v[2]) +
        'v' + fmt(v[3]) + 'h' + fmt(-v[2]) + 'Z');
      this.cur = this.subStart = [v[0], v[1]];
    },
    f: function () { this._emitPath(true, false, false, false); },
    'f*': function () { this._emitPath(true, false, false, true); },
    S: function () { this._emitPath(false, true, false, false); },
    s: function () { this._emitPath(false, true, true, false); },
    B: function () { this._emitPath(true, true, false, false); },
    'B*': function () { this._emitPath(true, true, false, true); },
    b: function () { this._emitPath(true, true, true, false); },
    'b*': function () { this._emitPath(true, true, true, true); },
    n: function () { this.path = []; this.cur = this.subStart = null; },
    W: function () {
      if (!this.path.length) return;
      this.clipCounter++;
      var cid = 'aiclip' + this.clipCounter;
      var clip = el('clipPath', { id: cid });
      clip.appendChild(el('path', { d: this.path.join('') }));
      this.defs.appendChild(clip);
      var g = el('g', { 'clip-path': 'url(#' + cid + ')' });
      this.groupStack[this.groupStack.length - 1].appendChild(g);
      this.groupStack.push(g);
      this.gs.clipDepth++;
      this.count('clips');
    },
    k: function () {
      var v = this.popNums(4);
      this.gs.fill = cmykToHex(v[0], v[1], v[2], v[3]);
      this.gs.gradient = null;
    },
    K: function () {
      var v = this.popNums(4);
      this.gs.stroke = cmykToHex(v[0], v[1], v[2], v[3]);
    },
    g: function () {
      this.gs.fill = grayToHex(this.popNums(1)[0]);
      this.gs.gradient = null;
    },
    G: function () { this.gs.stroke = grayToHex(this.popNums(1)[0]); },
    rg: function () {
      var v = this.popNums(3);
      this.gs.fill = rgbToHex(v[0], v[1], v[2]);
      this.gs.gradient = null;
    },
    RG: function () {
      var v = this.popNums(3);
      this.gs.stroke = rgbToHex(v[0], v[1], v[2]);
    },
    Xa: function () {
      var v = this.popNums(3);
      this.gs.fill = rgbToHex(v[0], v[1], v[2]);
      this.gs.gradient = null;
    },
    XA: function () {
      var v = this.popNums(3);
      this.gs.stroke = rgbToHex(v[0], v[1], v[2]);
    },
    Xs: function () {
      this.pop(); this.pop();
      var v = this.popNums(4);
      this.gs.fill = cmykToHex(v[0], v[1], v[2], v[3]);
      this.gs.gradient = null;
    },
    XS: function () {
      this.pop(); this.pop();
      var v = this.popNums(4);
      this.gs.stroke = cmykToHex(v[0], v[1], v[2], v[3]);
    },
    q: function () { this.gsStack.push(this.gs.copy()); },
    Q: function () {
      while (this.gs.clipDepth > 0 && this.groupStack.length > 1) {
        this.groupStack.pop();
        this.gs.clipDepth--;
      }
      if (this.gsStack.length) this.gs = this.gsStack.pop();
    },
    cm: function () {
      var arr = this.pop();
      if (arr.k === 'arr' && arr.v.length === 6) {
        var vals = arr.v.map(function (x) { return x.v; });
        var g = el('g', {
          transform: 'matrix(' + vals.map(fmt).join(' ') + ')'
        });
        this.groupStack[this.groupStack.length - 1].appendChild(g);
        this.groupStack.push(g);
        this.gs.clipDepth++;   // 复用计数，Q 时弹出
        this.count('cm_transforms');
      }
    },
    u: function () {
      this._pushGroup({ 'class': 'group' });
      this.count('groups');
    },
    U: function () { this._popGroup(); },
    '*u': function () {
      var g = this._pushGroup({ 'class': 'compound' });
      this.compoundStack.push({ group: g, items: [], hasHole: false });
      this.count('compound_groups');
    },
    '*U': function () {
      var frame = this.compoundStack.pop();
      if (frame) this._flushCompound(frame);
      this._popGroup();
    },
    // D=1：下一条子路径是复合路径的洞（内圈/计数器孔）；D=0 正常
    D: function () {
      this.nextHole = this.popNums(1)[0] === 1;
    },
    Lb: function () {
      this.stack.length = 0;
      var g = this._pushGroup({ 'class': 'layer' });
      this.currentLayerGroup = g;
      this.count('layers');
    },
    Ln: function () {
      var name = this.pop();
      var label = name.k === 'str' ? name.v : String(name.v);
      this.layerNames.push(label);
      if (this.currentLayerGroup) {
        this.currentLayerGroup.setAttribute('data-name', label);
      }
    },
    LB: function () { this._popGroup(); },
    Bb: function () {
      this.inGradientGeom = true;
      this.gradientGeom = [];
    },
    Bg: function () {
      var name = null;
      while (this.stack.length) {
        var item = this.stack.pop();
        if (item.k === 'str' && name === null) name = item.v;
      }
      this.pendingGradientName = name;
      this.count('gradient_fills');
    },
    Bm: function () {
      var v = this.popNums(2);
      this.gradientGeom.push(['start', v[0], v[1]]);
    },
    Bc: function () {
      var v = this.popNums(6);
      this.gradientGeom.push(['end', v[4], v[5]]);
    },
    BB: function () {
      this.pop();
      var name = this.pendingGradientName;
      var start = null, end = null;
      this.gradientGeom.forEach(function (g) {
        if (g[0] === 'start' && !start) start = [g[1], g[2]];
        if (g[0] === 'end') end = [g[1], g[2]];
      });
      if (name && start && end) {
        this.gs.gradient = [name, start[0], start[1], end[0], end[1]];
      } else if (name) {
        this.gs.gradient = [name, 0, 0, 1, 0];
      }
      this.inGradientGeom = false;
      this.gradientGeom = [];
    },
    BT: function () {
      this.textState = {
        font: null, size: 12, matrix: [1, 0, 0, 1, 0, 0], x: 0, y: 0
      };
    },
    ET: function () { this.textState = null; },
    Tf: function () {
      var size = this.popNums(1)[0];
      var name = this.pop();
      if (this.textState) {
        this.textState.font = name.k === 'name' ? name.v : String(name.v);
        this.textState.size = size;
        this.fonts[this.textState.font] =
          (this.fonts[this.textState.font] || 0) + 1;
      }
    },
    Tm: function () {
      var vals = this.popNums(6);
      if (this.textState) this.textState.matrix = vals;
    },
    Td: function () {
      var v = this.popNums(2);
      if (this.textState) {
        this.textState.x += v[0];
        this.textState.y += v[1];
      }
    },
    Tj: function () {
      var item = this.pop();
      if (item.k === 'str') this._emitText(item.v);
      else if (item.k === 'hexstr') {
        var bytes = new Uint8Array(item.v.length / 2);
        for (var i = 0; i < bytes.length; i++) {
          bytes[i] = parseInt(item.v.substr(i * 2, 2), 16);
        }
        this._emitText(decodePsString(latin1(bytes)));
      }
    },
    TJ: function () {
      var item = this.pop();
      if (item.k === 'arr') {
        this._emitText(item.v.filter(function (x) { return x.k === 'str'; })
          .map(function (x) { return x.v; }).join(''));
      }
    },
    XI: function () {
      var params = [], arr = null;
      while (this.stack.length) {
        var item = this.stack.pop();
        if (item.k === 'arr') arr = item.v.map(function (x) { return x.v; });
        else if (item.k === 'num') params.push(item.v);
      }
      params.reverse();
      params = params.slice(-16);
      var info = this.pendingRaster || {};
      if (params.length >= 8) {
        info.x = params[0]; info.y = params[1];
        info.w = Math.floor(params[4]); info.h = Math.floor(params[5]);
        info.bpc = Math.floor(params[6]);
        info.components = Math.floor(params[7]);
        info.alpha = params.length > 8 ? Math.floor(params[8]) : 0;
      }
      if (arr) info.matrix = arr;
      this.pendingRaster = info;
      var channels = (info.components || 4) + (info.alpha ? 1 : 0);
      this.pendingDataBytes = (info.w || 0) * (info.h || 0) * channels;
      this.rasterSink = new RasterSink(
        info.w || 0, info.h || 0, info.components || 4, !!info.alpha);
      this.count('rasters');
      if (!this.pendingDataBytes) this._finishRaster();
    },
    p: function () {
      var arr = null, name = null;
      while (this.stack.length) {
        var item = this.stack.pop();
        if (item.k === 'arr' && arr === null) {
          arr = item.v.map(function (x) { return x.v; });
        } else if (item.k === 'str' && name === null) name = item.v;
      }
      this.count('pattern_or_symbol_places');
      this.placed.push({ kind: 'pattern/symbol', name: name, matrix: arr });
      if (arr && arr.length === 6) {
        this.track(arr[4], arr[5]);
        var g = el('g', {
          transform: 'matrix(' + arr.map(fmt).join(' ') + ')',
          'data-name': name || ''
        });
        g.appendChild(el('rect', {
          x: 0, y: 0, width: 100, height: 100,
          fill: 'none', stroke: '#ff00ff', 'stroke-width': 1
        }));
        this.groupStack[this.groupStack.length - 1].appendChild(g);
      }
    }
  };
  OPS.L = OPS.l;
  OPS.C = OPS.c;
  OPS.V = OPS.v;
  OPS.Y = OPS.y;
  OPS.F = OPS.f;
  OPS.N = OPS.n;
  OPS['W*'] = OPS.W;
  OPS.Xm = OPS.Bm;
  OPS.TD = OPS.Td;

  /* ---------------- 组装编辑器画板 ---------------- */
  function classifyNode(node) {
    if (node.tagName === 'text' || node.querySelector('text')) return '文字';
    if (node.tagName === 'image' || node.querySelector('image')) return '图片';
    if (node.getAttribute && node.getAttribute('data-relink')) return '链接图';
    return '图形';
  }
  var FLIP = 'matrix(1 0 0 -1 0 0)';
  function withFlip(g) {
    var existing = g.getAttribute('transform');
    g.setAttribute('transform', existing ? FLIP + ' ' + existing : FLIP);
    return g;
  }
  // 把解析出的根组拆成编辑器顶层图层（每层带 Y 翻转，PS 坐标 y 向上）
  function buildLayers(parser) {
    var children = Array.prototype.filter.call(parser.root.childNodes,
      function (n) { return n.nodeType === 1; });
    var layerGroups = children.filter(function (n) {
      return n.getAttribute('class') === 'layer';
    });
    var layers = [];
    if (layerGroups.length === 1 && children.length === 1) {
      // 只有一个原图层时，把它的子元素提升为顶层图层，
      // 否则图层面板只有一层、没法按内容编辑（Allen 的文件即如此）
      var kids = Array.prototype.filter.call(layerGroups[0].childNodes,
        function (n) { return n.nodeType === 1; });
      var groups = kids.map(function (n) { return [n]; });
      if (groups.length > 200) {
        var merged = [];
        kids.forEach(function (n) {
          var last = merged[merged.length - 1];
          if (last && classifyNode(last[0]) === classifyNode(n) &&
              !n.getAttribute('data-relink') &&
              !last[0].getAttribute('data-relink')) last.push(n);
          else merged.push([n]);
        });
        groups = merged;
      }
      if (groups.length > 200) {
        var chunk = Math.ceil(groups.length / 200), chunked = [];
        for (var i = 0; i < groups.length; i += chunk) {
          var flat = [];
          groups.slice(i, i + chunk).forEach(function (g) {
            flat = flat.concat(g);
          });
          chunked.push(flat);
        }
        groups = chunked;
      }
      var counters = {};
      layers = groups.map(function (els) {
        var type = classifyNode(els[0]);
        counters[type] = (counters[type] || 0) + 1;
        var name = (els.length === 1 && els[0].getAttribute('data-name')) ||
          (type + counters[type]);
        var g = el('g', { 'data-name': name, transform: FLIP });
        els.forEach(function (n) { g.appendChild(n); });
        return g;
      });
    } else {
      var counters2 = {};
      children.forEach(function (n) {
        if (n.getAttribute('class') === 'layer') {
          if (!n.getAttribute('data-name')) {
            counters2['图层'] = (counters2['图层'] || 0) + 1;
            n.setAttribute('data-name', '图层' + counters2['图层']);
          }
          layers.push(withFlip(n));
        } else {
          var type = classifyNode(n);
          counters2[type] = (counters2[type] || 0) + 1;
          var g = el('g', {
            'data-name': n.getAttribute('data-name') || (type + counters2[type]),
            transform: FLIP
          });
          g.appendChild(n);
          layers.push(g);
        }
      });
    }
    return layers;
  }
  function boardHtml(defs, vb, layers) {
    var tmp = el('svg');
    tmp.appendChild(defs.cloneNode(true));
    tmp.appendChild(el('rect', {
      'data-name': '背景', x: fmt(vb.x), y: fmt(vb.y),
      width: fmt(vb.w), height: fmt(vb.h), fill: '#ffffff'
    }));
    layers.forEach(function (l) { tmp.appendChild(l); });
    return tmp.innerHTML;
  }
  function layerBBox(layer) {
    try {
      var b = layer.getBBox();
      // 图层带翻转矩阵：PS 范围 (x,y,w,h) -> SVG (x,-y-h,w,h)，
      // 其余变换（极少）忽略，够画板归属判定用
      return { x: b.x, y: -b.y - b.height, w: b.width, h: b.height,
               cx: b.x + b.width / 2, cy: -b.y - b.height / 2 };
    } catch (e) { return null; }
  }
  // 多画板元数据存在时，按画板矩形把图层归属到各画板；
  // 坐标解释有多种可能，选覆盖率最高的一种，覆盖太低则整幅单画布
  function trySplitArtboards(parser, meta, layers, fullVb) {
    var boards = meta.artboards || [];
    if (boards.length < 2) return null;
    var interpretations = [
      function (b) {  // 位置即 PS 坐标（相对标尺原点，y 向上）
        return [b.position1[0], b.position2[0],
                b.position1[1], b.position2[1]];
      },
      function (b) {  // 位置加标尺原点
        var ro = b.rulerOrigin || [0, 0];
        return [ro[0] + b.position1[0], ro[0] + b.position2[0],
                ro[1] + b.position1[1], ro[1] + b.position2[1]];
      },
      function (b) {  // 位置减标尺原点
        var ro = b.rulerOrigin || [0, 0];
        return [b.position1[0] - ro[0], b.position2[0] - ro[0],
                b.position1[1] - ro[1], b.position2[1] - ro[1]];
      },
      function (b) {  // 位置 y 向下（画布坐标）取反
        return [b.position1[0], b.position2[0],
                -b.position1[1], -b.position2[1]];
      },
      function (b) {  // 标尺原点为画布坐标：PS = (p.x, ro.y*2 - p.y) 类
        var ro = b.rulerOrigin || [0, 0];
        return [b.position1[0] - ro[0], b.position2[0] - ro[0],
                ro[1] - b.position1[1], ro[1] - b.position2[1]];
      }
    ];
    // 离屏量测图层范围
    var tmp = el('svg', {
      viewBox: fullVb.x + ' ' + fullVb.y + ' ' + fullVb.w + ' ' + fullVb.h,
      width: 1024, height: Math.max(1, 1024 * fullVb.h / fullVb.w)
    });
    tmp.style.cssText = 'position:absolute;left:-99999px;top:0;visibility:hidden';
    tmp.appendChild(parser.defs.cloneNode(true));
    layers.forEach(function (l) { tmp.appendChild(l); });
    document.body.appendChild(tmp);
    var boxes = layers.map(layerBBox);
    tmp.remove();
    // 按重叠面积归属：大图/裁剪组 bbox 可跨板，中心点判定会误判；
    // 重叠占图层面积比例最高且 >=0.3（或中心在板内）才算覆盖。
    function scoreRects(rects) {
      if (rects.some(function (r) { return !(r.w > 0) || !(r.h > 0); })) {
        return null;
      }
      var covered = 0, overlapSum = 0;
      var assign = boxes.map(function (box) {
        if (!box) return -1;
        var area = Math.max(1, box.w * box.h), bestI = -1, bestRatio = 0;
        for (var i = 0; i < rects.length; i++) {
          var r = rects[i];
          var ox = Math.max(0, Math.min(box.x + box.w, r.x + r.w) -
            Math.max(box.x, r.x));
          var oy = Math.max(0, Math.min(box.y + box.h, r.y + r.h) -
            Math.max(box.y, r.y));
          var ratio = (ox * oy) / area;
          var centerIn = box.cx >= r.x && box.cx <= r.x + r.w &&
            box.cy >= r.y && box.cy <= r.y + r.h;
          if (centerIn) ratio = Math.max(ratio, 0.3);
          if (ratio > bestRatio) { bestRatio = ratio; bestI = i; }
        }
        if (bestI >= 0 && bestRatio >= 0.3) {
          covered++; overlapSum += bestRatio;
          return bestI;
        }
        return -1;
      });
      var coverage = boxes.length ? covered / boxes.length : 0;
      return { rects: rects, assign: assign, coverage: coverage,
               score: coverage + (boxes.length ? overlapSum / boxes.length : 0) * 0.1 };
    }
    var best = null;
    var rectSets = interpretations.map(function (interp) {
      return boards.map(function (b) {
        var r = interp(b);
        return {
          name: b.name,
          x: Math.min(r[0], r[1]), y: -Math.max(r[2], r[3]),
          w: Math.abs(r[1] - r[0]), h: Math.abs(r[3] - r[2])
        };
      });
    });
    // 平移对齐兜底：原点约定不明时，画板相对布局/尺寸仍可信，
    // 把画板并集中心对齐到内容并集中心再评分（花车类文件）。
    var validBoxes = boxes.filter(Boolean);
    if (validBoxes.length && rectSets.length) {
      var cx0 = Math.min.apply(null, validBoxes.map(function (b) { return b.x; }));
      var cy0 = Math.min.apply(null, validBoxes.map(function (b) { return b.y; }));
      var cx1 = Math.max.apply(null, validBoxes.map(function (b) { return b.x + b.w; }));
      var cy1 = Math.max.apply(null, validBoxes.map(function (b) { return b.y + b.h; }));
      rectSets.slice().forEach(function (rects) {
        var rx0 = Math.min.apply(null, rects.map(function (r) { return r.x; }));
        var ry0 = Math.min.apply(null, rects.map(function (r) { return r.y; }));
        var rx1 = Math.max.apply(null, rects.map(function (r) { return r.x + r.w; }));
        var ry1 = Math.max.apply(null, rects.map(function (r) { return r.y + r.h; }));
        var dx = (cx0 + cx1 - rx0 - rx1) / 2, dy = (cy0 + cy1 - ry0 - ry1) / 2;
        if (Math.abs(dx) > 1 || Math.abs(dy) > 1) {
          rectSets.push(rects.map(function (r) {
            return { name: r.name, x: r.x + dx, y: r.y + dy, w: r.w, h: r.h };
          }));
        }
      });
    }
    rectSets.forEach(function (rects) {
      var s = scoreRects(rects);
      if (s && (!best || s.score > best.score)) best = s;
    });
    if (!best || best.coverage < 0.55) return null;
    var perBoard = best.rects.map(function () { return []; });
    var orphan = [];
    layers.forEach(function (layer, i) {
      if (best.assign[i] >= 0) perBoard[best.assign[i]].push(layer);
      else orphan.push(layer);
    });
    var result = best.rects.map(function (r, i) {
      return {
        name: r.name || ('画板' + (i + 1)),
        vb: { x: r.x, y: r.y, w: r.w, h: r.h },
        layers: perBoard[i]
      };
    });
    if (orphan.length) {
      result.push({
        name: '画板外内容', vb: fullVb, layers: orphan
      });
    }
    return result.filter(function (b) { return b.layers.length; });
  }
  function makeThumb(vb, html) {
    return new Promise(function (resolve) {
      try {
        var svg = '<svg xmlns="' + SVGNS +
          '" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="' +
          vb.x + ' ' + vb.y + ' ' + vb.w + ' ' + vb.h +
          '" width="' + vb.w + '" height="' + vb.h + '">' + html + '</svg>';
        var url = URL.createObjectURL(
          new Blob([svg], { type: 'image/svg+xml' }));
        var img = new Image();
        img.onload = function () {
          var scale = Math.min(1, 200 / vb.w, 200 / vb.h);
          var canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(vb.w * scale));
          canvas.height = Math.max(1, Math.round(vb.h * scale));
          var ctx = canvas.getContext('2d');
          ctx.fillStyle = '#fff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          URL.revokeObjectURL(url);
          resolve(canvas.toDataURL('image/jpeg', 0.85));
        };
        img.onerror = function () { URL.revokeObjectURL(url); resolve(null); };
        img.src = url;
      } catch (e) { resolve(null); }
    });
  }
  function buildArtboards(parser, meta) {
    var bbox = meta.boundingBox;
    var xmin, ymin, xmax, ymax;
    if (bbox && bbox.every(isFinite) && bbox[2] > bbox[0] && bbox[3] > bbox[1]) {
      xmin = bbox[0]; ymin = bbox[1]; xmax = bbox[2]; ymax = bbox[3];
    } else if (parser.extent.every(isFinite)) {
      xmin = parser.extent[0]; ymin = parser.extent[1];
      xmax = parser.extent[2]; ymax = parser.extent[3];
    } else {
      xmin = 0; ymin = 0; xmax = 595; ymax = 842;
    }
    var fullVb = { x: xmin, y: -ymax, w: xmax - xmin, h: ymax - ymin };
    var layers = buildLayers(parser);
    var split = null;
    try { split = trySplitArtboards(parser, meta, layers, fullVb); }
    catch (e) { console.warn('[ai-parser] 多画板拆分失败，整幅单画布', e); }
    var boards;
    if (split && split.length > 1) {
      boards = split.map(function (b) {
        return {
          name: b.name, vb: b.vb, kind: 'vector', thumb: null,
          html: boardHtml(parser.defs, b.vb, b.layers),
          conversion: {
            kind: 'vector', viaPrivate: true,
            attemptLabel: '私有数据解析', layerCount: b.layers.length
          }
        };
      });
    } else {
      var metaBoards = meta.artboards || [];
      boards = [{
        name: metaBoards.length === 1 && metaBoards[0].name
          ? metaBoards[0].name : '画板1',
        vb: fullVb, kind: 'vector', thumb: null,
        html: boardHtml(parser.defs, fullVb, layers),
        conversion: {
          kind: 'vector', viaPrivate: true,
          attemptLabel: '私有数据解析', layerCount: layers.length
        }
      }];
    }
    return boards;
  }

  /* ---------------- 解压喂入 ---------------- */
  function tick() {
    return new Promise(function (resolve) { setTimeout(resolve, 0); });
  }
  function feedPlain(parser, bytes, onProgress) {
    var chain = Promise.resolve();
    var slice = 1048576;
    var step = function (i) {
      if (i >= bytes.length) return Promise.resolve();
      parser.feed(bytes.subarray(i, Math.min(bytes.length, i + slice)));
      if (onProgress) onProgress(Math.min(1, (i + slice) / bytes.length));
      return tick().then(function () { return step(i + slice); });
    };
    return chain.then(function () { return step(0); });
  }
  function feedZstd(parser, payload, onProgress) {
    if (!window.fzstd || !window.fzstd.Decompress) {
      return Promise.reject(new Error(
        'ZStandard 解压组件没加载出来，请检查网络后重试'));
    }
    var dec = new window.fzstd.Decompress(function (chunk) {
      parser.feed(chunk);
    });
    var slice = 262144;
    var step = function (i) {
      var end = Math.min(payload.length, i + slice);
      dec.push(payload.subarray(i, end), end >= payload.length);
      if (onProgress) onProgress(end / payload.length);
      if (end >= payload.length) return Promise.resolve();
      return tick().then(function () { return step(end); });
    };
    return step(0);
  }
  function feedInflate(parser, bytes, format, onProgress) {
    if (typeof DecompressionStream === 'undefined') {
      return Promise.reject(new Error('浏览器不支持解压旧版 AI 私有数据'));
    }
    var ds = new DecompressionStream(format);
    var writer = ds.writable.getWriter();
    var reader = ds.readable.getReader();
    var writeP = writer.write(bytes).then(function () { return writer.close(); });
    writeP.catch(function () { /* 读端会报同样的错 */ });
    var read = function () {
      return reader.read().then(function (r) {
        if (r.done) return writeP;
        parser.feed(r.value);
        if (onProgress) onProgress(0.5);
        return read();
      });
    };
    return read();
  }

  /* ---------------- 主入口 ----------------
     parse(arrayBuffer, {onProgress}) -> Promise<{
       envelope, meta, artboards, report
     }>
     无私有数据时抛错 err.code === 'no-private-data'。 */
  function parse(buf, opts) {
    opts = opts || {};
    var onProgress = opts.onProgress || null;
    var bytes = new Uint8Array(buf);
    var parser = new Parser();
    var envelope = null;
    var feedPromise;

    function startsWith(u8, str) {
      if (u8.length < str.length) return false;
      for (var i = 0; i < str.length; i++) {
        if (u8[i] !== str.charCodeAt(i)) return false;
      }
      return true;
    }

    if (startsWith(bytes, '%!PS')) {
      envelope = 'plain-postscript-file';
      feedPromise = feedPlain(parser, bytes, onProgress);
    } else if (startsWith(bytes, '%PDF')) {
      var extracted = extractPrivateBlob(bytes);
      if (!extracted) {
        var err = new Error('文件里没有 AI 私有数据（已是 PDF 兼容版或普通 PDF）');
        err.code = 'no-private-data';
        return Promise.reject(err);
      }
      var blob = extracted.blob;
      var head = latin1(blob, 0, Math.min(blob.length, 64));
      var zm = /^%AI(\d+)_ZStandard_Data/.exec(head);
      var cm = /^%AI(\d+)_Compressed_Data/.exec(head);
      if (zm) {
        envelope = 'AI' + zm[1] + '_ZStandard';
        // 标记后的 '(' 是 0x28，zstd 魔数第一字节，不能切掉
        feedPromise = feedZstd(
          parser, blob.subarray(('%AI' + zm[1] + '_ZStandard_Data').length),
          onProgress);
      } else if (cm) {
        envelope = 'AI' + cm[1] + '_Compressed';
        var payload = blob.subarray(('%AI' + cm[1] + '_Compressed_Data').length);
        var candidates = [];
        try { candidates.push(ascii85Decode(payload)); } catch (e) { /* 试下一种 */ }
        candidates.push(payload);
        var pi = 0;
        if (payload[0] === 40) pi = 1;
        candidates.push(payload.subarray(pi));
        var tryInflate = function (i, formats) {
          if (i >= candidates.length) {
            return Promise.reject(new Error('旧版 AI 私有数据解压失败'));
          }
          var attemptParser = i === 0 && !formats ? parser : new Parser();
          var fmt = formats || 'deflate';
          return feedInflate(attemptParser, candidates[i], fmt, onProgress)
            .then(function () { parser = attemptParser; })
            .catch(function () {
              if (fmt === 'deflate') return tryInflate(i, 'deflate-raw');
              return tryInflate(i + 1, null);
            });
        };
        feedPromise = tryInflate(0, null);
      } else if (startsWith(blob, '%!PS')) {
        envelope = 'plain-postscript';
        feedPromise = feedPlain(parser, blob, onProgress);
      } else {
        var idx = latin1(blob, 0, Math.min(blob.length, 1048576)).indexOf('%!PS');
        if (idx < 0) {
          return Promise.reject(new Error('不认识的 AI 私有数据格式'));
        }
        envelope = 'unknown-envelope+postscript';
        feedPromise = feedPlain(parser, blob.subarray(idx), onProgress);
      }
    } else {
      return Promise.reject(new Error('这个文件既不是 PDF 版 .ai 也不是 PostScript 版 .ai'));
    }

    return feedPromise.then(function () {
      parser.finishFeed();
      var headBytes = new Uint8Array(parser.headLen), off = 0;
      parser.headChunks.forEach(function (c) {
        headBytes.set(c, off);
        off += c.length;
      });
      var meta = parseMetadata(headBytes, parser.artboardLines.join('\n'));
      var artboards = buildArtboards(parser, meta);
      var contentCount = (parser.counts.paths || 0) +
        (parser.counts.rasters || 0) + (parser.counts.text_runs || 0) +
        (parser.counts.placed_files || 0);
      if (!contentCount) {
        throw new Error('私有数据解析结果为空');
      }
      var report = {
        envelope: envelope,
        psBytes: parser.totalFed,
        counts: parser.counts,
        layers: parser.layerNames,
        fonts: parser.fonts,
        images: parser.images,
        placed: parser.placed,
        unsupported: parser.unsupported,
        warnings: parser.warnings.slice(0, 50)
      };
      console.info('[ai-parser] 私有数据解析完成', envelope,
        '程序字节', parser.totalFed, '计数', parser.counts);
      var thumbChain = Promise.resolve();
      if (artboards.length > 1) {
        artboards.forEach(function (ab) {
          thumbChain = thumbChain.then(function () {
            return makeThumb(ab.vb, ab.html).then(function (t) {
              ab.thumb = t;
            });
          });
        });
      }
      return thumbChain.then(function () {
        return {
          envelope: envelope, meta: meta,
          artboards: artboards, report: report
        };
      });
    });
  }

  window.AiPrivateParser = {
    parse: parse,
    hasPrivateData: hasPrivateData,
    _internals: {
      extractPrivateBlob: extractPrivateBlob,
      parseMetadata: parseMetadata,
      RasterSink: RasterSink,
      Parser: Parser
    }
  };
})();
