/*
 * 广告编辑器（测试版）— 编辑逻辑
 * 原生 JS，无框架。画布是一张 SVG，元素靠 transform 矩阵移动/缩放/旋转，
 * 撤销重做用 SVG 序列化快照。正式版打开 .ai 时，由服务器先转成 SVG 再喂给本页。
 */
(function () {
  'use strict';

  var SVGNS = 'http://www.w3.org/2000/svg';
  var $ = function (s) { return document.querySelector(s); };
  var stage = $('#stage'), viewport = $('#viewport'), artboard = $('#artboard');

  var zoom = 1, panX = 0, panY = 0;
  var selected = null;          // 当前选中的 SVG 元素
  var spaceDown = false;
  var undoStack = [], redoStack = [];
  var toastTimer = null;
  /* 字体库在 edit.html 的 #prop-font 里分组列出（开源字体，Google Fonts 加载）。
     lastFont 记住上次选的字体，新增文字沿用；默认思源黑体。 */
  var lastFont = "'Noto Sans SC',sans-serif";

  // 空闲时再做非关键活（缩略图、缓存写入）：先让画布画出来，别堵首帧
  function scheduleIdle(fn) {
    if (window.requestIdleCallback) {
      requestIdleCallback(function () { fn(); }, { timeout: 1500 });
    } else {
      setTimeout(fn, 50);
    }
  }

  function toast(msg) {
    var t = $('#toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, 3200);
  }

  /* ---------- 矩阵工具 ---------- */
  function localMatrix(el) {
    var list = el.transform && el.transform.baseVal;
    if (list && list.numberOfItems) {
      var m = list.consolidate().matrix;
      return new DOMMatrix([m.a, m.b, m.c, m.d, m.e, m.f]);
    }
    return new DOMMatrix();
  }
  // 元素到画板坐标系的累计矩阵
  function cumulativeMatrix(el) {
    var m = new DOMMatrix(), node = el;
    while (node && node !== artboard) {
      m = localMatrix(node).multiply(m);
      node = node.parentNode;
    }
    return m;
  }
  function setLocalMatrix(el, m) {
    el.setAttribute('transform',
      'matrix(' + [m.a, m.b, m.c, m.d, m.e, m.f].map(function (v) {
        return Math.round(v * 10000) / 10000;
      }).join(' ') + ')');
  }
  // 在画板坐标系里对元素施加一个增量矩阵（移动/缩放/旋转共用）
  function applyDelta(el, delta) {
    var parent = el.parentNode;
    var parentM = parent === artboard ? new DOMMatrix() : cumulativeMatrix(parent);
    var newCum = delta.multiply(cumulativeMatrix(el));
    setLocalMatrix(el, parentM.inverse().multiply(newCum));
  }
  function bboxCorners(el) {
    var b = el.getBBox(), m = cumulativeMatrix(el);
    return [
      [b.x, b.y], [b.x + b.width, b.y],
      [b.x + b.width, b.y + b.height], [b.x, b.y + b.height]
    ].map(function (p) {
      var pt = new DOMPoint(p[0], p[1]).matrixTransform(m);
      return { x: pt.x, y: pt.y };
    });
  }
  function bboxCenter(el) {
    var c = bboxCorners(el);
    return {
      x: (c[0].x + c[2].x) / 2,
      y: (c[0].y + c[2].y) / 2
    };
  }
  function viewBox() {
    var vb = artboard.viewBox.baseVal;
    return { x: vb.x, y: vb.y, w: vb.width || 600, h: vb.height || 900 };
  }

  /* ---------- 视图：缩放 / 平移 / 适应屏幕 ---------- */
  function applyView() {
    viewport.style.transform =
      'translate(' + panX + 'px,' + panY + 'px) scale(' + zoom + ')';
    $('#zoom-label').textContent = Math.round(zoom * 100) + '%';
    drawSelection();
  }
  function fitView() {
    var vb = viewBox(), r = stage.getBoundingClientRect();
    // 多画板时上方有标签条，画布避开它
    var topPad = (typeof artboards !== 'undefined' && artboards.length > 1) ? 100 : 0;
    zoom = Math.min((r.width - 60) / vb.w, (r.height - 60 - topPad) / vb.h, 1.5);
    // SVG 元素宽高等于 vb.w/vb.h，viewBox 原点已由浏览器映射到元素左上角；
    // 平移只负责把元素居中，不能再减 vb.x/vb.y（私有解析的画布原点常为负数）。
    panX = (r.width - vb.w * zoom) / 2;
    panY = topPad + (r.height - topPad - vb.h * zoom) / 2;
    applyView();
  }
  function zoomAt(cx, cy, factor) {
    var nz = Math.max(0.05, Math.min(8, zoom * factor));
    panX = cx - (cx - panX) * (nz / zoom);
    panY = cy - (cy - panY) * (nz / zoom);
    zoom = nz;
    applyView();
  }
  // 屏幕坐标 → 画板坐标
  function toArtboard(clientX, clientY) {
    var r = stage.getBoundingClientRect();
    var vb = viewBox();
    return {
      x: vb.x + (clientX - r.left - panX) / zoom,
      y: vb.y + (clientY - r.top - panY) / zoom
    };
  }
  stage.addEventListener('wheel', function (e) {
    e.preventDefault();
    var r = stage.getBoundingClientRect();
    zoomAt(e.clientX - r.left, e.clientY - r.top, e.deltaY < 0 ? 1.1 : 0.9);
  }, { passive: false });
  $('#btn-zoom-in').onclick = function () {
    var r = stage.getBoundingClientRect(); zoomAt(r.width / 2, r.height / 2, 1.2);
  };
  $('#btn-zoom-out').onclick = function () {
    var r = stage.getBoundingClientRect(); zoomAt(r.width / 2, r.height / 2, 0.83);
  };
  $('#btn-fit').onclick = fitView;

  /* ---------- 选中框（画在 SVG 最上层的 overlay 组里，导出/快照时剔除） ---------- */
  var overlay = document.createElementNS(SVGNS, 'g');
  overlay.id = '__overlay';
  artboard.appendChild(overlay);

  function drawSelection() {
    overlay.innerHTML = '';
    if (!selected || !artboard.contains(selected)) return;
    var pts;
    try { pts = bboxCorners(selected); } catch (e) { return; }
    var poly = document.createElementNS(SVGNS, 'polygon');
    poly.setAttribute('points', pts.map(function (p) { return p.x + ',' + p.y; }).join(' '));
    poly.setAttribute('class', 'sel-box');
    poly.setAttribute('vector-effect', 'non-scaling-stroke');
    overlay.appendChild(poly);
    var r = 6 / zoom;
    pts.forEach(function (p, i) {
      var h = document.createElementNS(SVGNS, 'circle');
      h.setAttribute('cx', p.x); h.setAttribute('cy', p.y); h.setAttribute('r', r);
      h.setAttribute('class', 'sel-handle');
      h.setAttribute('vector-effect', 'non-scaling-stroke');
      h.dataset.handle = 'corner-' + i;
      overlay.appendChild(h);
    });
    // 旋转手柄：上边中点外侧
    var top = { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 };
    var center = bboxCenter(selected);
    var dx = top.x - center.x, dy = top.y - center.y;
    var len = Math.hypot(dx, dy) || 1, off = 30 / zoom;
    var rp = { x: top.x + dx / len * off, y: top.y + dy / len * off };
    var line = document.createElementNS(SVGNS, 'line');
    line.setAttribute('x1', top.x); line.setAttribute('y1', top.y);
    line.setAttribute('x2', rp.x); line.setAttribute('y2', rp.y);
    line.setAttribute('class', 'sel-box');
    line.setAttribute('vector-effect', 'non-scaling-stroke');
    overlay.appendChild(line);
    var rot = document.createElementNS(SVGNS, 'circle');
    rot.setAttribute('cx', rp.x); rot.setAttribute('cy', rp.y); rot.setAttribute('r', r);
    rot.setAttribute('class', 'sel-rotate');
    rot.setAttribute('vector-effect', 'non-scaling-stroke');
    rot.dataset.handle = 'rotate';
    overlay.appendChild(rot);
  }

  function isLocked(el) {
    var node = el;
    while (node && node !== artboard) {
      if (node.dataset && node.dataset.locked === '1') return true;
      node = node.parentNode;
    }
    return false;
  }
  function select(el) {
    selected = el && artboard.contains(el) ? el : null;
    drawSelection();
    syncProps();
    renderLayers();
  }

  /* ---------- 撤销 / 重做（SVG 快照） ---------- */
  function snapshot() {
    var clone = artboard.cloneNode(true);
    var ov = clone.querySelector('#__overlay');
    if (ov) ov.remove();
    return clone.innerHTML;
  }
  function restore(html) {
    selected = null;
    artboard.innerHTML = html;
    overlay = document.createElementNS(SVGNS, 'g');
    overlay.id = '__overlay';
    artboard.appendChild(overlay);
    drawSelection(); syncProps(); renderLayers();
  }
  function pushUndo() {
    undoStack.push(snapshot());
    if (undoStack.length > 60) undoStack.shift();
    redoStack = [];
    updateUndoButtons();
  }
  function updateUndoButtons() {
    $('#btn-undo').disabled = undoStack.length <= 1;
    $('#btn-redo').disabled = !redoStack.length;
  }
  function undo() {
    if (undoStack.length <= 1) return;
    redoStack.push(undoStack.pop());
    restore(undoStack[undoStack.length - 1]);
    updateUndoButtons();
  }
  function redo() {
    if (!redoStack.length) return;
    var html = redoStack.pop();
    undoStack.push(html);
    restore(html);
    updateUndoButtons();
  }
  $('#btn-undo').onclick = undo;
  $('#btn-redo').onclick = redo;

  /* ---------- 指针交互：平移 / 移动 / 缩放 / 旋转 ---------- */
  var drag = null;
  stage.addEventListener('pointerdown', function (e) {
    if (e.button === 1 || spaceDown) {
      drag = { type: 'pan', sx: e.clientX, sy: e.clientY, panX: panX, panY: panY };
      stage.classList.add('panning');
      stage.setPointerCapture(e.pointerId);
      return;
    }
    if (e.button !== 0) return;
    var handle = e.target.dataset && e.target.dataset.handle;
    if (handle && selected) {
      var p = toArtboard(e.clientX, e.clientY);
      drag = {
        type: handle === 'rotate' ? 'rotate' : 'scale',
        corner: handle === 'rotate' ? -1 : +handle.split('-')[1],
        start: p, center: bboxCenter(selected),
        corners: bboxCorners(selected), moved: false
      };
      stage.setPointerCapture(e.pointerId);
      return;
    }
    var el = e.target;
    if (el === stage || el === viewport || el === artboard) {
      // 点空白处：取消选中并可拖动平移
      select(null);
      drag = { type: 'pan', sx: e.clientX, sy: e.clientY, panX: panX, panY: panY };
      stage.classList.add('panning');
      stage.setPointerCapture(e.pointerId);
      return;
    }
    if (!artboard.contains(el) || el.closest('#__overlay')) return;
    if (isLocked(el)) { toast('该图层已锁定（如刀模线），不能编辑'); return; }
    // 插入的素材组/链接图占位组整体选中；其余选中被点到的元素本身
    var assetGroup = el.closest('[data-asset]') || el.closest('[data-relink]');
    select(assetGroup || el);
    if (assetGroup && assetGroup.dataset.relink) {
      toast('链接图「' + assetGroup.dataset.relink.split(/[\\/]/).pop() +
        '」未嵌入文件，点右侧「重新链接图片」或双击占位框补图');
    }
    drag = {
      type: 'move', start: toArtboard(e.clientX, e.clientY), moved: false
    };
    stage.setPointerCapture(e.pointerId);
  });

  stage.addEventListener('pointermove', function (e) {
    if (!drag) return;
    if (drag.type === 'pan') {
      panX = drag.panX + (e.clientX - drag.sx);
      panY = drag.panY + (e.clientY - drag.sy);
      applyView();
      return;
    }
    if (!selected) return;
    var p = toArtboard(e.clientX, e.clientY);
    if (drag.type === 'move') {
      var dx = p.x - drag.start.x, dy = p.y - drag.start.y;
      if (!dx && !dy) return;
      applyDelta(selected, new DOMMatrix().translate(dx, dy));
      drag.start = p; drag.moved = true;
    } else if (drag.type === 'rotate') {
      // 以拖动开始时的角度为基准算总转角，Shift 时吸附到 15° 的倍数
      if (drag.startAngle === undefined) {
        drag.startAngle = Math.atan2(drag.start.y - drag.center.y,
                                     drag.start.x - drag.center.x);
        drag.applied = 0;
      }
      var a1 = Math.atan2(p.y - drag.center.y, p.x - drag.center.x);
      var total = (a1 - drag.startAngle) * 180 / Math.PI;
      if (e.shiftKey) total = Math.round(total / 15) * 15;
      var step = total - drag.applied;
      if (step) {
        applyDelta(selected, new DOMMatrix()
          .translate(drag.center.x, drag.center.y).rotate(step)
          .translate(-drag.center.x, -drag.center.y));
        drag.applied = total;
        drag.moved = true;
      }
    } else if (drag.type === 'scale') {
      // 沿元素自身两条边方向计算缩放倍数，旋转过的元素也不会变形错位
      var c = drag.corners, center = drag.center;
      var corner = c[drag.corner];
      var opp = c[(drag.corner + 2) % 4];
      var axisX = { x: c[1].x - c[0].x, y: c[1].y - c[0].y };
      var axisY = { x: c[3].x - c[0].x, y: c[3].y - c[0].y };
      var lx = Math.hypot(axisX.x, axisX.y) || 1;
      var ly = Math.hypot(axisY.x, axisY.y) || 1;
      axisX = { x: axisX.x / lx, y: axisX.y / lx };
      axisY = { x: axisY.x / ly, y: axisY.y / ly };
      var rel = { x: p.x - opp.x, y: p.y - opp.y };
      var orig = { x: corner.x - opp.x, y: corner.y - opp.y };
      var kx = (rel.x * axisX.x + rel.y * axisX.y) /
               ((orig.x * axisX.x + orig.y * axisX.y) || 1);
      var ky = (rel.x * axisY.x + rel.y * axisY.y) /
               ((orig.x * axisY.x + orig.y * axisY.y) || 1);
      if (e.shiftKey) { var k = Math.max(Math.abs(kx), Math.abs(ky)); kx = ky = k; }
      kx = Math.max(0.02, kx); ky = Math.max(0.02, ky);
      var ang = Math.atan2(axisX.y, axisX.x) * 180 / Math.PI;
      // 以对角点为锚点：先转到元素方向，缩放，再转回
      var delta = new DOMMatrix()
        .translate(opp.x, opp.y).rotate(ang).scale(kx, ky).rotate(-ang)
        .translate(-opp.x, -opp.y);
      // 每帧都基于拖动开始时的角点计算，所以先撤销上一帧的缩放
      if (drag.lastDelta) {
        applyDelta(selected, drag.lastDelta.inverse());
      }
      applyDelta(selected, delta);
      drag.lastDelta = delta;
      drag.moved = true;
      void center;
    }
    drawSelection();
  });

  stage.addEventListener('pointerup', function () {
    stage.classList.remove('panning');
    if (drag && drag.moved) pushUndo();
    drag = null;
  });

  /* ---------- 双击文字：行内编辑 ---------- */
  stage.addEventListener('dblclick', function (e) {
    var el = e.target;
    var relinkGroup = el && el.closest && el.closest('[data-relink]');
    if (relinkGroup && !isLocked(relinkGroup)) {
      select(relinkGroup);
      openRelinkPicker(relinkGroup);
      return;
    }
    if (!el || el.tagName !== 'text' || isLocked(el)) return;
    select(el);
    var pts = bboxCorners(el);
    var minX = Math.min.apply(null, pts.map(function (p) { return p.x; }));
    var minY = Math.min.apply(null, pts.map(function (p) { return p.y; }));
    var maxX = Math.max.apply(null, pts.map(function (p) { return p.x; }));
    var maxY = Math.max.apply(null, pts.map(function (p) { return p.y; }));
    var r = stage.getBoundingClientRect();
    var input = document.createElement('input');
    input.id = 'text-editor-overlay';
    input.value = el.textContent;
    var vb = viewBox();
    input.style.left = (panX + (minX - vb.x) * zoom) + 'px';
    input.style.top = (panY + (minY - vb.y) * zoom) + 'px';
    input.style.width = Math.max(120, (maxX - minX) * zoom + 20) + 'px';
    input.style.height = Math.max(30, (maxY - minY) * zoom + 10) + 'px';
    input.style.fontSize = Math.max(14, (parseFloat(el.getAttribute('font-size')) || 24) * zoom * 0.8) + 'px';
    void r;
    stage.appendChild(input);
    input.focus(); input.select();
    var done = false;
    function commit(save) {
      if (done) return; done = true;
      if (save && input.value !== el.textContent) {
        el.textContent = input.value;
        pushUndo(); syncProps(); drawSelection();
      }
      input.remove();
    }
    input.addEventListener('blur', function () { commit(true); });
    input.addEventListener('keydown', function (ev) {
      ev.stopPropagation();
      if (ev.key === 'Enter') commit(true);
      if (ev.key === 'Escape') commit(false);
    });
  });

  /* ---------- 图层面板 ---------- */
  function topLevelItems() {
    return Array.prototype.filter.call(artboard.children, function (el) {
      return el.id !== '__overlay' && el.tagName !== 'defs';
    });
  }
  function itemName(el) {
    return el.dataset.name || el.id ||
      ({ g: '组', text: '文字', rect: '矩形', circle: '圆形', ellipse: '椭圆',
         path: '图形', image: '图片', line: '直线', polygon: '多边形' }[el.tagName] || el.tagName);
  }
  var layersRenderSeq = 0;
  function renderLayers() {
    var seq = ++layersRenderSeq;
    var ul = $('#layers');
    ul.innerHTML = '';
    // 列表从上到下 = 画布从上到下（DOM 里越靠后越在上层）
    var items = topLevelItems().slice().reverse();
    function buildLi(el) {
      var li = document.createElement('li');
      if (selected === el || (selected && el.contains(selected))) li.className = 'active';
      var hidden = el.style.display === 'none';
      var locked = el.dataset.locked === '1';
      li.innerHTML =
        '<span class="lname"></span>' +
        '<button data-act="up" title="上移一层">↑</button>' +
        '<button data-act="down" title="下移一层">↓</button>' +
        '<button data-act="eye" title="显示/隐藏" class="' + (hidden ? 'off' : '') + '">👁</button>' +
        '<button data-act="lock" title="锁定/解锁" class="' + (locked ? '' : 'off') + '">🔒</button>';
      li.querySelector('.lname').textContent = itemName(el);
      li.onclick = function (e) {
        var act = e.target.dataset && e.target.dataset.act;
        if (act === 'eye') {
          el.style.display = hidden ? '' : 'none';
          pushUndo(); renderLayers(); drawSelection();
        } else if (act === 'lock') {
          el.dataset.locked = locked ? '' : '1';
          if (!locked && selected && el.contains(selected)) select(null);
          pushUndo(); renderLayers();
        } else if (act === 'up' && el.nextElementSibling &&
                   el.nextElementSibling.id !== '__overlay') {
          artboard.insertBefore(el.nextElementSibling, el);
          pushUndo(); renderLayers(); drawSelection();
        } else if (act === 'down' && el.previousElementSibling &&
                   el.previousElementSibling.tagName !== 'defs') {
          artboard.insertBefore(el, el.previousElementSibling);
          pushUndo(); renderLayers(); drawSelection();
        } else if (!act) {
          if (isLocked(el)) { toast('该图层已锁定'); return; }
          select(el);
        }
      };
      return li;
    }
    // 一次拼好再挂 DOM，避免逐行 append 触发反复布局；
    // 图层多（>100）时分片渲染，中间让出主线程先画画布
    var i = 0;
    function chunk() {
      if (seq !== layersRenderSeq) return;   // 已有更新的一轮，旧的作废
      var frag = document.createDocumentFragment();
      var end = Math.min(items.length, i + 100);
      for (; i < end; i++) frag.appendChild(buildLi(items[i]));
      ul.appendChild(frag);
      if (i < items.length) setTimeout(chunk, 0);
    }
    chunk();
  }

  function rgbToHex(v) {
    if (!v || v === 'none' || v === 'transparent') return '#000000';
    if (/^#[0-9a-f]{6}$/i.test(v)) return v;
    var m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(v);
    if (!m) return '#000000';
    return '#' + [m[1], m[2], m[3]].map(function (n) {
      return (+n).toString(16).padStart(2, '0');
    }).join('');
  }
  function syncProps() {
    var has = !!selected;
    $('#props-empty').hidden = has;
    $('#props').hidden = !has;
    if (!has) return;
    var el = selected, isText = el.tagName === 'text', isImg = el.tagName === 'image';
    $('#prop-name').textContent = itemName(el);
    $('#row-text').hidden = !isText;
    $('#row-font').hidden = !isText;
    $('#row-fontsize').hidden = !isText;
    $('#row-bold').hidden = !isText;
    $('#prop-cutout').hidden = !isImg;
    $('#prop-relink').hidden = !(el.dataset && el.dataset.relink);
    if (isText) {
      $('#prop-text').value = el.textContent;
      $('#prop-fontsize').value = parseFloat(el.getAttribute('font-size')) || 24;
      $('#prop-bold').checked = (+el.getAttribute('font-weight') >= 700) ||
        el.getAttribute('font-weight') === 'bold';
      /* 按元素当前的 font-family 首选字体名，在字体库下拉里找到对应项 */
      var famName = (el.getAttribute('font-family') || '')
        .split(',')[0].replace(/['"]/g, '').trim().toLowerCase();
      var fontSel = $('#prop-font'), matched = null;
      for (var i = 0; i < fontSel.options.length; i++) {
        var optName = fontSel.options[i].value
          .split(',')[0].replace(/['"]/g, '').trim().toLowerCase();
        if (optName === famName) { matched = fontSel.options[i].value; break; }
      }
      fontSel.value = matched || lastFont;
    }
    $('#prop-fill').value = rgbToHex(el.getAttribute('fill') ||
      getComputedStyle(el).fill);
    $('#prop-stroke').value = rgbToHex(el.getAttribute('stroke') ||
      getComputedStyle(el).stroke);
    $('#prop-stroke-width').value = parseFloat(el.getAttribute('stroke-width')) || 0;
    $('#prop-opacity').value = parseFloat(el.getAttribute('opacity')) || 1;
  }
  function propChanged() { pushUndo(); drawSelection(); }
  $('#prop-text').addEventListener('input', function () {
    if (selected) { selected.textContent = this.value; drawSelection(); }
  });
  $('#prop-text').addEventListener('change', propChanged);
  $('#prop-font').addEventListener('change', function () {
    lastFont = this.value;
    if (selected) { selected.setAttribute('font-family', this.value); propChanged(); }
  });
  $('#prop-fontsize').addEventListener('input', function () {
    if (selected) { selected.setAttribute('font-size', this.value); drawSelection(); }
  });
  $('#prop-fontsize').addEventListener('change', propChanged);
  $('#prop-bold').addEventListener('change', function () {
    if (selected) {
      selected.setAttribute('font-weight', this.checked ? '700' : '400');
      propChanged();
    }
  });
  $('#prop-fill').addEventListener('input', function () {
    if (selected) selected.setAttribute('fill', this.value);
  });
  $('#prop-fill').addEventListener('change', propChanged);
  $('#prop-fill-none').onclick = function () {
    if (selected) { selected.setAttribute('fill', 'none'); propChanged(); }
  };
  $('#prop-stroke').addEventListener('input', function () {
    if (selected) {
      selected.setAttribute('stroke', this.value);
      if (!parseFloat(selected.getAttribute('stroke-width'))) {
        selected.setAttribute('stroke-width', 2);
        $('#prop-stroke-width').value = 2;
      }
    }
  });
  $('#prop-stroke').addEventListener('change', propChanged);
  $('#prop-stroke-none').onclick = function () {
    if (selected) { selected.setAttribute('stroke', 'none'); propChanged(); }
  };
  $('#prop-stroke-width').addEventListener('input', function () {
    if (selected) selected.setAttribute('stroke-width', this.value);
  });
  $('#prop-stroke-width').addEventListener('change', propChanged);
  $('#prop-opacity').addEventListener('input', function () {
    if (selected) selected.setAttribute('opacity', this.value);
  });
  $('#prop-opacity').addEventListener('change', propChanged);

  function deleteSelected() {
    if (!selected) return;
    selected.remove();
    select(null);
    pushUndo(); renderLayers();
  }
  function duplicateSelected() {
    if (!selected) return;
    var copy = selected.cloneNode(true);
    copy.removeAttribute('id');
    artboard.insertBefore(copy, overlay);
    applyDelta(copy, new DOMMatrix().translate(24, 24));
    select(copy);
    pushUndo(); renderLayers();
  }
  $('#prop-delete').onclick = deleteSelected;
  $('#prop-duplicate').onclick = duplicateSelected;

  /* ---------- 链接图重新链接 ----------
     私有数据解析出的链接图只有引用、没有图片数据，占位框带 data-relink；
     选中后点属性面板按钮或双击占位框，选本地图片补回去（保持原框大小）。 */
  var relinkTarget = null;
  function openRelinkPicker(group) {
    relinkTarget = group;
    $('#file-relink').click();
  }
  $('#prop-relink').onclick = function () {
    if (selected && selected.dataset && selected.dataset.relink) {
      openRelinkPicker(selected);
    }
  };
  $('#file-relink').addEventListener('change', function () {
    var file = this.files[0];
    this.value = '';
    var group = relinkTarget ||
      (selected && selected.dataset && selected.dataset.relink ? selected : null);
    relinkTarget = null;
    if (!file || !group || !artboard.contains(group)) return;
    var reader = new FileReader();
    reader.onload = function () {
      var rect = group.querySelector('rect');
      var x = rect ? rect.getAttribute('x') : 0;
      var y = rect ? rect.getAttribute('y') : 0;
      var w = rect ? rect.getAttribute('width') : 100;
      var h = rect ? rect.getAttribute('height') : 100;
      group.innerHTML = '';
      var img = document.createElementNS(SVGNS, 'image');
      img.setAttribute('href', reader.result);
      img.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href',
        reader.result);
      img.setAttribute('x', x);
      img.setAttribute('y', y);
      img.setAttribute('width', w);
      img.setAttribute('height', h);
      img.setAttribute('preserveAspectRatio', 'none');
      group.appendChild(img);
      group.removeAttribute('data-relink');
      group.dataset.name = '图片：' + file.name;
      select(group);
      pushUndo(); renderLayers(); drawSelection();
      toast('已重新链接图片「' + file.name + '」');
    };
    reader.onerror = function () { toast('图片读取失败'); };
    reader.readAsDataURL(file);
  });

  /* ---------- 插入元素 ---------- */
  function insertElement(el, name) {
    el.dataset.name = name;
    artboard.insertBefore(el, overlay);
    select(el);
    pushUndo(); renderLayers();
    return el;
  }
  function center() {
    var vb = viewBox();
    return { x: vb.x + vb.w / 2, y: vb.y + vb.h / 2 };
  }
  $('#btn-text').onclick = function () {
    var c = center();
    var t = document.createElementNS(SVGNS, 'text');
    t.setAttribute('x', c.x); t.setAttribute('y', c.y);
    t.setAttribute('text-anchor', 'middle');
    t.setAttribute('font-family', lastFont);
    t.setAttribute('font-size', 48);
    t.setAttribute('font-weight', '700');
    t.setAttribute('fill', '#111827');
    t.textContent = '双击改字';
    insertElement(t, '文字');
    toast('已添加文字，双击可改内容');
  };
  var SHAPES = {
    rect: ['矩形', function (c) {
      var el = document.createElementNS(SVGNS, 'rect');
      el.setAttribute('x', c.x - 110); el.setAttribute('y', c.y - 70);
      el.setAttribute('width', 220); el.setAttribute('height', 140);
      el.setAttribute('rx', 12); el.setAttribute('fill', '#38bdf8');
      return el;
    }],
    circle: ['圆形', function (c) {
      var el = document.createElementNS(SVGNS, 'circle');
      el.setAttribute('cx', c.x); el.setAttribute('cy', c.y);
      el.setAttribute('r', 90); el.setAttribute('fill', '#f59e0b');
      return el;
    }],
    ellipse: ['椭圆', function (c) {
      var el = document.createElementNS(SVGNS, 'ellipse');
      el.setAttribute('cx', c.x); el.setAttribute('cy', c.y);
      el.setAttribute('rx', 130); el.setAttribute('ry', 80);
      el.setAttribute('fill', '#34d399');
      return el;
    }],
    triangle: ['三角形', function (c) {
      var el = document.createElementNS(SVGNS, 'polygon');
      el.setAttribute('points',
        c.x + ',' + (c.y - 100) + ' ' + (c.x + 110) + ',' + (c.y + 80) +
        ' ' + (c.x - 110) + ',' + (c.y + 80));
      el.setAttribute('fill', '#a78bfa');
      return el;
    }],
    heart: ['爱心', function (c) {
      var el = document.createElementNS(SVGNS, 'path');
      el.setAttribute('d',
        'M' + c.x + ' ' + (c.y + 95) +
        ' C' + (c.x - 130) + ' ' + (c.y + 10) + ' ' + (c.x - 105) + ' ' + (c.y - 95) +
        ' ' + (c.x - 45) + ' ' + (c.y - 95) +
        ' C' + (c.x - 18) + ' ' + (c.y - 95) + ' ' + c.x + ' ' + (c.y - 70) +
        ' ' + c.x + ' ' + (c.y - 48) +
        ' C' + c.x + ' ' + (c.y - 70) + ' ' + (c.x + 18) + ' ' + (c.y - 95) +
        ' ' + (c.x + 45) + ' ' + (c.y - 95) +
        ' C' + (c.x + 105) + ' ' + (c.y - 95) + ' ' + (c.x + 130) + ' ' + (c.y + 10) +
        ' ' + c.x + ' ' + (c.y + 95) + ' Z');
      el.setAttribute('fill', '#e63946');
      return el;
    }],
    line: ['直线', function (c) {
      var el = document.createElementNS(SVGNS, 'line');
      el.setAttribute('x1', c.x - 130); el.setAttribute('y1', c.y + 60);
      el.setAttribute('x2', c.x + 130); el.setAttribute('y2', c.y - 60);
      el.setAttribute('stroke', '#111827'); el.setAttribute('stroke-width', 6);
      el.setAttribute('stroke-linecap', 'round');
      return el;
    }],
    star: ['星形', function (c) {
      var el = document.createElementNS(SVGNS, 'path');
      var pts = [];
      for (var i = 0; i < 10; i++) {
        var r = i % 2 ? 42 : 100;
        var a = -Math.PI / 2 + i * Math.PI / 5;
        pts.push((i ? 'L' : 'M') + (c.x + r * Math.cos(a)).toFixed(1) +
                 ' ' + (c.y + r * Math.sin(a)).toFixed(1));
      }
      el.setAttribute('d', pts.join(' ') + ' Z');
      el.setAttribute('fill', '#f5b301');
      return el;
    }],
    arrow: ['箭头', function (c) {
      var el = document.createElementNS(SVGNS, 'path');
      el.setAttribute('d',
        'M' + (c.x - 120) + ' ' + (c.y - 28) +
        ' L' + (c.x + 30) + ' ' + (c.y - 28) +
        ' L' + (c.x + 30) + ' ' + (c.y - 75) +
        ' L' + (c.x + 125) + ' ' + c.y +
        ' L' + (c.x + 30) + ' ' + (c.y + 75) +
        ' L' + (c.x + 30) + ' ' + (c.y + 28) +
        ' L' + (c.x - 120) + ' ' + (c.y + 28) + ' Z');
      el.setAttribute('fill', '#0284c7');
      return el;
    }]
  };

  /* 基础图形滚轮表：一个按钮，点开后图形围成一圈 */
  var WHEEL_ITEMS = [
    ['rect', '▭'], ['circle', '●'], ['ellipse', '⬭'], ['triangle', '▲'],
    ['heart', '♥'], ['star', '★'], ['arrow', '➜'], ['line', '╱']
  ];
  var wheel = $('#shape-wheel'), wheelDisc = $('#shape-wheel-disc');
  WHEEL_ITEMS.forEach(function (item, i) {
    var def = SHAPES[item[0]];
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'wheel-item';
    var ang = -Math.PI / 2 + i * Math.PI * 2 / WHEEL_ITEMS.length;
    var radius = 128;
    btn.style.transform = 'translate(' + Math.round(radius * Math.cos(ang)) +
      'px,' + Math.round(radius * Math.sin(ang)) + 'px)';
    btn.innerHTML = '<span class="wic"></span><span class="wlb"></span>';
    btn.querySelector('.wic').textContent = item[1];
    btn.querySelector('.wlb').textContent = def[0];
    btn.onclick = function (e) {
      e.stopPropagation();
      closeWheel();
      insertElement(def[1](center()), def[0]);
    };
    wheelDisc.appendChild(btn);
  });
  function openWheel() {
    var r = $('#btn-shapes').getBoundingClientRect();
    var cx = Math.max(180, Math.min(window.innerWidth - 180, r.left + r.width / 2));
    var cy = Math.max(190, Math.min(window.innerHeight - 190, r.top + r.height / 2));
    wheelDisc.style.left = cx + 'px';
    wheelDisc.style.top = cy + 'px';
    wheel.hidden = false;
  }
  function closeWheel() { wheel.hidden = true; }
  $('#btn-shapes').onclick = function () {
    if (wheel.hidden) openWheel(); else closeWheel();
  };
  wheel.addEventListener('click', function (e) {
    if (e.target === wheel) closeWheel();
  });

  /* ---------- 图形库 ---------- */
  var BUILTIN_ASSETS = [
    { name: 'NearBear 商标', category: '商标', url: 'assets/nearbear-logo.svg' },
    { name: '星形徽章', category: '常用图形', url: 'assets/star-badge.svg' },
    { name: '爱心', category: '常用图形', url: 'assets/heart.svg' },
    { name: 'SALE 爆炸贴', category: '常用图形', url: 'assets/sale-burst.svg' }
  ];
  // 与广告库「素材库」共用同一份素材（正式版存服务器）
  var LS_KEY = 'nearbear-assets-v1';
  function uploadedAssets() {
    var list = [];
    try { list = JSON.parse(localStorage.getItem(LS_KEY) || '[]'); }
    catch (e) { list = []; }
    // 迁移旧版图形库数据（ai-editor-assets，字段 dataURL）
    try {
      var old = JSON.parse(localStorage.getItem('ai-editor-assets') || '[]');
      if (old.length) {
        old.forEach(function (a) {
          list.push({ id: 'old-' + Math.random().toString(36).slice(2, 9),
                      name: a.name, category: '其他', dataUrl: a.dataURL });
        });
        localStorage.setItem(LS_KEY, JSON.stringify(list));
        localStorage.removeItem('ai-editor-assets');
      }
    } catch (e) { /* 旧数据读不出来就跳过 */ }
    return list;
  }
  function saveAssets(list) {
    localStorage.setItem(LS_KEY, JSON.stringify(list));
  }
  function renderLibrary() {
    var grid = $('#library-grid');
    grid.innerHTML = '';
    BUILTIN_ASSETS.forEach(function (a) {
      grid.appendChild(assetTile(a.name, a.url, function () {
        fetch(a.url).then(function (r) { return r.text(); })
          .then(function (svg) { insertSvgAsset(svg, a.name); })
          .catch(function () { toast('素材加载失败（本地 file:// 打开时浏览器会拦截，请用 http 预览）'); });
      }));
    });
    uploadedAssets().forEach(function (a) {
      var tile = assetTile(a.name, a.dataUrl, function () {
        if (/^data:image\/svg/.test(a.dataUrl)) {
          var svg = decodeURIComponent(a.dataUrl.split(',').slice(1).join(','));
          insertSvgAsset(svg, a.name);
        } else {
          insertRasterAsset(a.dataUrl, a.name);
        }
      });
      tile.title = '点击插入；右键删除该素材';
      tile.oncontextmenu = function (e) {
        e.preventDefault();
        saveAssets(uploadedAssets().filter(function (x) { return x.id !== a.id; }));
        renderLibrary();
        toast('已删除素材「' + a.name + '」');
      };
      grid.appendChild(tile);
    });
  }
  function assetTile(name, thumb, onClick) {
    var div = document.createElement('div');
    div.className = 'asset';
    var img = document.createElement('img');
    img.src = thumb; img.alt = name;
    var span = document.createElement('span');
    span.textContent = name;
    div.appendChild(img); div.appendChild(span);
    div.onclick = onClick;
    return div;
  }
  // SVG 素材作为矢量组插入，缩放到宽约 240 并居中
  function insertSvgAsset(svgText, name) {
    var doc = new DOMParser().parseFromString(svgText, 'image/svg+xml');
    var src = doc.querySelector('svg');
    if (!src) { toast('这个 SVG 素材读不出来'); return; }
    var vb = (src.getAttribute('viewBox') || '0 0 100 100').split(/[\s,]+/).map(Number);
    var g = document.createElementNS(SVGNS, 'g');
    g.dataset.asset = '1';
    Array.prototype.forEach.call(src.childNodes, function (node) {
      g.appendChild(document.importNode(node, true));
    });
    artboard.insertBefore(g, overlay);
    var targetW = 240, scale = targetW / (vb[2] || 100);
    var c = center();
    setLocalMatrix(g, new DOMMatrix()
      .translate(c.x - targetW / 2, c.y - (vb[3] * scale) / 2)
      .scale(scale).translate(-vb[0], -vb[1]));
    g.dataset.name = name;
    select(g);
    pushUndo(); renderLayers();
  }
  function insertRasterAsset(dataURL, name, maxW) {
    var img = new Image();
    img.onload = function () {
      var w = Math.min(maxW || 300, img.naturalWidth);
      var h = w * img.naturalHeight / img.naturalWidth;
      var c = center();
      var el = document.createElementNS(SVGNS, 'image');
      el.setAttribute('href', dataURL);
      el.setAttribute('x', c.x - w / 2); el.setAttribute('y', c.y - h / 2);
      el.setAttribute('width', w); el.setAttribute('height', h);
      insertElement(el, name);
    };
    img.onerror = function () { toast('图片读取失败'); };
    img.src = dataURL;
  }
  $('#btn-asset-upload').onclick = function () { $('#file-asset').click(); };
  $('#file-asset').addEventListener('change', function () {
    var files = Array.prototype.slice.call(this.files);
    this.value = '';
    var list = uploadedAssets(), pending = files.length;
    if (!pending) return;
    files.forEach(function (file) {
      var reader = new FileReader();
      reader.onload = function () {
        list.push({
          id: 'a-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
          name: file.name.replace(/\.[^.]+$/, ''),
          category: '其他',
          dataUrl: reader.result
        });
        if (--pending === 0) {
          try {
            saveAssets(list);
            renderLibrary();
            toast('素材已加入图形库（广告库素材库里也能看到）');
          } catch (e) {
            toast('素材太大，本机存储放不下（测试版用 localStorage，正式版存服务器）');
          }
        }
      };
      reader.readAsDataURL(file);
    });
  });

  /* ---------- 抠图 ---------- */
  function setBusy(btn, busy, busyText) {
    if (!btn.dataset.label) btn.dataset.label = btn.textContent;
    btn.disabled = busy;
    btn.textContent = busy ? busyText : btn.dataset.label;
  }
  $('#btn-cutout-upload').onclick = function () { $('#file-cutout').click(); };
  $('#file-cutout').addEventListener('change', function () {
    var file = this.files[0];
    this.value = '';
    if (!file) return;
    var btn = $('#btn-cutout-upload');
    setBusy(btn, true, '✂️ 抠图中…');
    Cutout.removeBackground(file).then(function (dataURL) {
      insertRasterAsset(dataURL, '抠图图片', 420);
      toast('抠图完成，已插入画布');
    }).catch(function (err) {
      toast(err.message);
    }).then(function () { setBusy(btn, false); });
  });
  $('#prop-cutout').onclick = function () {
    if (!selected || selected.tagName !== 'image') return;
    var btn = this, el = selected;
    var href = el.getAttribute('href') || el.getAttribute('xlink:href');
    if (!href) { toast('这张图片没有可抠图的数据'); return; }
    setBusy(btn, true, '✂️ 抠图中…');
    Cutout.removeBackground(href).then(function (dataURL) {
      el.setAttribute('href', dataURL); // 保留原来的位置和大小
      pushUndo(); drawSelection();
      toast('抠图完成');
    }).catch(function (err) {
      toast(err.message);
    }).then(function () { setBusy(btn, false); });
  };

  /* ---------- 上传源文件（SVG / AI / PDF） ---------- */
  // 深拷贝导入的 SVG 节点并规范化标签名：PDF.js SVGGraphics 生成的是
  // 带 svg: 前缀的标签（<svg:g>/<svg:path>…），经 innerHTML 字符串搬运后
  // 浏览器不认、整幅空白；这里逐个重建为无前缀的 SVG 元素再插入。
  // 顺带清理脚本与事件属性，避免导入文件带入可执行内容。
  function cloneSvgNode(node) {
    if (node.nodeType === 3 || node.nodeType === 4) {
      return document.createTextNode(node.nodeValue);
    }
    if (node.nodeType !== 1) return null;
    var name = node.localName || node.tagName;
    if (name === 'script') return null;
    var el = document.createElementNS(node.namespaceURI || SVGNS, name);
    Array.prototype.slice.call(node.attributes).forEach(function (attr) {
      if (/^on/i.test(attr.name)) return;
      if (attr.name === 'xmlns' || attr.name.indexOf('xmlns:') === 0) return;
      if (attr.namespaceURI) el.setAttributeNS(attr.namespaceURI, attr.name, attr.value);
      else el.setAttribute(attr.name, attr.value);
    });
    // SVGGraphics 的图片常用 xlink:href；同时补普通 href，
    // 序列化/恢复、导出和属性读取时都更稳（反之亦然）。
    if (name === 'image' || name === 'use') {
      var xlink = el.getAttribute('xlink:href');
      var href = el.getAttribute('href');
      if (xlink && !href) el.setAttribute('href', xlink);
      if (href && !xlink) {
        el.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', href);
      }
    }
    Array.prototype.slice.call(node.childNodes).forEach(function (child) {
      var c = cloneSvgNode(child);
      if (c) el.appendChild(c);
    });
    return el;
  }
  /* ---------- 多画板状态 ----------
     源文件含多个画板/页时全部转换进来，上方标签条切换；
     每个画板单独保存内容与撤销栈，切换回来编辑不丢失。 */
  var artboards = [];   // [{name, vb:{x,y,w,h}, html, thumb, undoStack, redoStack}]
  var currentAB = 0;
  // 打开源文件时待写入转换缓存的键（见文件尾部缓存模块）；从缓存打开时为空
  var pendingCacheSave = null;

  function captureCurrent() {
    var ab = artboards[currentAB];
    if (!ab) return;
    ab.html = snapshot();
    ab.vb = viewBox();
    ab.undoStack = undoStack;
    ab.redoStack = redoStack;
    if (artboards.length > 1) refreshThumb(ab);
  }
  function applyArtboard(i) {
    var ab = artboards[i];
    currentAB = i;
    artboard.setAttribute('viewBox',
      ab.vb.x + ' ' + ab.vb.y + ' ' + ab.vb.w + ' ' + ab.vb.h);
    artboard.setAttribute('width', ab.vb.w);
    artboard.setAttribute('height', ab.vb.h);
    undoStack = ab.undoStack && ab.undoStack.length ? ab.undoStack : [ab.html];
    redoStack = ab.redoStack || [];
    restore(ab.html);
    updateUndoButtons();
    fitView();
    renderTabs();
  }
  function loadArtboards(list) {
    artboards = list;
    list.forEach(function (ab) {
      ab.undoStack = [ab.html];
      ab.redoStack = [];
    });
    applyArtboard(0);
    // 画板缩略图空闲时再生成（序列化整板+光栅化很慢，不能堵打开）
    if (list.length > 1) {
      scheduleIdle(function () {
        list.forEach(function (ab) {
          if (!ab.thumb && ab.kind !== 'raster') refreshThumb(ab);
        });
      });
    }
    // 转换结果写缓存：此刻 html 是刚转换完的原始内容（字符串不可变，
    // 之后用户编辑不会污染缓存）；全参考图的失败结果不缓存
    if (pendingCacheSave &&
        list.some(function (ab) { return ab.kind !== 'raster'; })) {
      var pc = pendingCacheSave;
      pendingCacheSave = null;
      var snapshotBoards = list.map(function (ab) {
        return {
          name: ab.name, vb: ab.vb, html: ab.html,
          thumb: ab.thumb || null, kind: ab.kind || 'vector',
          conversion: ab.conversion || null
        };
      });
      scheduleIdle(function () {
        cachePutConverted(pc.key, pc.label, snapshotBoards);
      });
    } else {
      pendingCacheSave = null;
    }
  }
  function switchArtboard(i) {
    if (i === currentAB || !artboards[i]) return;
    captureCurrent();
    applyArtboard(i);
  }
  // 编辑后刷新该画板缩略图（序列化当前内容画到小画布上）
  function refreshThumb(ab) {
    try {
      var svg = '<svg xmlns="' + SVGNS +
          '" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="' +
        ab.vb.x + ' ' + ab.vb.y + ' ' + ab.vb.w + ' ' + ab.vb.h +
        '" width="' + ab.vb.w + '" height="' + ab.vb.h + '">' + ab.html + '</svg>';
      var url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
      var img = new Image();
      img.onload = function () {
        var scale = Math.min(1, 240 / ab.vb.w, 240 / ab.vb.h);
        var canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(ab.vb.w * scale));
        canvas.height = Math.max(1, Math.round(ab.vb.h * scale));
        var ctx = canvas.getContext('2d');
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        URL.revokeObjectURL(url);
        ab.thumb = canvas.toDataURL('image/jpeg', 0.85);
        renderTabs();
        if (!$('#artboard-overview').hidden) renderOverview();
      };
      img.onerror = function () { URL.revokeObjectURL(url); };
      img.src = url;
    } catch (e) { /* 缩略图刷新失败不影响编辑 */ }
  }
  function renderTabs() {
    var bar = $('#artboard-tabs'), list = $('#artboard-tab-list');
    bar.hidden = artboards.length <= 1;
    list.innerHTML = '';
    if (artboards.length <= 1) return;
    artboards.forEach(function (ab, i) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ab-tab' + (i === currentAB ? ' active' : '');
      btn.title = '切换到' + ab.name;
      if (ab.thumb) {
        var img = document.createElement('img');
        img.src = ab.thumb; img.alt = ab.name;
        btn.appendChild(img);
      }
      var nm = document.createElement('span');
      nm.className = 'ab-name';
      nm.textContent = ab.name;
      var sz = document.createElement('span');
      sz.className = 'ab-size';
      sz.textContent = Math.round(ab.vb.w) + '×' + Math.round(ab.vb.h);
      btn.appendChild(nm); btn.appendChild(sz);
      btn.onclick = function () { switchArtboard(i); };
      list.appendChild(btn);
    });
    var active = list.querySelector('.ab-tab.active');
    if (active) active.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  function renderOverview() {
    var grid = $('#overview-grid');
    grid.innerHTML = '';
    artboards.forEach(function (ab, i) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ov-item' + (i === currentAB ? ' active' : '');
      if (ab.thumb) {
        var img = document.createElement('img');
        img.src = ab.thumb; img.alt = ab.name;
        btn.appendChild(img);
      }
      var nm = document.createElement('span');
      nm.textContent = ab.name;
      var sz = document.createElement('span');
      sz.className = 'ab-size';
      sz.textContent = Math.round(ab.vb.w) + ' × ' + Math.round(ab.vb.h);
      btn.appendChild(nm); btn.appendChild(sz);
      btn.onclick = function () {
        $('#artboard-overview').hidden = true;
        switchArtboard(i);
      };
      grid.appendChild(btn);
    });
  }
  $('#btn-overview').onclick = function () {
    captureCurrent();
    renderOverview();
    $('#artboard-overview').hidden = false;
  };
  $('#btn-overview-close').onclick = function () {
    $('#artboard-overview').hidden = true;
  };
  $('#artboard-overview').addEventListener('click', function (e) {
    if (e.target === this) this.hidden = true;
  });

  /* ---------- 图层解析 ----------
     浏览器转换拿不到 Illustrator 的原图层名，这里按内容分组拆层：
     含文字→文字、含图片→图片、其余→图形，编号区分。
     正式版由服务器转换时可保留原图层结构。 */
  function classifyNode(el) {
    if (el.tagName === 'text' || el.querySelector('text')) return '文字';
    if (el.tagName === 'image' || el.querySelector('image')) return '图片';
    return '图形';
  }
  // 把转换结果拆成图层组并量出整体范围；返回 {vb, html} 或 null（空/读不出）
  function buildArtboardFromSvgText(text, diag) {
    var doc = new DOMParser().parseFromString(text, 'image/svg+xml');
    var src = doc.querySelector('svg');
    if (!src || doc.querySelector('parsererror')) {
      if (diag) { diag.category = 'parse'; diag.message = 'SVG 解析失败'; }
      return null;
    }
    var vbAttr = src.getAttribute('viewBox');
    if (!vbAttr) {
      var w0 = parseFloat(src.getAttribute('width')) || 600;
      var h0 = parseFloat(src.getAttribute('height')) || 900;
      vbAttr = '0 0 ' + w0 + ' ' + h0;
    }
    var parts = vbAttr.split(/[\s,]+/).map(Number);
    var vb = { x: parts[0] || 0, y: parts[1] || 0, w: parts[2] || 600, h: parts[3] || 900 };
    if (!isFinite(vb.x) || !isFinite(vb.y) ||
        !isFinite(vb.w) || !isFinite(vb.h) || vb.w <= 0 || vb.h <= 0) {
      if (diag) { diag.category = 'range'; diag.message = '画板尺寸异常'; }
      return null;
    }

    // 临时离屏 SVG：getBBox 需要元素在文档里渲染（visibility:hidden 可以）
    var tmp = document.createElementNS(SVGNS, 'svg');
    tmp.setAttribute('viewBox', vbAttr);
    // 大画板（如 3203×2069pt）离屏量测时缩小显示尺寸即可，
    // getBBox 仍返回 viewBox 用户单位，避免浏览器做超大布局。
    var tmpScale = Math.min(1, 1024 / vb.w, 1024 / vb.h);
    tmp.setAttribute('width', Math.max(1, vb.w * tmpScale));
    tmp.setAttribute('height', Math.max(1, vb.h * tmpScale));
    tmp.style.cssText = 'position:absolute;left:-99999px;top:0;visibility:hidden';
    document.body.appendChild(tmp);
    try {
      var defsNodes = [], roots = [];
      Array.prototype.slice.call(src.childNodes).forEach(function (child) {
        var c = cloneSvgNode(child);
        if (!c || c.nodeType !== 1) return;
        if (c.tagName === 'defs') defsNodes.push(c); else roots.push(c);
      });
      if (!roots.length) {
        if (diag) { diag.category = 'empty'; diag.message = '转换结果为空'; }
        return null;
      }
      // 已锁定的参考图层等现成结构不拆
      var keepAsIs = roots.length === 1 && roots[0].dataset &&
        (roots[0].dataset.locked === '1' || roots[0].dataset.name === '参考图层');

      var layers = [];
      if (keepAsIs) {
        layers = roots;
      } else {
        // 逐层剥掉单子组外壳（如 PDF.js 的翻转组），累计变换矩阵；
        // 带裁剪/透明度/滤镜的外壳不剥，避免渲染走样，整组作一层
        var acc = new DOMMatrix();
        var guard = 0;
        while (roots.length === 1 && roots[0].tagName === 'g' &&
               !(roots[0].dataset && (roots[0].dataset.name || roots[0].dataset.locked)) &&
               !roots[0].hasAttribute('clip-path') &&
               !roots[0].hasAttribute('mask') &&
               !roots[0].hasAttribute('filter') &&
               !roots[0].hasAttribute('opacity') &&
               guard++ < 12) {
          acc = acc.multiply(localMatrix(roots[0]));
          var next = [];
          Array.prototype.slice.call(roots[0].childNodes).forEach(function (child) {
            if (child.nodeType !== 1) return;
            if (child.tagName === 'defs') defsNodes.push(child);
            else next.push(child);
          });
          if (!next.length) break;
          roots = next;
        }
        var isIdentity = acc.a === 1 && acc.b === 0 && acc.c === 0 &&
          acc.d === 1 && acc.e === 0 && acc.f === 0;
        // 元素太多时先合并相邻同类，还多就分段合并，图层面板才用得动
        var groups = roots.map(function (el) { return [el]; });
        if (groups.length > 200) {
          var merged = [];
          roots.forEach(function (el) {
            var last = merged[merged.length - 1];
            if (last && classifyNode(last[0]) === classifyNode(el)) last.push(el);
            else merged.push([el]);
          });
          groups = merged;
        }
        if (groups.length > 200) {
          var chunk = Math.ceil(groups.length / 200), chunked = [];
          for (var gi = 0; gi < groups.length; gi += chunk) {
            var flat = [];
            groups.slice(gi, gi + chunk).forEach(function (g) {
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
          var name = (els.length === 1 && els[0].dataset && els[0].dataset.name) ||
            (type + counters[type]);
          if (els.length === 1 && els[0].tagName === 'g' && isIdentity) {
            els[0].dataset.name = name;
            return els[0];
          }
          var g = document.createElementNS(SVGNS, 'g');
          g.dataset.name = name;
          if (!isIdentity) setLocalMatrix(g, acc);
          els.forEach(function (el) { g.appendChild(el); });
          return g;
        });
      }

      var frag = document.createDocumentFragment();
      defsNodes.forEach(function (d) { frag.appendChild(d); });
      layers.forEach(function (l) { frag.appendChild(l); });
      tmp.appendChild(frag);

      // 整体范围（图层自身变换要算进去，getBBox 不含自身 transform）
      var union = null;
      layers.forEach(function (l) {
        try {
          var b = l.getBBox(), m = localMatrix(l);
          if (!(b.width > 0) && !(b.height > 0)) return;
          [[b.x, b.y], [b.x + b.width, b.y],
           [b.x + b.width, b.y + b.height], [b.x, b.y + b.height]
          ].forEach(function (p) {
            var pt = new DOMPoint(p[0], p[1]).matrixTransform(m);
            if (!union) union = { x1: pt.x, y1: pt.y, x2: pt.x, y2: pt.y };
            union.x1 = Math.min(union.x1, pt.x);
            union.y1 = Math.min(union.y1, pt.y);
            union.x2 = Math.max(union.x2, pt.x);
            union.y2 = Math.max(union.y2, pt.y);
          });
        } catch (e) { /* 量不出的层跳过 */ }
      });
      if (!union || !isFinite(union.x1) || !isFinite(union.y1) ||
          !isFinite(union.x2) || !isFinite(union.y2) ||
          !(union.x2 > union.x1) || !(union.y2 > union.y1)) {
        if (diag) { diag.category = 'empty'; diag.message = '转换结果为空'; }
        console.warn('[editor] 转换结果为空或范围异常');
        return null;
      }
      // 内容几乎全落在画板外（坐标系对不上）时缩放平移回画板内，
      // 而不是直接退回参考图；正常出血（部分在外）保持原样不动
      var bw = union.x2 - union.x1, bh = union.y2 - union.y1;
      var ix = Math.max(0, Math.min(union.x2, vb.x + vb.w) - Math.max(union.x1, vb.x));
      var iy = Math.max(0, Math.min(union.y2, vb.y + vb.h) - Math.max(union.y1, vb.y));
      if ((ix * iy) / (bw * bh) < 0.1) {
        console.warn('[editor] 转换内容落在画板外，已归一化回画板内', union, vb);
        var s = Math.min(vb.w / bw, vb.h / bh);
        if (!isFinite(s) || s <= 0) {
          if (diag) { diag.category = 'range'; diag.message = '内容范围异常'; }
          return null;
        }
        var norm = new DOMMatrix()
          .translate(vb.x + vb.w / 2, vb.y + vb.h / 2).scale(s)
          .translate(-(union.x1 + bw / 2), -(union.y1 + bh / 2));
        layers.forEach(function (l) {
          setLocalMatrix(l, norm.multiply(localMatrix(l)));
        });
      }
      return { vb: vb, html: tmp.innerHTML, layerCount: layers.length };
    } finally {
      tmp.remove();
    }
  }

  var PDF_WORKER = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
  // 画板标签缩略图统一由 refreshThumb 在载入后空闲时生成，不堵转换链
  // 转换失败原因分类（给用户看的中文短句 + 控制台诊断共用）
  function conversionReason(err, diag) {
    var msg = (err && err.message) || (diag && diag.message) || String(err || '');
    var category = (diag && diag.category) || '';
    var label;
    if ((err && err._category) === 'timeout' || category === 'timeout') label = '转换超时';
    else if ((err && err._category) === 'too-complex' || category === 'too-complex') label = '内容太复杂';
    else if ((err && err._category) === 'huge-image' || category === 'huge-image') label = '图片太大';
    else if (/font|字体/i.test(msg)) label = '字体嵌入问题';
    else if (category === 'empty' || /转换结果为空/.test(msg)) label = '内容为空';
    else if (category === 'parse') label = 'SVG 解析失败';
    else if (category === 'range') label = '内容范围异常';
    else if (/SVGGraphics 不可用/.test(msg)) label = '转换组件不可用';
    else label = '转换报错';
    return {
      category: category || (err && err._category) || label,
      label: label,
      message: msg.slice(0, 80)
    };
  }
  function reasonText(reason) {
    if (!reason) return '未知原因';
    return reason.message && reason.message !== reason.label &&
      reason.label !== '内容为空'
      ? reason.label + '：' + reason.message
      : reason.label;
  }
  // 工具栏下方诊断条：每个画板是矢量还是参考图、失败原因，
  // 方便 Allen 直接截图反馈（toast 一闪而过看不清）
  function conversionParts(list) {
    return list.map(function (ab) {
      var c = ab.conversion || {};
      if (ab.kind === 'raster') {
        return ab.name + ' 参考图（' + reasonText(c.reason) + '）';
      }
      if (c.viaPrivate) {
        return ab.name + ' 私有数据解析：矢量（' +
          (c.layerCount || '?') + '层）';
      }
      var via = c.attemptLabel && c.attempt > 1
        ? '，' + c.attemptLabel : '';
      return ab.name + ' 矢量（' + (c.layerCount || '?') + '层' + via + '）';
    });
  }
  function showConversionNotice(list, label, overrideText) {
    var bar = $('#conversion-notice'), text = $('#conversion-notice-text');
    if (!bar || !text) return;
    text.textContent = overrideText ||
      ('转换诊断「' + label + '」：' + conversionParts(list).join('；'));
    bar.hidden = false;
  }
  function hideConversionNotice() {
    var bar = $('#conversion-notice');
    if (bar) bar.hidden = true;
  }
  var noticeClose = $('#conversion-notice-close');
  if (noticeClose) noticeClose.onclick = hideConversionNotice;

  /* 打开源文件防卡死：每一级都有超时，绝不无限转圈。
     单画板矢量转换 30 秒封顶（三轮尝试共享这个预算），超时/太复杂
     直接退参考图（20 秒封顶），再失败给空白画板+诊断原因；
     整个打开流程 120 秒看门狗兜底，超时作废本次打开并复位按钮。
     window.__EDITOR_TIMEOUTS 可覆盖各档（测试用）。 */
  var OPEN_TIMEOUTS = {
    getDocumentMs: 30000, perArtboardMs: 30000, rasterMs: 20000,
    thumbMs: 10000, privateParseMs: 90000, watchdogMs: 120000,
    maxOperators: 150000, hugeImagePixels: 16000000
  };
  function timeoutCfg() {
    var o = window.__EDITOR_TIMEOUTS || {}, out = {}, k;
    for (k in OPEN_TIMEOUTS) out[k] = o[k] != null ? o[k] : OPEN_TIMEOUTS[k];
    return out;
  }
  function withTimeout(promise, ms, stageLabel) {
    var timer = null;
    var timeout = new Promise(function (_, reject) {
      timer = setTimeout(function () {
        var err = new Error(stageLabel + '超时（' +
          Math.round(ms / 1000) + ' 秒）');
        err._category = 'timeout';
        reject(err);
      }, ms);
    });
    return Promise.race([Promise.resolve(promise), timeout])
      .then(function (v) { clearTimeout(timer); return v; },
            function (e) { clearTimeout(timer); throw e; });
  }
  // 打开序号：看门狗超时或用户又打开新文件后，旧流程的迟到结果一律作废，
  // 不许覆盖画布/按钮/提示
  var openSeq = 0;
  var lastProgressAt = 0, lastProgressText = '';
  function setOpenProgress(token, text) {
    if (token !== openSeq || text === lastProgressText) return;
    // 解析进度回调很密（每 256KB 一次），按钮文字最多 10 次/秒，
    // 免得主线程忙着改 DOM 没空解析；阶段切换（非百分比）立即显示
    var now = Date.now();
    if (/%$/.test(text) && now - lastProgressAt < 100) return;
    lastProgressAt = now;
    lastProgressText = text;
    $('#btn-upload-source').textContent = text;
  }

  // 转换单个画板/页：矢量多轮尝试，全部失败才退回参考图层（只影响这一板）
  // 尝试顺序：1 字体嵌入 → 2 不嵌入字体 → 3 重跑并抢救已生成的部分内容。
  // 真实 AI 文件常见坑：embedFonts=true 但没开 fontExtraProperties 时，
  // PDF.js 遇到嵌入字体直接抛错，整板退回参考图（已在 getDocument 打开）。
  function blankArtboard(pageNum, vb, reason) {
    return {
      name: '画板' + pageNum, vb: vb, kind: 'raster', thumb: null,
      conversion: { kind: 'raster', reason: reason },
      html: '<g data-name="参考图层" data-locked="1">' +
        '<rect x="' + vb.x + '" y="' + vb.y + '" width="' + vb.w +
        '" height="' + vb.h + '" fill="#ffffff"/></g>'
    };
  }

  // 预检操作符列表里的图片绘制：超大嵌入图（产品图常 6000px+）
  // 会让 SVGGraphics 在转 data URL 时卡死，先拦下走回退链
  function inspectImageOps(opList, maxPixels) {
    var OPS = (window.pdfjsLib && pdfjsLib.OPS) || {};
    var imageOps = {};
    ['paintImageMaskXObject', 'paintImageMaskXObjectGroup',
     'paintImageXObject', 'paintInlineImageXObject',
     'paintInlineImageXObjectGroup', 'paintImageXObjectRepeat',
     'paintImageMaskXObjectRepeat'].forEach(function (k) {
      if (OPS[k] != null) imageOps[OPS[k]] = true;
    });
    var fn = opList.fnArray || [], args = opList.argsArray || [];
    for (var i = 0; i < fn.length; i++) {
      if (!imageOps[fn[i]]) continue;
      var a = args[i] || [], w = 0, h = 0;
      if (a[0] && typeof a[0] === 'object' &&
          a[0].width && a[0].height) { w = a[0].width; h = a[0].height; }
      else if (typeof a[1] === 'number' && typeof a[2] === 'number') {
        w = a[1]; h = a[2];
      }
      if (w * h > maxPixels) return { w: w, h: h, pixels: w * h };
    }
    return null;
  }
  // 文件级预检：扫 PDF 图片 XObject 字典的 /Width /Height。
  // 含超大图且有 AI 私有数据时，整文件直接走私有数据解析，
  // 连 getOperatorList 解码大图的那几十秒都不烧。
  function inspectHugeImages(buf, maxPixels) {
    var bytes = new Uint8Array(buf);
    var marker = [47, 73, 109, 97, 103, 101]; // '/Image'
    var best = null;
    for (var i = 0; i + marker.length <= bytes.length; i++) {
      if (bytes[i] !== 47) continue;
      var ok = true;
      for (var k = 1; k < marker.length; k++) {
        if (bytes[i + k] !== marker[k]) { ok = false; break; }
      }
      if (!ok) continue;
      var from = Math.max(0, i - 512);
      var to = Math.min(bytes.length, i + 512);
      var seg = '';
      for (var j = from; j < to; j++) seg += String.fromCharCode(bytes[j]);
      if (!/\/Subtype\s*\/Image/.test(seg)) continue;
      var wm = /\/Width\s+(\d+)/.exec(seg);
      var hm = /\/Height\s+(\d+)/.exec(seg);
      if (!wm || !hm) continue;
      var w = +wm[1], h = +hm[1];
      if (w * h > maxPixels && (!best || w * h > best.pixels)) {
        best = { w: w, h: h, pixels: w * h };
      }
      i += marker.length;
    }
    return best;
  }
  // 参考图空白守卫：画布全白说明渲染没出内容（大图超时/解码失败），
  // 不能把白板当参考图交付
  function canvasIsBlank(canvas) {
    try {
      var ctx = canvas.getContext('2d');
      var data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      var step = Math.max(4, Math.floor(data.length / 200000) * 4);
      for (var i = 0; i < data.length; i += step) {
        if (data[i] < 248 || data[i + 1] < 248 || data[i + 2] < 248) {
          return false;
        }
      }
      return true;
    } catch (e) { return false; }
  }
  /* 回退链最后一档：私有数据解析也补不回来时，才渲参考图。
     渲染封顶最长边 4096/16MP，20 秒封顶；渲出全白判失败，
     诊断写明，不交付空白白板冒充参考图。 */
  function renderReferenceBoards(pdf, list, token) {
    var cfg = timeoutCfg();
    var chain = Promise.resolve();
    list.forEach(function (ab) {
      if (ab.kind !== 'raster' || !ab.conversion ||
          !ab.conversion.needsFallback) return;
      chain = chain.then(function () {
        if (token !== openSeq) return;
        var pageNum = ab.conversion.pageNum;
        setOpenProgress(token, '⏳ 渲染参考图…（画板' + pageNum + '）');
        return withTimeout(pdf.getPage(pageNum), 15000,
          '读取画板' + pageNum).then(function (page) {
          var vb = ab.vb;
          var scale = Math.min(3, 4096 / vb.w, 4096 / vb.h,
            Math.sqrt(16777216 / Math.max(1, vb.w * vb.h)));
          var vp = page.getViewport({ scale: scale });
          var canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.ceil(vp.width));
          canvas.height = Math.max(1, Math.ceil(vp.height));
          var ctx = canvas.getContext('2d');
          ctx.fillStyle = '#fff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          var task = page.render({ canvasContext: ctx, viewport: vp });
          return withTimeout(task.promise, cfg.rasterMs,
            '画板' + pageNum + '参考图渲染').then(function () {
            if (canvasIsBlank(canvas) &&
                ab.conversion.reason &&
                ab.conversion.reason.category !== 'empty') {
              console.warn('[editor] 画板' + pageNum +
                ' 参考图渲染为空白，判失败');
              ab.conversion.reason = {
                category: ab.conversion.reason.category,
                label: ab.conversion.reason.label,
                message: (ab.conversion.reason.message || '') +
                  '；参考图渲染为空白'
              };
              return;
            }
            ab.html = '<g data-name="参考图层" data-locked="1">' +
              '<image href="' + canvas.toDataURL('image/png') +
              '" x="0" y="0" width="' + vb.w + '" height="' + vb.h +
              '"/></g>';
            var ts = Math.min(1, 200 / canvas.width, 200 / canvas.height);
            var tc = document.createElement('canvas');
            tc.width = Math.max(1, Math.round(canvas.width * ts));
            tc.height = Math.max(1, Math.round(canvas.height * ts));
            tc.getContext('2d').drawImage(canvas, 0, 0, tc.width, tc.height);
            ab.thumb = tc.toDataURL('image/jpeg', 0.85);
          }).catch(function (err) {
            try { task.cancel(); } catch (e) { /* 已结束 */ }
            console.warn('[editor] 画板' + pageNum +
              ' 参考图渲染失败：', err && err.message);
            ab.conversion.reason = {
              category: ab.conversion.reason.category,
              label: ab.conversion.reason.label,
              message: (ab.conversion.reason.message || '') +
                '；参考图渲染失败'
            };
          });
        }).catch(function (err) {
          console.warn('[editor] 画板' + pageNum +
            ' 参考图读取失败：', err && err.message);
        }).then(function () { delete ab.conversion.needsFallback; });
      });
    });
    return chain;
  }
  function convertPage(pdf, pageNum, token) {
    var cfg = timeoutCfg();
    var deadline = Date.now() + cfg.perArtboardMs;
    return withTimeout(pdf.getPage(pageNum),
      Math.min(15000, cfg.perArtboardMs), '读取画板' + pageNum)
    .then(function (page) {
      // scale 1 = pt 单位；大画板也只用坐标数值，不做大像素渲染
      var viewport = page.getViewport({ scale: 1 });
      var vb = { x: 0, y: 0, w: Math.round(viewport.width), h: Math.round(viewport.height) };
      function rasterFallback(reason) {
        // 不立刻渲参考图：先给占位，整文件走私有数据解析补回这一板；
        // 解析器不可用/失败时才由 renderReferenceBoards 渲参考图。
        // 之前直接渲参考图，大图画板渲出来是空白白板还没法编辑。
        console.warn('[editor] 画板' + pageNum +
          ' 矢量转换未成功，待私有数据解析/参考图回退：', reasonText(reason));
        var ab = blankArtboard(pageNum, vb, reason);
        ab.conversion.needsFallback = true;
        ab.conversion.pageNum = pageNum;
        return Promise.resolve(ab);
      }
      function builtToArtboard(built, attempt, attemptLabel, partial) {
        return {
          name: '画板' + pageNum, vb: built.vb, html: built.html,
          kind: 'vector', thumb: null,
          conversion: {
            kind: 'vector', attempt: attempt,
            attemptLabel: attemptLabel, partial: !!partial,
            layerCount: built.layerCount
          }
        };
      }
      function runAttempt(attempt, attemptLabel, embedFonts, salvage) {
        var diag = {};
        var gfx = null;
        function tryBuild(svgEl, partial) {
          if (!svgEl) return null;
          var built = buildArtboardFromSvgText(
            new XMLSerializer().serializeToString(svgEl), diag);
          return built
            ? builtToArtboard(built, attempt, attemptLabel, partial)
            : null;
        }
        var run = !pdfjsLib.SVGGraphics
          ? Promise.reject(new Error('SVGGraphics 不可用'))
          : page.getOperatorList().then(function (opList) {
              var opCount = (opList.fnArray && opList.fnArray.length) || 0;
              if (opCount > cfg.maxOperators) {
                // 操作符海量时 SVGGraphics 会长时间占满主线程，
                // 直接放弃矢量转换走参考图，不让页面假死
                var big = new Error('画板' + pageNum + '有 ' + opCount +
                  ' 个绘制操作，超出矢量转换上限 ' + cfg.maxOperators);
                big._category = 'too-complex';
                throw big;
              }
              var huge = inspectImageOps(opList, cfg.hugeImagePixels);
              if (huge) {
                // 含超大嵌入图：SVGGraphics 要把整图转 data URL，
                // 注定卡死/超时，不烧 30 秒，直接走回退链
                // （私有数据解析降采样嵌入图，或参考图渲染）
                var herr = new Error('画板' + pageNum + '含 ' +
                  huge.w + '×' + huge.h + ' 大图，PDF 转换太慢');
                herr._category = 'huge-image';
                throw herr;
              }
              // 第三个参数 forceDataSchema：图片/字体用 data URL，
              // 不用 blob: 地址，序列化保存后仍有效
              gfx = new pdfjsLib.SVGGraphics(page.commonObjs, page.objs, true);
              try { gfx.embedFonts = embedFonts; } catch (e) { /* 旧版本无此选项 */ }
              return gfx.getSVG(opList, viewport);
            }).then(function (svgEl) {
              var ab = tryBuild(svgEl, false);
              if (!ab) {
                var err = new Error(diag.message || '转换结果为空');
                err._diag = diag;
                throw err;
              }
              return ab;
            });
        var remaining = deadline - Date.now();
        if (remaining <= 0) {
          var late = new Error('画板' + pageNum + '转换超时（' +
            Math.round(cfg.perArtboardMs / 1000) + ' 秒）');
          late._category = 'timeout';
          return Promise.reject(late);
        }
        return withTimeout(run, remaining, '画板' + pageNum + '转换')
        .then(function (ab) {
          console.info('[editor] 画板' + pageNum + ' 转换尝试' + attempt +
            '（' + attemptLabel + '）：成功，' +
            ab.conversion.layerCount + ' 层');
          return ab;
        }).catch(function (err) {
          var reason = conversionReason(err, err && err._diag || diag);
          console.warn('[editor] 画板' + pageNum + ' 转换尝试' + attempt +
            '（' + attemptLabel + '）：失败，' + reasonText(reason));
          if (salvage && gfx && err._category !== 'timeout') {
            // getSVG 中途抛错时，已生成的节点还在 gfx 的根节点上，
            // 抢救部分内容也比整板退回参考图强
            var root = (gfx.defs && gfx.defs.parentNode) ||
              (gfx.svg && gfx.svg.parentNode) || gfx.svgElement || null;
            var partialDiag = {};
            diag = partialDiag;
            var ab = null;
            try { ab = tryBuild(root, true); } catch (e2) { /* 抢救失败走回退 */ }
            if (ab) {
              console.info('[editor] 画板' + pageNum +
                ' 转换尝试' + attempt + '（' + attemptLabel +
                '）：抢救到部分内容，' + ab.conversion.layerCount + ' 层');
              return ab;
            }
          }
          err = err instanceof Error ? err : new Error(String(err));
          err._reason = reason;
          throw err;
        });
      }
      var attempts = [
        { label: '字体嵌入', embedFonts: true, salvage: false },
        { label: '不嵌入字体', embedFonts: false, salvage: false },
        { label: '部分内容抢救', embedFonts: false, salvage: true }
      ];
      function tryAttempts(i, lastErr) {
        if (i >= attempts.length) {
          return rasterFallback(
            (lastErr && lastErr._reason) || conversionReason(lastErr));
        }
        var a = attempts[i];
        return runAttempt(i + 1, a.label, a.embedFonts, a.salvage)
          .catch(function (err) {
            // 超时/太复杂再重试只会再卡一轮，直接退参考图
            if (err && (err._category === 'timeout' ||
                err._category === 'too-complex' ||
                err._category === 'huge-image')) {
              return rasterFallback(
                err._reason || conversionReason(err));
            }
            return tryAttempts(i + 1, err);
          });
      }
      // 缩略图不在转换链上等：载入后空闲时 refreshThumb 补
      return tryAttempts(0, null);
    }).catch(function (err) {
      console.warn('[editor] 画板' + pageNum + ' 读取失败，给空白画板：',
        err && err.message);
      return blankArtboard(pageNum, { x: 0, y: 0, w: 800, h: 600 },
        conversionReason(err));
    });
  }

  var NO_PDF_COMPAT_MSG = '这个 .ai 保存时没有勾选『创建 PDF 兼容文件』，' +
    '私有数据解析也没成功，图层打不开。请在 Illustrator 里另存为时勾选' +
    '『创建 PDF 兼容文件』再重新上传，或把文件发来定位。';
  // 在文件字节里找 ASCII 标记（不把整份大文件转成字符串）
  function bytesContain(bytes, marker) {
    var m = [];
    for (var i = 0; i < marker.length; i++) m.push(marker.charCodeAt(i));
    outer:
    for (var j = 0; j <= bytes.length - m.length; j++) {
      for (var k = 0; k < m.length; k++) {
        if (bytes[j + k] !== m[k]) continue outer;
      }
      return j;
    }
    return -1;
  }
  // 无 PDF 兼容的 AI：PDF 层只是空白占位页（如单页 A4、ArtBox 3×3），
  // 真图稿只在 AIPrivateData 私有数据里，任何 PDF 转换都解析不出图层。
  // 判定要多信号叠加，避免误伤真空白的兼容文件：
  // AIPrivateData + 全部画板转换为空 +（ArtBox 极小 / 无字体与图片标记 /
  // 单页 A4 占位尺寸）三者至少其一。
  function inspectAiCompat(file, buf) {
    var ext = (file.name.split('.').pop() || '').toLowerCase();
    if (ext !== 'ai') return null;
    var bytes = new Uint8Array(buf);
    if (bytesContain(bytes, 'AIPrivateData') < 0) return null;
    var tinyArtBox = false;
    var at = bytesContain(bytes, '/ArtBox');
    if (at >= 0) {
      var seg = '';
      for (var i = at; i < Math.min(bytes.length, at + 64); i++) {
        seg += String.fromCharCode(bytes[i]);
      }
      var mm = seg.match(/\/ArtBox\s*\[\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\]/);
      if (mm) {
        tinyArtBox = (parseFloat(mm[3]) - parseFloat(mm[1]) <= 10) &&
          (parseFloat(mm[4]) - parseFloat(mm[2]) <= 10);
      }
    }
    return {
      hasPrivateData: true,
      tinyArtBox: tinyArtBox,
      hasFontMarker: bytesContain(bytes, '/Font') >= 0,
      hasXObjectMarker: bytesContain(bytes, '/XObject') >= 0
    };
  }
  function isNoPdfCompatAi(info, list, total) {
    if (!info || !info.hasPrivateData || !list.length) return false;
    var allEmpty = list.every(function (a) {
      return a.kind === 'raster' && a.conversion && a.conversion.reason &&
        a.conversion.reason.category === 'empty';
    });
    if (!allEmpty) return false;
    var a4Placeholder = total === 1 && list.length === 1 &&
      Math.abs(list[0].vb.w - 595) <= 3 && Math.abs(list[0].vb.h - 842) <= 3;
    return info.tinyArtBox || a4Placeholder ||
      (!info.hasFontMarker && !info.hasXObjectMarker);
  }

  /* 私有数据解析：没勾 PDF 兼容的 .ai，PDF 层是空白占位页，
     用自研解析器（js/ai-parser.js）直接解析 Illustrator 私有数据，
     图层/画板/路径/文字/嵌入图全部可编辑；链接图生成占位框待重新链接。
     PDF 转换全部退回参考图时也走这条路。成功返回 true。 */
  function parsePrivateData(file, label, token) {
    if (!window.AiPrivateParser) return Promise.resolve(null);
    var cfg = timeoutCfg();
    return withTimeout(file.arrayBuffer(), 30000, '读取文件')
    .then(function (buf) {
      if (!AiPrivateParser.hasPrivateData(buf)) return null;
      setOpenProgress(token, '⏳ 解析私有数据… 0%');
      return withTimeout(AiPrivateParser.parse(buf, {
        onProgress: function (frac) {
          setOpenProgress(token, '⏳ 解析私有数据… ' +
            Math.round(frac * 100) + '%');
        }
      }), cfg.privateParseMs, '私有数据解析');
    }).then(function (result) {
      if (!result || !result.artboards || !result.artboards.length) {
        return null;
      }
      return result;
    }).catch(function (err) {
      console.warn('[editor] 私有数据解析失败：', err);
      return null;
    });
  }
  function loadPrivateResult(result, label) {
    loadArtboards(result.artboards);
    showConversionNotice(result.artboards, label);
    var placed = (result.report.placed || []).filter(function (p) {
      return p.kind === 'placed-file';
    });
    var msg = '已打开源文件「' + label + '」（私有数据解析';
    if (result.artboards.length > 1) {
      msg += '，共 ' + result.artboards.length +
        ' 个画板，点上方标签切换编辑';
    }
    msg += '）';
    if (placed.length) {
      msg += '；' + placed.length +
        ' 张链接图未嵌入文件，点品红色占位框重新链接';
    }
    toast(msg);
  }
  function tryPrivateParse(file, label, token) {
    return parsePrivateData(file, label, token).then(function (result) {
      if (!result) return false;
      if (token !== openSeq) return true; // 已被看门狗/新文件作废，不覆盖画布
      loadPrivateResult(result, label);
      return true;
    });
  }

  // AI 是 PDF 兼容格式：把全部画板/页逐个转成 SVG 载入编辑，
  // 上方标签条切换（测试版做法，正式版由服务器转换）
  function openPdfSource(file, displayName, token) {
    var label = displayName || file.name;
    if (!window.pdfjsLib) {
      return Promise.reject(new Error('PDF 转换组件没加载出来，请检查网络后重试'));
    }
    pdfjsLib.GlobalWorkerOptions.workerSrc = PDF_WORKER;
    var compatInfo = null;
    var cfg = timeoutCfg();
    setOpenProgress(token, '⏳ 读取文件…');
    return withTimeout(file.arrayBuffer(), 30000, '读取文件')
    .then(function (buf) {
      compatInfo = inspectAiCompat(file, buf);
      // 带超大嵌入图且有私有数据：PDF 转换注定在那一板卡死超时
      // （Allen 花车.ai 画板1 就是这样，还渲出空白参考图），
      // 整文件直接走私有数据解析（嵌入图降采样、图层可编辑）；
      // 解析失败再落回正常 PDF 流程
      var huge = compatInfo && compatInfo.hasPrivateData
        ? inspectHugeImages(buf, cfg.hugeImagePixels) : null;
      if (huge) {
        console.warn('[editor] 检出超大嵌入图 ' + huge.w + '×' + huge.h +
          '，跳过 PDF 转换直接私有数据解析');
        return parsePrivateData(file, label, token).then(function (result) {
          if (result) {
            if (token === openSeq) loadPrivateResult(result, label);
            return null; // 已打开，跳过 PDF 链
          }
          return openPdfDocument(buf);
        });
      }
      return openPdfDocument(buf);
    }).then(function (pdf) {
      if (!pdf) return; // 私有数据解析已打开
      return convertPdfPages(pdf);
    }).catch(function (err) {
      if (token !== openSeq) return;
      console.warn('[editor] PDF 转换打开失败，试私有数据解析：', err);
      return tryPrivateParse(file, label, token).then(function (ok) {
        if (!ok) {
          throw new Error('这个源文件读不出来（PDF 转换和私有数据解析都没成功），' +
            '可把文件发来定位');
        }
      });
    });
    function openPdfDocument(buf) {
      // fontExtraProperties 必须开：否则 SVGGraphics 嵌入字体时
      // 拿不到字体数据直接抛错，真实文件整板退回参考图层
      // isOffscreenCanvasSupported/isImageDecoderSupported 必须关：
      // 否则嵌入图片以 ImageBitmap 形式返回（data 为空），SVGGraphics
      // 处理不了直接抛错，带产品图的画板整板退回参考图层
      // disableFontFace：不走 FontFace API 加载字体，避免字体加载
      // 停滞拖住 getOperatorList；SVGGraphics 嵌入字体用的是
      // fontExtraProperties 给的字体数据，不受影响
      return withTimeout(pdfjsLib.getDocument({
        data: buf, fontExtraProperties: true, disableFontFace: true,
        isOffscreenCanvasSupported: false,
        isImageDecoderSupported: false
      }).promise, cfg.getDocumentMs, '打开文件');
    }
    function convertPdfPages(pdf) {
      var total = pdf.numPages;
      var count = Math.min(total, 100);
      var list = [];
      var chain = Promise.resolve();
      for (var i = 1; i <= count; i++) {
        (function (pageNum) {
          chain = chain.then(function () {
            if (token !== openSeq) return; // 已作废，不再耗 CPU 转换
            setOpenProgress(token,
              '⏳ 转换画板 ' + pageNum + '/' + count + '…');
            return convertPage(pdf, pageNum, token).then(function (ab) {
              list.push(ab);
            });
          });
        })(i);
      }
      return chain.then(function () {
        if (token !== openSeq) return;
        var noCompat = isNoPdfCompatAi(compatInfo, list, total);
        var rasterBoards = list.filter(function (a) {
          return a.kind === 'raster';
        });
        function finishList() {
          loadArtboards(list);   // 缩略图由 loadArtboards 空闲时补
          showConversionNotice(list, label);
          var msg;
          if (count > 1) {
            msg = '已打开源文件「' + label + '」，共 ' + count +
              ' 个画板，点上方标签切换编辑';
          } else {
            msg = '已打开源文件「' + label + '」，可直接编辑';
          }
          if (total > count) {
            msg += '（文件共 ' + total + ' 个画板，测试版先打开前 ' +
              count + ' 个）';
          }
          var stillRaster = list.filter(function (a) {
            return a.kind === 'raster';
          });
          if (stillRaster.length) {
            msg += '；' + stillRaster.map(function (a) {
              return a.name + '转换失败（' +
                reasonText(a.conversion && a.conversion.reason) +
                '），已退回参考图层';
            }).join('；');
          }
          toast(msg);
        }
        if (!rasterBoards.length) { finishList(); return; }
        // 任一画板 PDF 转换超时/失败/图片太大：先整文件私有数据解析
        // 补回（嵌入图降采样、图层可编辑），解析不行才渲参考图。
        // 之前只有全部失败才解析，单板大图就只剩空白参考图。
        if (noCompat) {
          console.warn('[editor] 检出无 PDF 兼容的 AI 文件，转私有数据解析：',
            compatInfo);
        } else {
          console.warn('[editor] ' + rasterBoards.map(function (a) {
            return a.name;
          }).join('、') + ' PDF 转换未成功，转私有数据解析补回');
        }
        return parsePrivateData(file, label, token).then(function (result) {
          if (token !== openSeq) return;
          if (result) {
            if (!noCompat && result.artboards.length === list.length &&
                rasterBoards.length < list.length) {
              // 画板数对得上：只替换失败的板，PDF 转好的板保留
              list = list.map(function (ab, i) {
                if (ab.kind !== 'raster') return ab;
                var pb = result.artboards[i];
                pb.name = ab.name;
                return pb;
              });
              finishList();
              return;
            }
            loadPrivateResult(result, label);
            return;
          }
          // 解析器不可用/失败：最后才渲参考图（含空白守卫）
          return renderReferenceBoards(pdf, list, token).then(function () {
            if (token !== openSeq) return;
            if (noCompat) {
              list.forEach(function (a) {
                if (a.conversion) {
                  a.conversion.reason = {
                    category: 'no-pdf-compat',
                    label: '未创建 PDF 兼容文件',
                    message: 'PDF 层为空白占位页'
                  };
                }
              });
              loadArtboards(list);
              showConversionNotice(list, label, NO_PDF_COMPAT_MSG);
              toast(NO_PDF_COMPAT_MSG);
              return;
            }
            finishList();
          });
        });
      });
    }
  }


  /* ---------- 转换结果缓存（IndexedDB） ----------
     转换/解析是打开广告最慢的一步（真实文件数秒、主线程全占），
     而同一文件反复打开很常见（广告库点开、改完再开）。
     第一次转换完把画板 SVG 存本机，之后同文件直接读缓存，
     跳过 PDF 转换/私有数据解析。键 = 文件名+大小+修改时间+
     头/中/尾采样哈希（防同名同大小不同内容）；缓存版本随
     解析器/编辑器版本走，升级自动失效。最多留 6 个、约 60MB，
     超了按最近最少使用淘汰；存储配额不够就放弃缓存，不报错。 */
  var CACHE_DB = 'nearbear-editor-cache';
  var CACHE_STORE = 'converted';
  var CACHE_VERSION = '20261212j';
  var CACHE_MAX_ENTRIES = 6;
  var CACHE_MAX_CHARS = 60 * 1024 * 1024;
  var cacheDbPromise = null;

  function cacheOpenDb() {
    if (cacheDbPromise) return cacheDbPromise;
    var p = new Promise(function (resolve, reject) {
      if (!window.indexedDB) { reject(new Error('no idb')); return; }
      var req;
      try { req = indexedDB.open(CACHE_DB, 1); }
      catch (e) { reject(e); return; }
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains(CACHE_STORE)) {
          db.createObjectStore(CACHE_STORE, { keyPath: 'key' });
        }
      };
      req.onsuccess = function () {
        var db = req.result;
        db.onclose = function () {
          if (cacheDbPromise === p) cacheDbPromise = null;
        };
        db.onversionchange = function () {
          try { db.close(); } catch (e) { /* 已关忽略 */ }
          if (cacheDbPromise === p) cacheDbPromise = null;
        };
        resolve(db);
      };
      req.onerror = function () { reject(req.error || new Error('idb open')); };
      req.onblocked = function () { reject(new Error('idb blocked')); };
    });
    cacheDbPromise = p;
    p.catch(function () { if (cacheDbPromise === p) cacheDbPromise = null; });
    return p;
  }
  function cacheTx(mode, fn) {
    function attempt() {
      return cacheOpenDb().then(function (db) {
        return new Promise(function (resolve, reject) {
          var tx, req;
          try {
            tx = db.transaction(CACHE_STORE, mode);
            req = fn(tx.objectStore(CACHE_STORE));
          } catch (e) { reject(e); return; }
          tx.oncomplete = function () {
            resolve(req ? req.result : undefined);
          };
          tx.onerror = function () { reject(tx.error || new Error('tx')); };
          tx.onabort = function () { reject(tx.error || new Error('abort')); };
        });
      });
    }
    // 缓存连接可能被浏览器无预警关掉：失败换新连接重试一次
    return attempt().catch(function () {
      cacheDbPromise = null;
      return attempt();
    });
  }
  function cacheKeyFor(file) {
    // 采样哈希只读头/中/尾各 64KB，毫秒级，不拖打开
    var SLICE = 65536;
    var spots = [0,
      Math.max(0, Math.floor(file.size / 2) - SLICE / 2),
      Math.max(0, file.size - SLICE)];
    var hash = 0x811c9dc5;
    var chain = Promise.resolve();
    spots.forEach(function (start) {
      chain = chain.then(function () {
        return file.slice(start, start + SLICE).arrayBuffer()
          .then(function (buf) {
            var bytes = new Uint8Array(buf);
            for (var i = 0; i < bytes.length; i++) {
              hash ^= bytes[i];
              hash = Math.imul(hash, 0x01000193);
            }
          });
      });
    });
    return chain.then(function () {
      return CACHE_VERSION + '|' + file.name + '|' + file.size + '|' +
        (file.lastModified || 0) + '|' + (hash >>> 0).toString(16);
    }).catch(function () {
      return CACHE_VERSION + '|' + file.name + '|' + file.size + '|' +
        (file.lastModified || 0);
    });
  }
  function cacheGetConverted(key) {
    return cacheTx('readonly', function (s) { return s.get(key); })
      .then(function (rec) {
        if (!rec || !rec.artboards || !rec.artboards.length) return null;
        rec.accessedAt = Date.now();   // LRU 记账，写失败无所谓
        cacheTx('readwrite', function (s) { return s.put(rec); })
          .catch(function () { /* 忽略 */ });
        return rec;
      })
      .catch(function () { return null; });
  }
  function cachePutConverted(key, label, boards) {
    var size = 0;
    boards.forEach(function (ab) {
      size += (ab.html ? ab.html.length : 0) +
        (ab.thumb ? ab.thumb.length : 0);
    });
    if (size > CACHE_MAX_CHARS) return;   // 单个就超上限，不缓存
    var rec = {
      key: key, label: label, size: size,
      savedAt: Date.now(), accessedAt: Date.now(),
      artboards: boards
    };
    function putWithEvict(evictHalf) {
      return cacheTx('readonly', function (s) { return s.getAll(); })
        .then(function (all) {
          all = (all || []).filter(function (r) { return r.key !== key; });
          all.sort(function (a, b) {
            return (a.accessedAt || 0) - (b.accessedAt || 0);
          });
          var total = size;
          all.forEach(function (r) { total += r.size || 0; });
          var evict = [];
          while (all.length &&
                 (all.length + 1 > CACHE_MAX_ENTRIES ||
                  total > CACHE_MAX_CHARS ||
                  (evictHalf && evict.length < Math.ceil(all.length / 2)))) {
            var old = all.shift();
            evict.push(old.key);
            total -= old.size || 0;
          }
          var chain = Promise.resolve();
          evict.forEach(function (k) {
            chain = chain.then(function () {
              return cacheTx('readwrite', function (s) {
                return s.delete(k);
              });
            });
          });
          return chain.then(function () {
            return cacheTx('readwrite', function (s) { return s.put(rec); });
          });
        });
    }
    putWithEvict(false).catch(function () {
      // 多半是存储配额不够：淘汰一半旧缓存再试一次，还不行就放弃
      return putWithEvict(true).catch(function () { /* 不缓存了 */ });
    });
  }

  // 打开源文件入口：先查转换缓存，命中直接载入（诊断条注明），
  // 没命中走正常转换并把结果存缓存
  function openSourceFile(file, displayName) {
    var ext = (file.name.split('.').pop() || '').toLowerCase();
    if (ext !== 'ai' && ext !== 'pdf' && ext !== 'svg') {
      return openSourceFileUncached(file, displayName);
    }
    var label = displayName || file.name;
    var btn = $('#btn-upload-source');
    var mySeq = ++openSeq;
    setBusy(btn, true, '⏳ 读取文件…');
    return cacheKeyFor(file).then(function (key) {
      if (openSeq !== mySeq) return null;   // 用户已打开别的文件
      return cacheGetConverted(key).then(function (rec) {
        if (openSeq !== mySeq) return;
        if (!rec) {
          pendingCacheSave = { key: key, label: label };
          return openSourceFileUncached(file, displayName);
        }
        openSeq++;
        hideConversionNotice();
        loadArtboards(rec.artboards);
        showConversionNotice(rec.artboards, label,
          '转换诊断「' + label + '」：已从缓存打开（跳过转换）；' +
          conversionParts(rec.artboards).join('；'));
        toast('已打开源文件「' + label + '」（已从缓存打开）');
      });
    }).catch(function () {
      // 缓存层任何异常都不能挡打开：落回正常转换
      if (openSeq === mySeq) {
        return openSourceFileUncached(file, displayName);
      }
    }).then(function () { setBusy(btn, false); });
  }

  // 打开一个源文件（工具栏上传与广告库卡片进入共用同一条路径）
  function openSourceFileUncached(file, displayName) {
    var ext = (file.name.split('.').pop() || '').toLowerCase();
    var label = displayName || file.name;
    var btn = $('#btn-upload-source');
    if (ext === 'svg') {
      openSeq++;
      hideConversionNotice();
      return file.text().then(function (text) {
        var built = buildArtboardFromSvgText(text);
        if (built) {
          loadArtboards([{ name: '画板1', vb: built.vb, html: built.html, thumb: null }]);
          toast('已打开源文件「' + label + '」');
        } else {
          toast('这个 SVG 源文件读不出来');
        }
      });
    }
    if (ext === 'ai' || ext === 'pdf') {
      var token = ++openSeq;
      setBusy(btn, true, '⏳ 读取文件…');
      var cfg = timeoutCfg();
      // 总看门狗：无论卡在哪一级，120 秒必复位并给出明确提示；
      // 迟到的旧流程结果靠 openSeq 作废，不覆盖画布
      var watchdog = new Promise(function (_, reject) {
        setTimeout(function () {
          var err = new Error('打开「' + label + '」超时（' +
            Math.round(cfg.watchdogMs / 1000) +
            ' 秒），已停止。这个文件可能太复杂，请把文件发来定位。');
          err._watchdog = true;
          reject(err);
        }, cfg.watchdogMs);
      });
      return Promise.race([openPdfSource(file, label, token), watchdog])
        .catch(function (err) {
          if (err && err._watchdog) {
            if (token === openSeq) openSeq++;
            console.warn('[editor] 打开源文件看门狗超时：', label);
            showConversionNotice([], label, '转换诊断「' + label +
              '」：打开超时已停止（文件可能太复杂），请把文件发来定位。');
          }
          toast(err.message);
        }).then(function () { setBusy(btn, false); });
    }
    toast('只支持 .ai / .pdf / .svg 源文件');
    return Promise.resolve();
  }

  $('#btn-upload-source').onclick = function () { $('#file-source').click(); };
  $('#file-source').addEventListener('change', function () {
    var file = this.files[0];
    this.value = '';
    if (file) openSourceFile(file);
  });

  /* 下载示例源文件：samples/ 下的 base64 分片拼回 PDF 兼容版 .ai，
     供「上传源文件」测试（下载后选这个文件上传，应转成可编辑图层）。 */
  function downloadSample(btn, base, outName, okMsg) {
    setBusy(btn, true, '⏳ 正在准备示例…');
    var parts = [];
    function fetchPart(i) {
      var name = 'samples/' + base + '.b64.part' +
        (i < 10 ? '0' + i : i) + '.txt';
      return fetch(name).then(function (res) {
        if (!res.ok) {
          if (i === 0) throw new Error('示例源文件取不到，请确认页面是通过网址打开的');
          return null;
        }
        return res.text().then(function (t) {
          parts.push(t.trim());
          return fetchPart(i + 1);
        });
      });
    }
    fetchPart(0).then(function () {
      var bin = atob(parts.join(''));
      var bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      download(new Blob([bytes], { type: 'application/pdf' }), outName);
      toast(okMsg);
    }).catch(function (err) {
      toast(err.message || '示例源文件下载失败');
    }).then(function () { setBusy(btn, false); });
  }
  $('#btn-download-sample').onclick = function () {
    downloadSample(this, 'sample-ad.ai', '示例广告.ai',
      '已下载「示例广告.ai」，再点「上传源文件」选它测试');
  };
  $('#btn-download-multi').onclick = function () {
    downloadSample(this, 'sample-multi.ai', '示例多画板.ai',
      '已下载「示例多画板.ai」（3 个画板），再点「上传源文件」选它测试');
  };

  /* ---------- 导出 ---------- */
  function download(blob, name) {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 4000);
  }
  function exportSvgText(scale) {
    var clone = artboard.cloneNode(true);
    var ov = clone.querySelector('#__overlay');
    if (ov) ov.remove();
    var vb = viewBox();
    clone.setAttribute('xmlns', SVGNS);
    clone.setAttribute('width', vb.w * (scale || 1));
    clone.setAttribute('height', vb.h * (scale || 1));
    return new XMLSerializer().serializeToString(clone);
  }
  $('#btn-export-svg').onclick = function () {
    download(new Blob([exportSvgText(1)], { type: 'image/svg+xml' }), '广告.svg');
  };
  $('#btn-export-png').onclick = function () {
    var vb = viewBox();
    // 私有解析的整幅画布可达上万单位，按原尺寸导出会超过浏览器画布上限；
    // 限制最长边 4096px、总像素约 1600 万，普通画板仍按 2 倍导出。
    var scale = Math.min(2, 4096 / Math.max(vb.w, vb.h),
      Math.sqrt(16777216 / Math.max(1, vb.w * vb.h)));
    var url = URL.createObjectURL(
      new Blob([exportSvgText(scale)], { type: 'image/svg+xml' }));
    var img = new Image();
    img.onload = function () {
      var canvas = document.createElement('canvas');
      canvas.width = vb.w * scale;
      canvas.height = vb.h * scale;
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      canvas.toBlob(function (blob) { download(blob, '广告.png'); }, 'image/png');
    };
    img.onerror = function () { toast('PNG 导出失败，可先下载 SVG'); };
    img.src = url;
  };

  /* 保存源文件：把画布渲染成 PDF，存为 PDF 兼容版 .ai（Illustrator 可打开）。
     多画板时每个画板一页，全部存进同一个文件。画板单位按 mm 计。
     测试版在浏览器用 jsPDF + svg2pdf 生成，正式版由服务器生成并存回广告库。 */
  function boardSvgElement(ab) {
    var el = document.createElementNS(SVGNS, 'svg');
    el.setAttribute('xmlns', SVGNS);
    el.setAttribute('viewBox',
      ab.vb.x + ' ' + ab.vb.y + ' ' + ab.vb.w + ' ' + ab.vb.h);
    el.setAttribute('width', ab.vb.w);
    el.setAttribute('height', ab.vb.h);
    el.innerHTML = ab.html;
    // svg2pdf 需要元素在文档里才能算样式，先离屏挂载
    el.style.position = 'absolute';
    el.style.left = '-99999px';
    el.style.top = '0';
    document.body.appendChild(el);
    return el;
  }
  function boardPageSize(ab) {
    // jsPDF 以 mm 计页尺寸，PDF 页面上限约 5080mm；私有解析的整幅画布
    // 可达上万单位，不缩放会被截断。超限时整页等比缩小，内容不裁切。
    var scale = Math.min(1, 4000 / Math.max(ab.vb.w, ab.vb.h));
    return { w: ab.vb.w * scale, h: ab.vb.h * scale };
  }
  function renderBoardToDoc(doc, ab) {
    var el = boardSvgElement(ab);
    var size = boardPageSize(ab);
    var opts = { x: 0, y: 0, width: size.w, height: size.h };
    var p;
    if (typeof doc.svg === 'function') p = doc.svg(el, opts);
    else if (window.svg2pdf && typeof window.svg2pdf.svg2pdf === 'function') {
      p = window.svg2pdf.svg2pdf(el, doc, opts);
    } else {
      el.remove();
      return Promise.reject(new Error('保存组件不可用'));
    }
    return p.then(function () { el.remove(); },
                  function (err) { el.remove(); throw err; });
  }
  function saveBoardsAsAi(boards) {
    if (!window.jspdf || !window.jspdf.jsPDF) {
      return Promise.reject(new Error('保存组件没加载出来'));
    }
    var first = boards[0];
    var firstSize = boardPageSize(first);
    var doc = new window.jspdf.jsPDF({
      unit: 'mm',
      format: [firstSize.w, firstSize.h],
      orientation: first.vb.w > first.vb.h ? 'landscape' : 'portrait',
      compress: true
    });
    var chain = Promise.resolve();
    boards.forEach(function (ab, i) {
      chain = chain.then(function () {
        if (i > 0) {
          var size = boardPageSize(ab);
          doc.addPage([size.w, size.h],
            ab.vb.w > ab.vb.h ? 'landscape' : 'portrait');
        }
        return renderBoardToDoc(doc, ab);
      });
    });
    return chain.then(function () { return doc; });
  }
  $('#btn-save-ai').onclick = function () {
    var btn = this;
    setBusy(btn, true, '⏳ 正在保存源文件…');
    captureCurrent();
    var boards = artboards.length ? artboards.slice() : [{
      vb: viewBox(), html: snapshot()
    }];
    saveBoardsAsAi(boards).then(function (doc) {
      download(doc.output('blob'), '广告源文件.ai');
      toast(boards.length > 1
        ? '源文件已保存：广告源文件.ai（共 ' + boards.length +
          ' 个画板，PDF 兼容版，Illustrator 可打开）'
        : '源文件已保存：广告源文件.ai（PDF 兼容版，Illustrator 可打开）');
    }).catch(function (err) {
      console.warn('[editor] 多画板保存失败，退回只存当前画板：', err);
      if (boards.length > 1) {
        return saveBoardsAsAi([boards[currentAB]]).then(function (doc) {
          download(doc.output('blob'), '广告源文件.ai');
          toast('全部画板一起保存失败，已只保存当前画板为「广告源文件.ai」');
        });
      }
      throw err;
    }).catch(function () {
      download(new Blob([exportSvgText(1)], { type: 'image/svg+xml' }), '广告源文件.svg');
      toast('保存 .ai 失败，已改为下载 SVG 源文件');
    }).then(function () { setBusy(btn, false); });
  };

  /* ---------- 快捷键 ---------- */
  document.addEventListener('keydown', function (e) {
    var tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
    var mod = e.ctrlKey || e.metaKey;
    if (e.code === 'Space') { spaceDown = true; e.preventDefault(); }
    else if (mod && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) redo(); else undo();
    } else if (mod && e.key.toLowerCase() === 'y') {
      e.preventDefault(); redo();
    } else if (mod && e.key.toLowerCase() === 'd') {
      e.preventDefault(); duplicateSelected();
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && selected) {
      e.preventDefault(); deleteSelected();
    } else if (e.key === 'Escape') {
      if (!$('#artboard-overview').hidden) $('#artboard-overview').hidden = true;
      else if (!wheel.hidden) closeWheel(); else select(null);
    } else if (selected && e.key.indexOf('Arrow') === 0) {
      e.preventDefault();
      var step = e.shiftKey ? 10 : 1;
      var dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
      var dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
      applyDelta(selected, new DOMMatrix().translate(dx, dy));
      drawSelection();
      clearTimeout(selected._nudgeTimer);
      selected._nudgeTimer = setTimeout(pushUndo, 500);
    }
  });
  document.addEventListener('keyup', function (e) {
    if (e.code === 'Space') spaceDown = false;
  });
  window.addEventListener('resize', drawSelection);

  /* ---------- 初始化 ---------- */
  pushUndo();
  renderLayers();
  renderLibrary();
  fitView();
  // 预置示例广告算一个画板（单画板时不显示切换条）
  artboards = [{
    name: '画板1', vb: viewBox(), html: snapshot(), thumb: null,
    undoStack: undoStack, redoStack: redoStack
  }];
  currentAB = 0;
  renderTabs();
  var params = new URLSearchParams(location.search);
  var adId = params.get('adId');
  var adName = params.get('ad');
  if (adId && window.NearBearAdsDB) {
    // 从广告库卡片进入：取回本机存的源文件，走与「上传源文件」相同的转换。
    // 刚从首页跳过来时本机存储连接可能还没就绪/已被浏览器关闭，
    // 第一次取不到先等一下重试，不要立刻报「找不到」。
    toast('正在打开广告…');
    var tryOpenAd = function (isRetry) {
      return NearBearAdsDB.getAd(adId).then(function (ad) {
        if (!ad || !ad.blob) throw new Error('not-found');
        // lastModified 用广告创建时间，转换缓存键才稳定（否则每次进编辑页
        // 都是新时间、缓存永远命不中）
        var file = new File([ad.blob], ad.fileName, {
          type: ad.blob.type || 'application/octet-stream',
          lastModified: ad.createdAt || 0
        });
        openSourceFile(file, ad.name);
      }).catch(function () {
        if (!isRetry) {
          return new Promise(function (resolve) {
            setTimeout(resolve, 600);
          }).then(function () { return tryOpenAd(true); });
        }
        toast('这个广告找不到了（可能已删除），已打开示例广告');
      });
    };
    tryOpenAd(false);
  } else if (adName) {
    toast('已打开广告「' + adName + '」的源文件（测试版示例内容，可直接编辑）');
  }
})();
