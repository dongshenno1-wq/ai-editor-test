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
      var fam = el.getAttribute('font-family') || '';
      $('#prop-font').value = /Thai/.test(fam)
        ? "'Noto Sans Thai',sans-serif" : "'Noto Sans SC',sans-serif";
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
    t.setAttribute('font-family', "'Noto Sans SC',sans-serif");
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
    }]
  };
  document.querySelectorAll('[data-shape]').forEach(function (btn) {
    btn.onclick = function () {
      var def = SHAPES[btn.dataset.shape];
      insertElement(def[1](center()), def[0]);
    };
  });

  /* ---------- 图形库 ---------- */
  var BUILTIN_ASSETS = [
    { name: 'NearBear 商标', url: 'assets/nearbear-logo.svg' },
    { name: '星形徽章', url: 'assets/star-badge.svg' },
    { name: '爱心', url: 'assets/heart.svg' },
    { name: 'SALE 爆炸贴', url: 'assets/sale-burst.svg' }
  ];
  var LS_KEY = 'ai-editor-assets';
  function uploadedAssets() {
    try { return JSON.parse(localStorage.getItem(LS_KEY) || '[]'); }
    catch (e) { return []; }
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
    uploadedAssets().forEach(function (a, i) {
      var tile = assetTile(a.name, a.dataURL, function () {
        if (/^data:image\/svg/.test(a.dataURL)) {
          var svg = decodeURIComponent(a.dataURL.split(',').slice(1).join(','));
          insertSvgAsset(svg, a.name);
        } else {
          insertRasterAsset(a.dataURL, a.name);
        }
      });
      tile.title = '点击插入；右键删除该素材';
      tile.oncontextmenu = function (e) {
        e.preventDefault();
        var list = uploadedAssets();
        list.splice(i, 1);
        localStorage.setItem(LS_KEY, JSON.stringify(list));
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
        list.push({ name: file.name.replace(/\.[^.]+$/, ''), dataURL: reader.result });
        if (--pending === 0) {
          try {
            localStorage.setItem(LS_KEY, JSON.stringify(list));
            renderLibrary();
            toast('素材已加入图形库');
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

  /* ---------- 打开 SVG ---------- */
  $('#btn-open').onclick = function () { $('#file-open').click(); };
  $('#file-open').addEventListener('change', function () {
    var file = this.files[0];
    this.value = '';
    if (!file) return;
    file.text().then(function (text) {
      var doc = new DOMParser().parseFromString(text, 'image/svg+xml');
      var src = doc.querySelector('svg');
      if (!src || doc.querySelector('parsererror')) {
        toast('这个 SVG 文件读不出来');
        return;
      }
      // 清理脚本与事件属性，避免导入文件带入可执行内容
      src.querySelectorAll('script').forEach(function (n) { n.remove(); });
      src.querySelectorAll('*').forEach(function (n) {
        Array.prototype.slice.call(n.attributes).forEach(function (attr) {
          if (/^on/i.test(attr.name)) n.removeAttribute(attr.name);
        });
      });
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
      artboard.innerHTML = src.innerHTML;
      overlay = document.createElementNS(SVGNS, 'g');
      overlay.id = '__overlay';
      artboard.appendChild(overlay);
      selected = null;
      undoStack = []; redoStack = [];
      pushUndo();
      fitView(); renderLayers(); syncProps();
      toast('已打开「' + file.name + '」');
    });
  });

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
      select(null);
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
})();
