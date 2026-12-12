/*
 * 用户上传广告的本机存储（测试版）：IndexedDB。
 * 首页「上传广告」把源文件 blob + 元数据存这里，广告库卡片从这里读，
 * 编辑页用 ?adId= 从这里取回源文件打开。正式版存服务器。
 * 记录结构：{ id, name, fileName, folder, region, createdAt, ext, thumb, blob }
 *
 * 连接管理（踩过坑）：浏览器会无预警关掉 IndexedDB 连接（页面切换、
 * 另一页升级、存储回收等），缓存的旧连接再开事务会抛
 * "The database connection is closing"。所以：
 * - 连接缓存的是 promise，并发调用共用同一次打开；
 * - onclose / onversionchange 时作废缓存，下次操作重新打开；
 * - 打开失败也作废缓存，不能把 rejected promise 永久缓存；
 * - 每个操作失败时用全新连接自动重试一次；
 * - 对外只抛中文友好错误，不把浏览器英文异常透传给界面。
 */
(function () {
  'use strict';
  var DB_NAME = 'nearbear-test';
  var STORE = 'userAds';
  var dbPromise = null;

  function friendly(msg) {
    var e = new Error(msg);
    e.friendly = true;
    return e;
  }

  function openDb() {
    if (dbPromise) return dbPromise;
    var p = new Promise(function (resolve, reject) {
      if (!window.indexedDB) {
        reject(friendly('这个浏览器不支持本机存储，无法保存上传的广告'));
        return;
      }
      var req;
      try {
        req = indexedDB.open(DB_NAME, 1);
      } catch (e) {
        reject(friendly('本机存储打开失败，上传的广告保存不了'));
        return;
      }
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains(STORE)) {
          db.createObjectStore(STORE, { keyPath: 'id' });
        }
      };
      req.onsuccess = function () {
        var db = req.result;
        // 连接被浏览器关掉/要求升级时作废缓存，下次操作重新打开
        db.onclose = function () { if (dbPromise === p) dbPromise = null; };
        db.onversionchange = function () {
          try { db.close(); } catch (e) { /* 已关就忽略 */ }
          if (dbPromise === p) dbPromise = null;
        };
        resolve(db);
      };
      req.onerror = function () {
        reject(friendly('本机存储打开失败，上传的广告保存不了'));
      };
      req.onblocked = function () {
        reject(friendly('本机存储被其他页面占用，请关掉其他标签页后重试'));
      };
    });
    dbPromise = p;
    // 打开失败不缓存，下一次操作重新尝试
    p.catch(function () { if (dbPromise === p) dbPromise = null; });
    return p;
  }

  function attempt(mode, fn) {
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx, req;
        try {
          tx = db.transaction(STORE, mode);
          req = fn(tx.objectStore(STORE));
        } catch (e) {
          // 连接已关闭/正在关闭时 transaction() 同步抛 InvalidStateError
          reject(e);
          return;
        }
        tx.oncomplete = function () { resolve(req ? req.result : undefined); };
        tx.onerror = function () { reject(tx.error || new Error('tx error')); };
        tx.onabort = function () { reject(tx.error || new Error('tx abort')); };
      });
    });
  }

  function run(mode, fn) {
    return attempt(mode, fn).catch(function (err) {
      if (err && err.friendly) throw err;
      // 多半是缓存连接已失效：作废后用全新连接重试一次
      dbPromise = null;
      return attempt(mode, fn).catch(function (err2) {
        if (err2 && err2.friendly) throw err2;
        throw friendly('本机存储操作失败，请重试一次');
      });
    });
  }

  window.NearBearAdsDB = {
    addAd: function (record) {
      return run('readwrite', function (s) { return s.put(record); })
        .then(function () { return record; });
    },
    getAd: function (id) {
      return run('readonly', function (s) { return s.get(id); })
        .then(function (r) { return r || null; });
    },
    listAds: function () {
      return run('readonly', function (s) { return s.getAll(); })
        .then(function (list) {
          return (list || []).sort(function (a, b) {
            return b.createdAt - a.createdAt;
          });
        });
    },
    deleteAd: function (id) {
      return run('readwrite', function (s) { return s.delete(id); });
    }
  };
})();
