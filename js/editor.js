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
    zoom = Math.min((r.width - 60) / vb.w, (r.height - 60) / vb.h, 1.5);
    panX = (r.width - vb.w * zoom) / 2 - vb.x * zoom;
    panY = (r.height - vb.h * zoom) / 2 - vb.y * zoom;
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
    return {
      x: (clientX - r.left - panX) / zoom,
      y: (clientY - r.top - panY) / zoom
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
    // 插入的素材组整体选中；其余选中被点到的元素本身
    var assetGroup = el.closest('[data-asset]');
    select(assetGroup || el);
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
    input.style.left = (panX + minX * zoom) + 'px';
    input.style.top = (panY + minY * zoom) + 'px';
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
  function renderLayers() {
    var ul = $('#layers');
    ul.innerHTML = '';
    // 列表从上到下 = 画布从上到下（DOM 里越靠后越在上层）
    topLevelItems().slice().reverse().forEach(function (el) {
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
      ul.appendChild(li);
    });
  }

  /* ---------- 属性面板 ---------- */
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
    Array.prototype.slice.call(node.childNodes).forEach(function (child) {
      var c = cloneSvgNode(child);
      if (c) el.appendChild(c);
    });
    return el;
  }
  // 把一段 SVG 文本载入画布成为可编辑内容；wrapName 不为空时整组包成一个图层
  function loadSvgText(text, wrapName) {
    var doc = new DOMParser().parseFromString(text, 'image/svg+xml');
    var src = doc.querySelector('svg');
    if (!src || doc.querySelector('parsererror')) return false;
    var vb = src.getAttribute('viewBox');
    if (!vb) {
      var w = parseFloat(src.getAttribute('width')) || 600;
      var h = parseFloat(src.getAttribute('height')) || 900;
      vb = '0 0 ' + w + ' ' + h;
    }
    artboard.setAttribute('viewBox', vb);
    var parts = vb.split(/[\s,]+/).map(Number);
    artboard.setAttribute('width', parts[2]);
    artboard.setAttribute('height', parts[3]);
    while (artboard.firstChild) artboard.removeChild(artboard.firstChild);
    var host = artboard;
    if (wrapName) {
      host = document.createElementNS(SVGNS, 'g');
      host.dataset.name = wrapName;
      artboard.appendChild(host);
    }
    Array.prototype.slice.call(src.childNodes).forEach(function (child) {
      var c = cloneSvgNode(child);
      if (c) host.appendChild(c);
    });
    overlay = document.createElementNS(SVGNS, 'g');
    overlay.id = '__overlay';
    artboard.appendChild(overlay);
    selected = null;
    undoStack = []; redoStack = [];
    pushUndo();
    fitView(); renderLayers(); syncProps();
    return true;
  }

  var PDF_WORKER = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
  // AI 是 PDF 兼容格式：用 PDF.js 把第一页转成 SVG 载入编辑；
  // 转不了就渲染成高清图作锁定参考图层（测试版做法，正式版由服务器转换）
  function openPdfSource(file, displayName) {
    var label = displayName || file.name;
    if (!window.pdfjsLib) {
      return Promise.reject(new Error('PDF 转换组件没加载出来，请检查网络后重试'));
    }
    pdfjsLib.GlobalWorkerOptions.workerSrc = PDF_WORKER;
    return file.arrayBuffer().then(function (buf) {
      return pdfjsLib.getDocument({ data: buf }).promise;
    }).then(function (pdf) {
      return pdf.getPage(1).then(function (page) {
        var viewport = page.getViewport({ scale: 1 });
        var pageNote = pdf.numPages > 1
          ? '（共 ' + pdf.numPages + ' 个画板/页，测试版先打开第 1 个）' : '';
        function fallbackImage() {
          var scale = 3;
          var vp = page.getViewport({ scale: scale });
          var canvas = document.createElement('canvas');
          canvas.width = Math.ceil(vp.width);
          canvas.height = Math.ceil(vp.height);
          return page.render({
            canvasContext: canvas.getContext('2d'), viewport: vp
          }).promise.then(function () {
            var w = Math.round(viewport.width), h = Math.round(viewport.height);
            var svg = '<svg xmlns="' + SVGNS + '" viewBox="0 0 ' + w + ' ' + h + '">' +
              '<g data-name="参考图层" data-locked="1">' +
              '<image href="' + canvas.toDataURL('image/png') +
              '" x="0" y="0" width="' + w + '" height="' + h + '"/></g></svg>';
            if (!loadSvgText(svg)) throw new Error('源文件打开失败');
            toast('测试版转换未成功，已把「' + label +
              '」作为参考图层打开（锁定），可在上面加文字/图形' + pageNote);
          });
        }
        if (!pdfjsLib.SVGGraphics) return fallbackImage();
        return page.getOperatorList().then(function (opList) {
          var gfx = new pdfjsLib.SVGGraphics(page.commonObjs, page.objs);
          try { gfx.embedFonts = true; } catch (e) { /* 旧版本无此选项 */ }
          return gfx.getSVG(opList, viewport);
        }).then(function (svgEl) {
          var text = new XMLSerializer().serializeToString(svgEl);
          if (!loadSvgText(text, '源文件')) throw new Error('转换结果读不出来');
          // 安全网：转换结果若为空或完全落在画板外，退回参考图层，
          // 不能报成功却给一张白画布
          var grp = artboard.querySelector(':scope > g[data-name="源文件"]');
          var vb = (artboard.getAttribute('viewBox') || '0 0 0 0')
            .split(/[\s,]+/).map(Number);
          var ok = false;
          try {
            var bb = grp.getBBox();
            ok = bb.width > 0 && bb.height > 0 &&
              bb.x < vb[0] + vb[2] && bb.x + bb.width > vb[0] &&
              bb.y < vb[1] + vb[3] && bb.y + bb.height > vb[1];
          } catch (e) { ok = false; }
          if (!ok) return fallbackImage();
          toast('已打开源文件「' + label + '」，可直接编辑' + pageNote);
        }).catch(function () {
          return fallbackImage();
        });
      });
    }).catch(function (err) {
      if (err && /参考图层|打开失败/.test(err.message)) throw err;
      throw new Error('这个源文件读不出来（可能不是 PDF 兼容版 AI），' +
        '测试版无法打开，正式版由服务器转换');
    });
  }

  // 打开一个源文件（工具栏上传与广告库卡片进入共用同一条路径）
  function openSourceFile(file, displayName) {
    var ext = (file.name.split('.').pop() || '').toLowerCase();
    var label = displayName || file.name;
    var btn = $('#btn-upload-source');
    if (ext === 'svg') {
      return file.text().then(function (text) {
        if (loadSvgText(text)) toast('已打开源文件「' + label + '」');
        else toast('这个 SVG 源文件读不出来');
      });
    }
    if (ext === 'ai' || ext === 'pdf') {
      setBusy(btn, true, '⏳ 正在打开源文件…');
      return openPdfSource(file, label).catch(function (err) {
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
  $('#btn-download-sample').onclick = function () {
    var btn = this;
    setBusy(btn, true, '⏳ 正在准备示例…');
    var parts = [];
    function fetchPart(i) {
      var name = 'samples/sample-ad.ai.b64.part' +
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
      download(new Blob([bytes], { type: 'application/pdf' }), '示例广告.ai');
      toast('已下载「示例广告.ai」，再点「上传源文件」选它测试');
    }).catch(function (err) {
      toast(err.message || '示例源文件下载失败');
    }).then(function () { setBusy(btn, false); });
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
    var vb = viewBox(), scale = 2;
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
     画板单位按 mm 计。测试版在浏览器生成，正式版由服务器生成并存回广告库。 */
  $('#btn-save-ai').onclick = function () {
    var btn = this;
    setBusy(btn, true, '⏳ 正在保存源文件…');
    var vb = viewBox();
    var clone = artboard.cloneNode(true);
    var ov = clone.querySelector('#__overlay');
    if (ov) ov.remove();
    clone.removeAttribute('id');
    clone.setAttribute('xmlns', SVGNS);
    clone.setAttribute('width', vb.w);
    clone.setAttribute('height', vb.h);
    // svg2pdf 需要元素在文档里才能算样式，先离屏挂载
    clone.style.position = 'absolute';
    clone.style.left = '-99999px';
    clone.style.top = '0';
    document.body.appendChild(clone);
    function done() { clone.remove(); setBusy(btn, false); }
    Promise.resolve().then(function () {
      if (!window.jspdf || !window.jspdf.jsPDF) {
        throw new Error('保存组件没加载出来');
      }
      var doc = new window.jspdf.jsPDF({
        unit: 'mm',
        format: [vb.w, vb.h],
        orientation: vb.w > vb.h ? 'landscape' : 'portrait',
        compress: true
      });
      var opts = { x: 0, y: 0, width: vb.w, height: vb.h };
      if (typeof doc.svg === 'function') return doc.svg(clone, opts).then(function () { return doc; });
      if (window.svg2pdf && typeof window.svg2pdf.svg2pdf === 'function') {
        return window.svg2pdf.svg2pdf(clone, doc, opts).then(function () { return doc; });
      }
      throw new Error('保存组件不可用');
    }).then(function (doc) {
      download(doc.output('blob'), '广告源文件.ai');
      toast('源文件已保存：广告源文件.ai（PDF 兼容版，Illustrator 可打开）');
      done();
    }).catch(function () {
      download(new Blob([exportSvgText(1)], { type: 'image/svg+xml' }), '广告源文件.svg');
      toast('保存 .ai 失败，已改为下载 SVG 源文件');
      done();
    });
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
      if (!wheel.hidden) closeWheel(); else select(null);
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
        var file = new File([ad.blob], ad.fileName,
          { type: ad.blob.type || 'application/octet-stream' });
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
