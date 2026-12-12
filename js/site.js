/*
 * 设计文件库 · 整站预览（测试版）
 * 首页广告库 + 素材库窗口。示例广告为内置数据；「上传广告」导入的源文件
 * 存本机 IndexedDB（js/ads-db.js），卡片与示例广告混排，点「编辑源文件」
 * 带 adId 进编辑页打开。素材与编辑页图形库共用 localStorage
 * （nearbear-assets-v1）。正式版广告/素材都存服务器、走接口。
 */
(function () {
  'use strict';

  var $ = function (s) { return document.querySelector(s); };
  var toastTimer = null;
  function toast(msg) {
    var t = $('#toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, 3200);
  }
  /* 页内确认弹窗（不用原生 confirm：部分内嵌浏览器里不可靠/被拦截） */
  var confirmResolve = null;
  function confirmModal(message, confirmText) {
    var m = $('#confirm-modal');
    if (!m) {
      m = document.createElement('div');
      m.id = 'confirm-modal';
      m.hidden = true;
      m.innerHTML =
        '<div class="box"><p id="confirm-msg"></p>' +
        '<div class="row">' +
        '<button type="button" id="confirm-cancel">取消</button>' +
        '<button type="button" id="confirm-ok" class="danger-solid"></button>' +
        '</div></div>';
      document.body.appendChild(m);
      var settle = function (v) {
        m.hidden = true;
        if (confirmResolve) { var r = confirmResolve; confirmResolve = null; r(v); }
      };
      m.querySelector('#confirm-cancel').onclick = function () { settle(false); };
      m.querySelector('#confirm-ok').onclick = function () { settle(true); };
      m.addEventListener('click', function (e) { if (e.target === m) settle(false); });
      document.addEventListener('keydown', function (e) {
        if (!m.hidden && e.key === 'Escape') settle(false);
      });
    }
    m.querySelector('#confirm-msg').textContent = message;
    m.querySelector('#confirm-ok').textContent = confirmText || '确定';
    m.hidden = false;
    m.querySelector('#confirm-cancel').focus();
    return new Promise(function (resolve) { confirmResolve = resolve; });
  }
  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  /* ---------- 示例广告数据 ---------- */
  var FOLDERS = ['首页', '详情图', '店铺Banner', 'KT板', '价格牌', '平面图', '3D模型', '其他'];
  var ADS = {
    th: [
      { name: '圣诞KT板', folder: 'KT板', date: '2026-12-10', title: '圣诞特价', sub: '小熊毛衣', price: '฿299', c1: '#b91c1c', c2: '#ffe4e6' },
      { name: '价格牌A5-毛衣', folder: '价格牌', date: '2026-12-09', title: '小熊毛衣', sub: '柔软保暖', price: '฿299', c1: '#9a3412', c2: '#ffedd5' },
      { name: '店铺Banner-圣诞', folder: '店铺Banner', date: '2026-12-08', title: 'MERRY XMAS', sub: '全场特价', price: '50% OFF', c1: '#065f46', c2: '#d1fae5' },
      { name: '新年价格牌', folder: '价格牌', date: '2026-12-05', title: '新年快乐', sub: '卫衣专场', price: '฿199', c1: '#7c2d12', c2: '#fef3c7' },
      { name: '首页主图-毛衣', folder: '首页', date: '2026-12-03', title: '秋冬新款', sub: 'NearBear', price: '฿399', c1: '#1e3a8a', c2: '#dbeafe' },
      { name: '详情图-尺码表', folder: '详情图', date: '2026-11-28', title: '尺码表', sub: 'S M L XL', price: '', c1: '#374151', c2: '#f3f4f6' }
    ],
    my: [
      { name: '圣诞KT板', folder: 'KT板', date: '2026-12-11', title: '圣诞特价', sub: '小熊毛衣', price: 'RM39.90', c1: '#b91c1c', c2: '#ffe4e6' },
      { name: '价格牌A5', folder: '价格牌', date: '2026-12-10', title: '小熊毛衣', sub: '柔软保暖 · 多色可选', price: 'RM39.90', c1: '#9a3412', c2: '#ffedd5' },
      { name: '店铺Banner', folder: '店铺Banner', date: '2026-12-07', title: 'SALE', sub: 'NearBear 尼贝熊', price: 'UP TO 50%', c1: '#065f46', c2: '#d1fae5' },
      { name: '促销价格牌', folder: '价格牌', date: '2026-12-04', title: '限时促销', sub: '卫衣专场', price: 'RM29.90', c1: '#7c2d12', c2: '#fef3c7' },
      { name: '首页主图', folder: '首页', date: '2026-12-01', title: '秋冬新款', sub: 'NearBear', price: 'RM49.90', c1: '#1e3a8a', c2: '#dbeafe' },
      { name: '平面图-卖场', folder: '平面图', date: '2026-11-25', title: '卖场平面图', sub: '1F 布局', price: '', c1: '#374151', c2: '#f3f4f6' }
    ]
  };
  function thumbSvg(ad) {
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 450">' +
      '<rect width="300" height="450" fill="' + ad.c2 + '"/>' +
      '<rect width="300" height="84" fill="' + ad.c1 + '"/>' +
      '<circle cx="262" cy="150" r="52" fill="#ffffff" opacity="0.45"/>' +
      '<circle cx="34" cy="392" r="62" fill="#ffffff" opacity="0.45"/>' +
      '<text x="150" y="56" text-anchor="middle" font-family="\'Noto Sans SC\',sans-serif" font-size="34" font-weight="900" fill="#ffffff">' + esc(ad.title) + '</text>' +
      '<text x="150" y="168" text-anchor="middle" font-family="\'Noto Sans SC\',sans-serif" font-size="30" font-weight="900" fill="' + ad.c1 + '">' + esc(ad.sub) + '</text>' +
      (ad.price
        ? '<text x="150" y="272" text-anchor="middle" font-family="\'Noto Sans SC\',sans-serif" font-size="46" font-weight="900" fill="#d90429">' + esc(ad.price) + '</text>'
        : '') +
      '<text x="150" y="412" text-anchor="middle" font-family="\'Noto Sans SC\',sans-serif" font-size="19" font-weight="700" fill="#5b3a1e">NearBear 尼贝熊</text>' +
      '</svg>';
  }

  var state = { region: 'my', folder: '全部', view: 'ads', assetCat: '全部',
                userAds: [] };

  function userAdsInRegion() {
    return state.userAds.filter(function (a) { return a.region === state.region; });
  }
  function fmtDate(ts) {
    var d = new Date(ts);
    function p(n) { return (n < 10 ? '0' : '') + n; }
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }

  /* ---------- 广告库 ---------- */
  function renderFolders() {
    var ul = $('#folder-list');
    ul.innerHTML = '';
    var ads = ADS[state.region].concat(userAdsInRegion());
    ['全部'].concat(FOLDERS).forEach(function (name) {
      var li = document.createElement('li');
      if (state.view === 'ads' && state.folder === name) li.className = 'active';
      var cnt = name === '全部' ? ads.length
        : ads.filter(function (a) { return a.folder === name; }).length;
      li.innerHTML = '<span>📁 ' + esc(name) + '</span><span class="cnt">' + cnt + '</span>';
      li.onclick = function () {
        state.view = 'ads'; state.folder = name;
        renderAll();
      };
      ul.appendChild(li);
    });
    var li = document.createElement('li');
    li.className = 'assets-item' + (state.view === 'assets' ? ' active' : '');
    li.innerHTML = '<span>🧩 素材库</span><span class="badge-new">新</span>' +
      '<span class="cnt">' + (BUILTIN_ASSETS.length + uploadedAssets().length) + '</span>';
    li.onclick = function () { state.view = 'assets'; renderAll(); };
    ul.appendChild(li);
  }

  function currentAds() {
    var kw = $('#q').value.trim().toLowerCase();
    // 用户上传的广告排在示例前面参与排序（同日期时靠前，最新上传在最上）
    var list = userAdsInRegion().concat(ADS[state.region]).filter(function (a) {
      if (state.folder !== '全部' && a.folder !== state.folder) return false;
      var hay = a.user ? (a.name + a.folder)
        : (a.name + a.title + a.sub);
      if (kw && hay.toLowerCase().indexOf(kw) < 0) return false;
      return true;
    });
    var sort = $('#sort').value;
    list.sort(function (a, b) {
      if (sort === 'name-asc') return a.name.localeCompare(b.name, 'zh');
      if (sort === 'name-desc') return b.name.localeCompare(a.name, 'zh');
      if (sort === 'date-asc') return a.date < b.date ? -1 : 1;
      return a.date > b.date ? -1 : 1;
    });
    return list;
  }

  function downloadBlob(blob, fileName) {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = fileName;
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 4000);
  }
  function downloadSample(ad) {
    downloadBlob(new Blob([thumbSvg(ad)], { type: 'image/svg+xml' }),
      ad.name + '.svg');
    toast('测试版下载的是示例 SVG，正式版将下载该广告的源文件');
  }
  function editAd(ad) {
    location.href = ad.user
      ? 'edit.html?adId=' + encodeURIComponent(ad.id)
      : 'edit.html?ad=' + encodeURIComponent(ad.name);
  }
  function downloadAd(ad) {
    if (ad.user) {
      downloadBlob(ad.blob, ad.fileName);
      toast('已下载源文件「' + ad.fileName + '」');
    } else downloadSample(ad);
  }
  function deleteUserAd(ad) {
    confirmModal('确定删除这张广告吗？「' + ad.name + '」的源文件会一起从本机删掉。', '删除')
      .then(function (ok) {
        if (!ok) return;
        return NearBearAdsDB.deleteAd(ad.id).then(function () {
          state.userAds = state.userAds.filter(function (a) { return a.id !== ad.id; });
          $('#viewer').hidden = true;
          renderAll();
          toast('已删除广告「' + ad.name + '」');
        });
      }).catch(function () { toast('删除失败，请重试一次'); });
  }
  function userThumbHtml(ad) {
    if (ad.thumb) return '<img alt="">';
    return '<div class="thumb-ph">.' + esc(ad.ext) + '<small>源文件</small></div>';
  }

  function renderAds() {
    $('#ads-title').textContent =
      (state.folder === '全部' ? '全部广告' : state.folder) +
      '（' + (state.region === 'th' ? '泰国' : '马来') + '）';
    var grid = $('#ad-grid');
    grid.innerHTML = '';
    var list = currentAds();
    $('#empty').hidden = list.length > 0;
    list.forEach(function (ad) {
      var card = document.createElement('div');
      card.className = 'card' + (ad.user ? ' user-ad' : '');
      if (ad.user) card.dataset.adId = ad.id;
      card.innerHTML =
        '<div class="thumb">' + (ad.user ? userThumbHtml(ad) : thumbSvg(ad)) + '</div>' +
        '<div class="meta"><div class="name"></div>' +
        '<div class="sub"></div></div>' +
        '<div class="act">' +
        '<button type="button" data-act="view">查看</button>' +
        '<button type="button" data-act="edit" class="pri">编辑源文件</button>' +
        '<button type="button" data-act="dl">下载源文件</button>' +
        (ad.user
          ? '<button type="button" data-act="del" class="danger del-btn" title="删除这个广告">删除</button>'
          : '') +
        '</div>';
      if (ad.user && ad.thumb) card.querySelector('.thumb img').src = ad.thumb;
      card.querySelector('.name').textContent = ad.name;
      card.querySelector('.sub').textContent =
        ad.folder + ' · ' + ad.date + ' · 预览图 + 源文件' +
        (ad.user ? ' · 我上传的' : '');
      card.querySelector('[data-act="view"]').onclick = function () { openViewer(ad); };
      card.querySelector('[data-act="edit"]').onclick = function () { editAd(ad); };
      card.querySelector('[data-act="dl"]').onclick = function () { downloadAd(ad); };
      var delBtn = card.querySelector('[data-act="del"]');
      if (delBtn) delBtn.onclick = function () { deleteUserAd(ad); };
      grid.appendChild(card);
    });
  }

  var viewerAd = null;
  function openViewer(ad) {
    viewerAd = ad;
    var preview = $('#viewer-preview');
    if (ad.user) {
      preview.innerHTML = userThumbHtml(ad);
      if (ad.thumb) preview.querySelector('img').src = ad.thumb;
    } else {
      preview.innerHTML = thumbSvg(ad);
    }
    $('#viewer-name').textContent = ad.name;
    $('#viewer-sub').textContent =
      (state.region === 'th' ? '泰国' : '马来') + ' · ' + ad.folder + ' · ' +
      ad.date + ' · 预览图 + 源文件' +
      (ad.user ? '（我上传的：' + ad.fileName + '）' : '（测试版示例）');
    $('#viewer').hidden = false;
  }
  $('#viewer-close').onclick = function () { $('#viewer').hidden = true; };
  $('#viewer').addEventListener('click', function (e) {
    if (e.target === this) this.hidden = true;
  });
  $('#viewer-edit').onclick = function () { if (viewerAd) editAd(viewerAd); };
  $('#viewer-download').onclick = function () { if (viewerAd) downloadAd(viewerAd); };

  /* ---------- 素材库（与编辑页图形库共享） ---------- */
  var BUILTIN_ASSETS = [
    { name: 'NearBear 商标', category: '商标', url: 'assets/nearbear-logo.svg' },
    { name: '星形徽章', category: '常用图形', url: 'assets/star-badge.svg' },
    { name: '爱心', category: '常用图形', url: 'assets/heart.svg' },
    { name: 'SALE 爆炸贴', category: '常用图形', url: 'assets/sale-burst.svg' }
  ];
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

  function renderAssets() {
    var grid = $('#asset-grid');
    grid.innerHTML = '';
    var shown = 0;
    BUILTIN_ASSETS.forEach(function (a) {
      if (state.assetCat !== '全部' && a.category !== state.assetCat) return;
      shown++;
      var card = document.createElement('div');
      card.className = 'asset-card';
      card.innerHTML =
        '<div class="thumb"><img alt=""></div>' +
        '<div class="meta"><div class="name"></div>' +
        '<div class="sub">' + esc(a.category) +
        '<span class="cat-tag builtin">内置</span></div></div>' +
        '<div class="act"><button type="button">在编辑页使用</button></div>';
      card.querySelector('img').src = a.url;
      card.querySelector('.name').textContent = a.name;
      card.querySelector('button').onclick = function () {
        location.href = 'edit.html';
      };
      grid.appendChild(card);
    });
    uploadedAssets().forEach(function (a) {
      if (state.assetCat !== '全部' && a.category !== state.assetCat) return;
      shown++;
      var card = document.createElement('div');
      card.className = 'asset-card';
      card.innerHTML =
        '<div class="thumb"><img alt=""></div>' +
        '<div class="meta"><div class="name"></div>' +
        '<div class="sub">' + esc(a.category || '其他') + '</div></div>' +
        '<div class="act">' +
        '<button type="button" data-act="use" class="pri">在编辑页使用</button>' +
        '<button type="button" data-act="rename">改名</button>' +
        '<button type="button" data-act="del" class="danger">删除</button></div>';
      card.querySelector('img').src = a.dataUrl;
      card.querySelector('.name').textContent = a.name;
      card.querySelector('[data-act="use"]').onclick = function () {
        location.href = 'edit.html';
      };
      card.querySelector('[data-act="rename"]').onclick = function () {
        var name = prompt('素材名称', a.name);
        if (!name || !name.trim()) return;
        var list = uploadedAssets();
        list.forEach(function (x) { if (x.id === a.id) x.name = name.trim(); });
        saveAssets(list);
        renderAll();
        toast('已改名');
      };
      card.querySelector('[data-act="del"]').onclick = function () {
        confirmModal('确定删除素材「' + a.name + '」吗？', '删除').then(function (ok) {
          if (!ok) return;
          saveAssets(uploadedAssets().filter(function (x) { return x.id !== a.id; }));
          renderAll();
          toast('已删除素材「' + a.name + '」');
        });
      };
      grid.appendChild(card);
    });
    $('#asset-empty').hidden = shown > 0;
    $('#asset-empty').style.cssText =
      'text-align:center;color:#9ca3af;padding:50px 0';
  }

  $('#asset-chips').addEventListener('click', function (e) {
    var btn = e.target.closest('[data-cat]');
    if (!btn) return;
    state.assetCat = btn.dataset.cat;
    Array.prototype.forEach.call(this.children, function (b) {
      b.classList.toggle('active', b === btn);
    });
    renderAssets();
  });
  $('#asset-upload-btn').onclick = function () { $('#asset-file').click(); };
  $('#asset-file').addEventListener('change', function () {
    var files = Array.prototype.slice.call(this.files);
    this.value = '';
    if (!files.length) return;
    var category = $('#asset-upload-cat').value;
    var list = uploadedAssets(), pending = files.length;
    files.forEach(function (file) {
      var reader = new FileReader();
      reader.onload = function () {
        list.push({
          id: 'a-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
          name: file.name.replace(/\.[^.]+$/, ''),
          category: category,
          dataUrl: reader.result
        });
        if (--pending === 0) {
          try {
            saveAssets(list);
            renderAll();
            toast('素材已上传，编辑页图形库里也能用了');
          } catch (e) {
            toast('素材太大，本机存储放不下（测试版用 localStorage，正式版存服务器）');
          }
        }
      };
      reader.readAsDataURL(file);
    });
  });

  /* ---------- 顶栏与工具栏 ---------- */
  document.querySelectorAll('nav.tabs button').forEach(function (btn) {
    btn.classList.toggle('active', btn.dataset.region === state.region);
    btn.onclick = function () {
      state.region = btn.dataset.region;
      document.querySelectorAll('nav.tabs button').forEach(function (b) {
        b.classList.toggle('active', b === btn);
      });
      renderAll();
    };
  });
  $('#logout').onclick = function () { toast('测试版无需登录，正式版这里退出账号'); };
  $('#add-folder').onclick = function () { toast('测试版文件夹为示例，正式版可新建'); };
  $('#gen-btn').onclick = function () { toast('「✨ 做广告」正式版在此打开自动出图，测试版先看编辑页'); };

  /* ---------- 上传广告：导入源文件 → 卡片进广告库 ---------- */
  var PDF_WORKER = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
  // 生成卡片缩略图：AI/PDF 用 PDF.js 渲染第一页，SVG 直接用文件本身；
  // 失败返回 null，卡片用占位图，广告照样入库
  function makeThumb(file, ext) {
    if (ext === 'svg') {
      return file.text().then(function (text) {
        return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(text);
      }).catch(function () { return null; });
    }
    if (!window.pdfjsLib) return Promise.resolve(null);
    pdfjsLib.GlobalWorkerOptions.workerSrc = PDF_WORKER;
    return file.arrayBuffer().then(function (buf) {
      return pdfjsLib.getDocument({ data: buf }).promise;
    }).then(function (pdf) {
      return pdf.getPage(1);
    }).then(function (page) {
      var base = page.getViewport({ scale: 1 });
      var scale = Math.min(400 / base.width, 2);
      var vp = page.getViewport({ scale: scale });
      var canvas = document.createElement('canvas');
      canvas.width = Math.ceil(vp.width);
      canvas.height = Math.ceil(vp.height);
      var ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      return page.render({ canvasContext: ctx, viewport: vp }).promise
        .then(function () { return canvas.toDataURL('image/jpeg', 0.85); });
    }).catch(function () { return null; });
  }

  $('#upload-ad-btn').onclick = function () { $('#ad-file').click(); };
  $('#ad-file').addEventListener('change', function () {
    var file = this.files[0];
    this.value = '';
    if (!file) return;
    var ext = (file.name.split('.').pop() || '').toLowerCase();
    if (ext !== 'ai' && ext !== 'pdf' && ext !== 'svg') {
      toast('只支持 .ai / .pdf / .svg 源文件');
      return;
    }
    var btn = $('#upload-ad-btn');
    var oldText = btn.textContent;
    btn.disabled = true;
    btn.textContent = '⏳ 正在导入…';
    var folder = FOLDERS.indexOf(state.folder) >= 0 ? state.folder : '价格牌';
    makeThumb(file, ext).then(function (thumb) {
      var record = {
        id: 'ad-' + Date.now().toString(36) +
          Math.random().toString(36).slice(2, 8),
        name: file.name.replace(/\.[^.]+$/, '') || file.name,
        fileName: file.name,
        folder: folder,
        region: state.region,
        createdAt: Date.now(),
        ext: ext,
        thumb: thumb,
        blob: file
      };
      return NearBearAdsDB.addAd(record).then(function () { return record; });
    }).then(function (record) {
      record.user = true;
      record.date = fmtDate(record.createdAt);
      state.userAds.unshift(record);
      state.view = 'ads';
      $('#q').value = ''; // 清掉搜索词，保证新卡片看得见
      renderAll();
      toast('广告已导入「' + record.name + '」，点卡片「编辑源文件」打开编辑');
    }).catch(function (err) {
      // 只显示中文友好提示，不把浏览器英文异常抛给用户
      toast(err && err.friendly ? err.message
        : '广告导入失败，请重试一次（若一直失败，换个浏览器试试）');
    }).then(function () {
      btn.disabled = false;
      btn.textContent = oldText;
    });
  });
  $('#upload-file-btn').onclick = function () { toast('正式版在此上传文件，测试版为示例'); };
  $('#q').addEventListener('input', renderAds);
  $('#sort').addEventListener('change', renderAds);
  $('#kind').addEventListener('change', function () {
    toast(this.value === 'loose'
      ? '测试版示例都是成对广告，没有未配对文件'
      : '已切换筛选（测试版示例数据）');
  });

  function renderAll() {
    $('#ads-view').hidden = state.view !== 'ads';
    $('#assets-view').hidden = state.view !== 'assets';
    renderFolders();
    if (state.view === 'ads') renderAds(); else renderAssets();
  }
  renderAll();
  // 读回本机存的用户广告（刷新后还在）
  if (window.NearBearAdsDB) {
    NearBearAdsDB.listAds().then(function (list) {
      state.userAds = list.map(function (a) {
        a.user = true;
        a.date = fmtDate(a.createdAt);
        return a;
      });
      renderAll();
    }).catch(function () { /* 读不出来就只显示示例广告 */ });
  }
})();
