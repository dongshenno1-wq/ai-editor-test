/*
 * 用户上传广告的本机存储（测试版）：IndexedDB。
 * 首页「上传广告」把源文件 blob + 元数据存这里，广告库卡片从这里读，
 * 编辑页用 ?adId= 从这里取回源文件打开。正式版存服务器。
 * 记录结构：{ id, name, fileName, folder, region, createdAt, ext, thumb, blob }
 */
(function () {
  'use strict';
  var DB_NAME = 'nearbear-test';
  var STORE = 'userAds';
  var dbPromise = null;

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(function (resolve, reject) {
      if (!window.indexedDB) {
        reject(new Error('这个浏览器不支持本机存储，无法保存上传的广告'));
        return;
      }
      var req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains(STORE)) {
          db.createObjectStore(STORE, { keyPath: 'id' });
        }
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () {
        reject(new Error('本机存储打开失败，上传的广告保存不了'));
      };
    });
    return dbPromise;
  }

  function run(mode, fn) {
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(STORE, mode);
        var req = fn(tx.objectStore(STORE));
        tx.oncomplete = function () { resolve(req ? req.result : undefined); };
        tx.onerror = function () {
          reject(new Error('本机存储操作失败'));
        };
        tx.onabort = tx.onerror;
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
